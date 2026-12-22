# APIM AI gateway - the multi-endpoint backend pool

The optional APIM AI gateway (`loomBackends.aoaiGateway = 'apim'`, see
[model-strategy](model-strategy.md)) fronts Azure OpenAI / Foundry with a
load-balanced backend pool and a circuit breaker per endpoint. This page is the
**pool contract**. It is not tied to one Foundry endpoint: the pool takes N
members.

## Pool contract

Members are derived in `platform/fiab/bicep/modules/admin-plane/main.bicep`
(`aoaiApimLoomMembers` -> `aoaiApimPoolMembers`) and authored by
`platform/fiab/bicep/modules/admin-plane/apim.bicep`.

| Source | Position | Priority | Weight |
|---|---|---|---|
| The Loom-provisioned (or adopted) inference endpoint | first | 1 (the PTU primary where present) | 1 |
| Each entry of `aoaiApimExtraEndpoints` (BYO) | after it, in array order | the entry's `priority`, default 2 | the entry's `weight`, default 1 |

- **One backend + one circuit breaker per member**: `aoai-backend-<i>`, tripping
  on 429 and 5xx, honouring `Retry-After`. Plus one `aoai-pool` backend whose
  `services` are those backends with their priority and weight.
- **Normalisation + dedupe**: each endpoint is lower-cased and loses a trailing
  `/`; members are then deduped by that value, **first occurrence wins** (so the
  Loom endpoint's priority 1 beats a BYO duplicate). No two backends ever share a
  URL. Entries with a missing or empty `endpoint` are dropped.
- **BYO override of the Loom endpoint.** A BYO entry whose normalised URL equals
  the Loom endpoint does not add a member; it OVERRIDES the Loom member's
  `priority` and/or `weight` (only the fields it sets). Use this to make a BYO PTU
  the sole priority-1 member while demoting the Loom pay-go endpoint:
  `{ endpoint: <ptu>, priority: 1 }` plus `{ endpoint: <loom endpoint>, priority: 2 }`.
  Without it the Loom endpoint stays priority 1 and shares group 1 with a BYO PTU.
- **Typed input.** `endpoint: string`, `priority: int?` and `weight: int?`, each
  1-100; the Bicep compiler rejects anything else.
- **An empty pool authors nothing.** With zero members, or with the gateway not
  opted in, no backend, pool, `loom-aoai` API or gateway policy is authored
  (`aoaiGatewayActive`).
- The gateway switches stay separable: `aoaiGateway` authors the gateway,
  `aoaiViaApim` routes console traffic through it. This page changes neither.

## BYO param: `aoaiApimExtraEndpoints`

Optional array, default `[]` (no param file needs it). Declared in the
top-level `platform/fiab/bicep/main.bicep` and passed to admin-plane.

```bicep
param aoaiApimExtraEndpoints = [
  { endpoint: 'https://aoai-ptu-eastus2.openai.azure.com', priority: 1 }            // PTU primary
  { endpoint: 'https://aoai-paygo-westus3.openai.azure.com', weight: 3 }            // priority 2 by default
]
```

Priority semantics: lower is preferred. APIM sends traffic to the lowest-numbered
priority group that has a healthy member and spills to the next group when the
breakers in the first one are open. Weight splits traffic within a group.
Authentication is the APIM managed identity. Bicep auto-grants it
"Cognitive Services OpenAI User" on the Loom AOAI account the pool targets
(`admin-plane/aoai-apim-rbac.bicep`; not for an adopted APIM). BYO pool accounts,
and an existing account in another resource group, are not granted: that stays an
operator step, tracked in #5536.

## Proof

`platform/fiab/bicep/tests/test_apim_ai_gateway_pool.py` lifts the derivation out
of `main.bicep` at run time, evaluates it with the Bicep compiler, then expands
`apim.bicep` with `bicep snapshot` for 0, 1 and 3 endpoints and for duplicates.

## Per-cloud status

| Boundary | Status | Receipt |
|---|---|---|
| Commercial / DMLZ | exercised estate (`apim-csa-loom-centralus`) | this change: **merged, not deployed** until the post-merge deploy and `az apim backend list` receipt |
| GCC-High | supported-in-code; last exercised deploy 2026-09-01 | none for this change; needs an in-boundary Actions run |
| GCC | supported-in-code, **never exercised** | build-time fixtures only |
| IL5 / DoD | supported-in-code, **never exercised** | build-time fixtures only |

The pool and circuit breaker are backend properties, authored in every boundary.
The `llm-token-limit` policy and the semantic cache are not authored in
sovereign boundaries (`aoaiLlmPoliciesSupported`), unchanged by this work.

## Default-ON and how to opt out (WB1)

`aoaiGateway = 'apim'` (author the gateway) and `aoaiViaApim = 'true'` (route the
console through it) are set in four param files, through
`observabilityConfig.backendOverrides`: `commercial`, `commercial-full`, `gcc` and
`tenant-dmlz`. The two switches are independent. The console routes only when
`LOOM_AOAI_VIA_APIM=true` and `LOOM_AOAI_APIM_URL` is non-empty, and it falls back
to the direct managed-identity endpoint otherwise.

The `loomBackends` default in `admin-plane/main.bicep` is deliberately left at
`''`. The root `main.bicep` passes its own `loomBackends` object, which replaces
that default, so changing it moves no boundary. The per-boundary param override is
the effective lever, and it keeps GCC-High, IL5 and DoD off.

| Boundary | After WB1 | Opt out of routing (gateway stays authored) | Opt out of the gateway |
|---|---|---|---|
| Commercial, Commercial-full | ON, exercised estate | `backendOverrides.aoaiViaApim: ''` | also `aoaiGateway: ''` |
| Tenant DMLZ | ON, exercised estate | same | same |
| GCC | ON in code, **supported-in-code, never exercised** | same | same |
| GCC-High | unchanged by WB1, still OFF, see WB2 | n/a | n/a |
| IL5, DoD | unchanged by WB1, still OFF, see WB2 | n/a | n/a |
| dlz-attach | not applicable (landing-zone template) | n/a | n/a |

Cut over in two steps when you want to see the gateway before it takes traffic:
deploy with `aoaiViaApim: ''`, check `az apim backend list`, then set it back to
`'true'`. Rolling back is the same one-line change. Verify with
`curl <console>/api/health/aoai`. With routing off, `LOOM_AOAI_APIM_URL` still
carries the gateway URL but is inert, because the console needs both flags.

Proof: `platform/fiab/bicep/tests/test_apim_default_on_matrix.py` evaluates the
effective values for each boundary. Status: **merged, not deployed** until the
operator-run Commercial deploy and a Copilot turn show an `ApiManagementGatewayLogs` row.

## SKU and capacity contract (Wave C)

The SKU is fixed per boundary (Q5, answered 2026-10-29): PremiumV2 in Commercial, GCC
and DMLZ, classic Premium in GCC-High, IL5 and DoD. `apimSku` has no default and allows
only those two values. There is no `Developer` path, and `apimSkuName` is a cost-estimator
input that no deployment reads.

Capacity is `observabilityConfig.apimCapacity` (integer 1-10, same bag as
`apiplaneLlmLogs`, so no new top-level parameter). `admin-plane/main.bicep` passes it to
`apim.bicep` as `capacity`, and unset means 1. The root `main.bicep` already passes the
whole bag, so it needed no change.

| Boundary | SKU | Capacity set in params | Live readback |
|---|---|---|---|
| Commercial, Commercial-full, DMLZ | PremiumV2 | none (1) | exercised estate `apim-csa-loom-centralus`, reported PremiumV2 x1 in the Reference measurement of 2026-11-14; **not re-measured by this change** |
| GCC | PremiumV2 | none (1) | supported-in-code, never exercised |
| GCC-High | Premium | none (1) | not re-measured, last W0-RECEIPT 2026-10-29 |
| IL5, DoD | Premium | none (1) | supported-in-code, never exercised |

No boundary has load evidence for more than one unit, so every file stays at 1. Each
extra unit is billed at the full per-unit rate of the SKU, so raising it is a spend
decision for the operator. To raise it, set `apimCapacity` in that boundary's
`observabilityConfig`, update this table, and update
`test_every_boundary_resolves_to_one`. Lowering it on a deployed instance is a
service-side scale-in: read back `az apim show --query sku.capacity` afterwards.
Ignored when `existingApimName` adopts a customer APIM.

Central US caveat: Learn lists Central US PremiumV2 as "new instance creation
temporarily unavailable" (existing instances unaffected, checked 2026-09-11). The live
instance is safe, but do not plan a second PremiumV2 instance in Central US.

Proof: `platform/fiab/bicep/tests/test_apim_capacity_contract.py`. Status: **merged, not
deployed** until a Commercial deploy and `az apim show` read back capacity.
