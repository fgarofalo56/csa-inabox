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
Authentication is the APIM managed identity, so grant it
"Cognitive Services OpenAI User" on every pool account (BYO accounts included).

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
