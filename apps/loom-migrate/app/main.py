"""CSA Loom — loom-migrate estate-assessment reader (M1).

The inbound-migration ON-RAMP's backend: an internal-ingress Container App the
Console BFF (``/api/migrate/assess``) calls to ENUMERATE a source estate
(Snowflake / Databricks Unity Catalog / Microsoft Fabric / Power BI). It returns
a canonical INVENTORY the console's assessment engine
(``lib/migrate/assessment.ts``) turns into a migration-readiness report.

SECURITY POSTURE
  - INTERNAL ingress only. The Console BFF is the sole door; it authenticates
    the caller and writes a data-access audit row per assessment.
  - The reader holds NO standing source credentials. Each request carries the
    source connection (URL + a bearer token the BFF resolved from Key Vault);
    the reader uses them for that one enumeration and keeps nothing.

NO VAPORWARE: every connector makes a REAL REST call to the source. A source
whose connection prerequisite is missing returns an honest ``gate`` (never fake
counts). NO-FABRIC-DEPENDENCY: the Fabric / Power BI connectors reach their
hosts ONLY as an inbound migration SOURCE — Loom itself needs no Fabric.

SOVEREIGN / IL5: the reader runs in-boundary on the deployment's own Container
Apps environment. It reaches only the source estate the operator explicitly
points it at; with no source connection provided it does nothing but health +
capabilities. No SaaS assessment service is in the path.

Endpoints
---------
  GET  /health        liveness / readiness
  GET  /capabilities  which source connectors this build ships
  POST /enumerate     { sourceType, connection } → inventory | honest gate
  POST /snowflake     { op, connection, params } → { ok, data, truncated, cappedBy? }
  POST /copy          { connection, source, sink, cursor } → { ok, state, cursor, rows, ... }
"""

from __future__ import annotations

import logging
import os

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import copy_table
from .caller import ConsoleOnly, take_key
from .connectors import CONNECTORS, ConnectorError, ConnectorGateError
from .redact import redact  # dependency-free; see redact.py
from .snowflake import SnowflakeError, run_operation

logging.basicConfig(level=os.environ.get("LOOM_MIGRATE_LOG_LEVEL", "INFO"))
log = logging.getLogger("loom-migrate")

app = FastAPI(title="loom-migrate", version="1.0.0")
app.add_middleware(ConsoleOnly, key=take_key())

SOURCE_TYPES = sorted(CONNECTORS.keys())


class EnumerateRequest(BaseModel):
    sourceType: str  # noqa: N815 — camelCase IS the wire contract with the BFF
    connection: dict = {}


class SnowflakeRequest(BaseModel):
    op: str
    connection: dict = {}
    params: dict = {}


class CopyRequest(BaseModel):
    connection: dict = {}
    source: dict = {}
    sink: dict = {}
    cursor: dict | None = None


@app.exception_handler(RequestValidationError)
def invalid_request(_request: Request, exc: RequestValidationError) -> JSONResponse:
    """FastAPI's default 422 echoes the input back, which can hold the token."""
    where = ", ".join(".".join(str(part) for part in e.get("loc", ())) for e in exc.errors())
    return JSONResponse({"ok": False, "error": f"Invalid request body: {where}"}, status_code=422)


@app.post("/snowflake")
def snowflake_operation(body: SnowflakeRequest) -> JSONResponse:
    token = str(body.connection.get("token") or "")
    try:
        result = run_operation(body.op, body.connection, body.params)
    except ConnectorGateError as gate:
        return JSONResponse(
            {"ok": False, "gated": True, "gate": {"prerequisite": gate.prerequisite, "message": gate.message}}
        )
    except SnowflakeError as err:
        return JSONResponse(
            {"ok": False, "error": redact(str(err), {"token": token}), "code": err.code}, status_code=err.status
        )
    except Exception as exc:  # pragma: no cover - defensive
        # The class only: an unexpected message could quote the request.
        log.error("snowflake operation failed: %s", type(exc).__name__)
        return JSONResponse(
            {"ok": False, "error": "The Snowflake operation failed inside the reader.", "code": "reader_error"},
            status_code=500,
        )
    # Every section failed: still the section body, but not a 200.
    return JSONResponse(result, status_code=200 if result["ok"] else 502)


@app.post("/copy")
def copy_to_storage(body: CopyRequest) -> JSONResponse:
    secrets = copy_table.secrets_of(body.connection, body.sink)
    try:
        result = copy_table.run_copy(body.connection, body.source, body.sink, body.cursor)
    except ConnectorGateError as gate:
        return JSONResponse({"ok": False, "error": gate.message, "code": "invalid_params"}, status_code=400)
    except SnowflakeError as err:
        return JSONResponse({"ok": False, "error": redact(str(err), secrets), "code": err.code}, status_code=err.status)
    except Exception as exc:
        # The class only: an unexpected message could quote the request.
        log.error("copy failed: %s", type(exc).__name__)
        return JSONResponse(
            {"ok": False, "error": "The copy failed inside the reader.", "code": "reader_error"}, status_code=500
        )
    return JSONResponse(result)


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.get("/capabilities")
def capabilities() -> dict[str, object]:
    """Which source connectors this build ships. Each is 'wired' (real REST
    enumeration) but requires a per-request connection; without one it honestly
    gates rather than returning fabricated inventory."""
    return {
        "ok": True,
        "sources": [{"sourceType": s, "wired": True, "requiresConnection": True} for s in SOURCE_TYPES],
        "copy": {
            "maxRows": copy_table.MAX_ROWS,
            "maxUncompressedBytes": copy_table.MAX_RESULT_BYTES,
            "maxPartitionBytes": copy_table.MAX_PARTITION_BYTES,
        },
    }


@app.post("/enumerate")
def enumerate_estate(body: EnumerateRequest) -> JSONResponse:
    fn = CONNECTORS.get(body.sourceType)
    if fn is None:
        return JSONResponse(
            {
                "ok": False,
                "error": f"Unknown sourceType '{body.sourceType}'. Expected one of: {', '.join(SOURCE_TYPES)}.",
            },
            status_code=400,
        )
    try:
        inventory = fn(body.connection or {})
    except ConnectorGateError as gate:
        # Honest connection gate — reader reachable, source needs credentials.
        return JSONResponse(
            {"ok": False, "gated": True, "gate": {"prerequisite": gate.prerequisite, "message": gate.message}},
            status_code=200,
        )
    except ConnectorError as err:
        # The source's own error body is forwarded here; redact the connection
        # values (bearer token) in case the source echoed the auth header back.
        return JSONResponse({"ok": False, "error": redact(str(err), body.connection or {})}, status_code=err.status)
    except Exception as exc:  # pragma: no cover - defensive
        # Class name only: the text and the traceback can quote source data.
        log.error("enumerate failed: %s", type(exc).__name__)
        return JSONResponse(
            {"ok": False, "error": f"Enumeration failed: {redact(str(exc), body.connection or {})}"},
            status_code=502,
        )
    return JSONResponse({"ok": True, "inventory": inventory.to_json()})
