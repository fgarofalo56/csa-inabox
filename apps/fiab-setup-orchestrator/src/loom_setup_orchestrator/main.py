"""CSA Loom Setup Orchestrator — two-tier conversational deploy backend.

Tier dispatch (selected at startup from AGENT_ORCHESTRATOR env):
  - foundry-agent-service: route via Foundry Agent Service tool calls
  - maf:                   route via Microsoft Agent Framework 1.0 +
                           direct AOAI calls (Gov fallback)

Both tiers expose the same FastAPI surface to the Console wizard pane:
  POST /api/setup/deploy   — start a deployment
  GET  /api/setup/{id}     — poll status
  GET  /api/setup/{id}/sse — Server-Sent Events stream of progress
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
import uuid
from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .deployment_state import DeploymentStateStore
from .orchestrator import FoundryOrchestrator, MafOrchestrator, OrchestratorBase
from .telemetry import configure_telemetry

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s — %(message)s")

# Configure App Insights at module import (idempotent; no-op if env unset)
configure_telemetry(
    service_name="loom-setup-orchestrator",
    extra_resource_attrs={
        "csa-loom.app": "setup-orchestrator",
    },
)


#: Deployments in progress.
_running: set[asyncio.Task[None]] = set()


def require_console(request: Request) -> None:
    """Refuse every caller but the Console, which sends the shared internal token.

    Internal ingress does not separate the apps of one Container Apps environment, and
    this service starts subscription deployments. Without a configured token it serves
    nobody.
    """
    expected = (os.environ.get("LOOM_INTERNAL_TOKEN") or "").strip()
    if not expected:
        raise HTTPException(503, "LOOM_INTERNAL_TOKEN is not set, so no caller can be verified.")
    scheme, _, given = (request.headers.get("authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(given.strip().encode(), expected.encode()):
        raise HTTPException(401, "Only the Loom Console may call this service.")


# =====================================================================
# Request / response shapes
# =====================================================================


class DeployRequest(BaseModel):
    """Deploy payload the Console BFF (/api/setup/deploy) POSTs.

    The wizard sends camelCase keys, so every field carries a camelCase
    ``alias`` and ``populate_by_name=True`` lets the deterministic tests still
    construct it with the snake_case field names. Extra wizard state fields are
    ignored.
    """

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    boundary: Literal["Commercial", "GCC", "GCC-High", "IL5"]
    mode: Literal["single-sub", "multi-sub"]
    # Topology (audit-t157). 'tenant' = first-run install (deploys the hub + a
    # DLZ); reachable ONLY from the first-run Setup Wizard. 'dlz-attach' = add ONE
    # DLZ to an already-deployed hub; the /admin "Add landing zone" wizard and CI
    # only ever send this value — a second Console can never be stamped from the
    # UI. Defaults to 'tenant' for backward compat with existing callers.
    topology: Literal["tenant", "dlz-attach"] = "tenant"
    domain_name: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9-]+$", alias="domainName")
    capacity_sku: Literal["F2", "F4", "F8", "F32", "F64", "F128", "F512"] = Field(alias="capacitySku")
    # The hub/admin subscription the subscription-scoped deployment targets.
    subscription_id: str | None = Field(default=None, alias="subscriptionId")
    target_subscription_id: str | None = Field(default=None, alias="targetSubscriptionId")
    # Region the `az deployment sub create` lands in (wizard sends both).
    region: str | None = None
    location: str | None = None
    # Multi-sub: parallel arrays the main.bicep `[for]` loop consumes.
    dlz_subscription_ids: list[str] | None = Field(default=None, alias="dlzSubscriptionIds")
    dlz_domain_names: list[str] | None = Field(default=None, alias="dlzDomainNames")
    vanity_domain: str | None = Field(default=None, alias="vanityDomain")
    # dlz-attach: named capacity / feature toggles forwarded to main.bicep. Named
    # Literals/bools only — NEVER a free-form dict (loom-no-freeform-config). Each
    # default matches the main.bicep default so an unset toggle is a no-op.
    adx_enabled: bool = Field(default=True, alias="adxEnabled")
    cosmos_graph_vector_enabled: bool = Field(default=True, alias="cosmosGraphVectorEnabled")
    weave_ontology_enabled: bool = Field(default=True, alias="weaveOntologyEnabled")
    databricks_unity_catalog_enabled: bool = Field(default=False, alias="databricksUnityCatalogEnabled")
    databricks_sql_warehouse_enabled: bool = Field(default=False, alias="databricksSqlWarehouseEnabled")
    # Domain-registration metadata (audit-t158). The Console "Add landing zone"
    # wizard now collects these and forwards them so register_domain_binding binds
    # the new DLZ to its Entra admin/member groups + cost center under
    # /admin/domains. Declared here (extra="ignore" would otherwise drop them, and
    # orchestrator.py reads them via _get(req, "admin_group_id") …).
    admin_group_id: str | None = Field(default=None, alias="adminGroupId")
    member_group_id: str | None = Field(default=None, alias="memberGroupId")
    cost_center: str | None = Field(default=None, alias="costCenter")
    dlz_rg: str | None = Field(default=None, alias="dlzRg")
    # The unified adopt-or-create bag (#3016) → main.bicep's `adopt` param.
    # ``extra="ignore"`` was silently DROPPING this before it was declared, so
    # every orchestrator-tier deploy discarded the operator's reuse decisions
    # and provisioned duplicates. Keyed by adoption-catalog service key; each
    # entry is {"mode": "adopt"|"create"|"skip", "target": {name, rg, sub}, "extra": {}}.
    adopt: dict[str, Any] | None = Field(default=None, alias="adopt")

    @field_validator("adopt")
    @classmethod
    def _validate_adopt(cls, v: dict[str, Any] | None) -> dict[str, Any] | None:
        """FAIL CLOSED on a malformed bag — deploying something other than what
        the operator chose is the defect this field exists to remove."""
        if v is None:
            return None
        for key, entry in v.items():
            if not isinstance(entry, dict):
                raise ValueError(f"adopt[{key!r}] is not an object")
            mode = entry.get("mode")
            if mode not in ("adopt", "create", "skip"):
                raise ValueError(f"adopt[{key!r}].mode {mode!r} is not adopt|create|skip")
            target = entry.get("target")
            if mode == "adopt":
                if not isinstance(target, dict) or not str(target.get("name") or ""):
                    raise ValueError(f"adopt[{key!r}] adopts but names no resource")
                for field_name in ("name", "rg", "sub"):
                    val = target.get(field_name, "")
                    if not isinstance(val, str):
                        raise ValueError(f"adopt[{key!r}].target.{field_name} is not a string")
        return v


class DeployResponse(BaseModel):
    deployment_id: str
    status: Literal["queued"] = "queued"
    stream_url: str


class DeploymentStatus(BaseModel):
    deployment_id: str
    status: Literal["queued", "running", "succeeded", "failed"]
    progress: float = Field(ge=0, le=1)
    current_stage: str
    error: str | None = None
    bicep_parameters: dict[str, Any]
    started_at: str
    completed_at: str | None = None


# =====================================================================
# App + orchestrator wiring
# =====================================================================


orchestrator: OrchestratorBase | None = None
state_store: DeploymentStateStore | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global orchestrator, state_store
    mode = os.environ.get("AGENT_ORCHESTRATOR", "foundry-agent-service")
    state_store = DeploymentStateStore()
    if mode == "foundry-agent-service":
        orchestrator = FoundryOrchestrator(state_store=state_store)
    elif mode == "maf":
        orchestrator = MafOrchestrator(state_store=state_store)
    else:
        raise RuntimeError(f"Unknown AGENT_ORCHESTRATOR: {mode}")
    logger.info("Orchestrator wired: %s", mode)
    yield


app = FastAPI(title="CSA Loom Setup Orchestrator", lifespan=lifespan)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/setup/deploy", response_model=DeployResponse, dependencies=[Depends(require_console)])
async def deploy(req: DeployRequest, request: Request) -> DeployResponse:
    if orchestrator is None or state_store is None:
        raise HTTPException(503, "Orchestrator not initialized")

    # Extract caller identity from the BFF's session header
    caller_oid = request.headers.get("x-loom-caller-oid")
    if not caller_oid:
        raise HTTPException(401, "Missing x-loom-caller-oid header (BFF-injected)")

    deployment_id = str(uuid.uuid4())
    await state_store.create(
        deployment_id=deployment_id,
        request=req.model_dump(),
        caller_oid=caller_oid,
    )

    # Kick off async deployment
    task = asyncio.create_task(orchestrator.deploy(deployment_id, req, caller_oid))
    _running.add(task)  # the event loop keeps only a weak reference
    task.add_done_callback(_running.discard)

    return DeployResponse(
        deployment_id=deployment_id,
        stream_url=f"/api/setup/{deployment_id}/sse",
    )


@app.get("/api/setup/{deployment_id}", response_model=DeploymentStatus, dependencies=[Depends(require_console)])
async def get_status(deployment_id: str) -> DeploymentStatus:
    if state_store is None:
        raise HTTPException(503, "State store not initialized")
    state = await state_store.get(deployment_id)
    if state is None:
        raise HTTPException(404, "Deployment not found")
    return DeploymentStatus(**state)


@app.get("/api/setup/{deployment_id}/sse", dependencies=[Depends(require_console)])
async def stream_status(deployment_id: str) -> StreamingResponse:
    """Server-Sent Events stream of deployment progress."""
    if state_store is None:
        raise HTTPException(503, "State store not initialized")

    async def event_gen():
        last_progress = -1.0
        while True:
            state = await state_store.get(deployment_id)
            if state is None:
                yield "event: error\ndata: deployment not found\n\n"
                return
            if state["progress"] != last_progress:
                last_progress = state["progress"]
                yield f"event: progress\ndata: {state['progress']}\n\n"
                yield f"event: stage\ndata: {state['current_stage']}\n\n"
            if state["status"] in ("succeeded", "failed"):
                yield f"event: {state['status']}\ndata: {state.get('error') or 'ok'}\n\n"
                return
            await asyncio.sleep(1)

    return StreamingResponse(event_gen(), media_type="text/event-stream")
