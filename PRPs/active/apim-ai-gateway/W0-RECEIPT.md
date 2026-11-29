# APIM AI gateway Wave 0 receipt (apim-W00)

Measured 2026-11-14/15 at `origin/main` `fd9f80ebe`. Spec: `apim-W00-prerequisite-measurements.md`. Tracking: #4442, #4460. No template, bicep or console file was edited.
Status: **dispatched and verified for the residual policy question (negative: not measurable by the existing probe); not deployed (no deploy happened).** GCC: supported-in-code, never exercised. IL5 (and DoD): supported-in-code, never exercised, no run has executed a deploy step.

Re-measured 2026-11-28 at `origin/main` `20bb12355` (tasks 1, 2 residual, 3, 6; task 5 filled from an operator determination). See "2026-11-28 re-measurement" below; where it differs from a row in the table, the 2026-11-28 section is the current state.

## Receipt table

| # | Measurement | Cloud | Method | Run id / command | Result | What result this instrument could NOT have produced |
|---|---|---|---|---|---|---|
| 1 | Premium classic stood up in-boundary | GCC-High | carried from apigw W0 (`PRPs/active/loom-api-gateway-plane/W0-RECEIPT.md`) | Actions run 40975571002 (2026-10-30) | `apim-csa-loom-usgovvirginia`, Premium x1, Internal, Succeeded | Re-dispatch 2026-11-15 (43675290897) authenticated to Gov and ran the `policies` step against the same gateway; it is not an independent stand-up measurement |
| 1 | same | IL5 | none | none | UNEXERCISED (supported-in-code, never exercised): `deploy-fiab-il5.yml` has no deploy receipt | n/a, nothing ran |
| 1 | same | Commercial | carried + re-run | 43675286242 (in-VNet pool runner) | `apim-csa-loom-centralus` PremiumV2 (per prior receipt; this run's `policies` step executed against it) | It cannot show the Commercial estate pause state; the paused data services (ADX, Synapse pool, AAS, gateway VM) do not feed the `policies` family |
| 2a | `llm-token-limit`, `llm-emit-token-metric`, `trace`, `validate-azure-ad-token`, `rate-limit-by-key`, `quota-by-key` authorable (PUT 201 then GET 200, element read back) | Commercial | existing `apiplane-w0-commercial-probe.yml -f families=policies` | 43675286242 (job executed 16 steps; step `policies` exit 3) | 6 of 6 accepted and read back, positive control passed, cleanup 0 leftovers | A value that PUTs 201 and is later dropped: the read-back (GET) is the verdict, and a 201 alone was never counted |
| 2a | same | GCC-High | existing `apiplane-w0-gov-probe.yml -f families=policies` | 43675290897 (job executed 18 steps; not held at the `gcc-high-deploy` approval; `policies` exit 3) | 6 of 6 accepted and read back, positive control passed, cleanup 0 leftovers. Identical to run 40975571002 | Runtime behaviour: authoring only, no request was sent through the gateway |
| 2b | `include-fragment` inside a fragment, combined fragment, negative control (bogus element) | Commercial, GCC-High | same two runs | 43675286242, 43675290897 | `unknown:tooling-error` x10 per cloud, same signature as before: PUT 201 then GET 404 (async drop). The PUT status is not a verdict. The negative control also reads unknown, so the instrument cannot distinguish a rejected element from a transient drop | A "rejected" verdict for any element: the bogus-element control itself came back 201 then 404, so no 404 can be read as "this element is invalid" |
| 2c | `llm-token-limit` runtime ENFORCEMENT (observed 429) | GCC-High | none possible | not measurable from Actions: the gateway is VNet-internal and the hosted runner cannot reach it (apigw W0 section 6, run 40975571002; unchanged) | NOT MEASURED | Any status code from the gateway: no request was sent |
| 2d | `llm-semantic-cache-lookup/-store`, `llm-content-safety` authoring | Commercial, GCC-High | not measurable with the existing probe: its `ELEMENTS` list (`scripts/measure/apiplane/_w0-policies.mjs`) has none of the three, and `-f families` selects families, not elements | none dispatched | NOT MEASURED. Adding them means editing `_w0-policies.mjs` and its tests, which is outside this wave's declared ownership (only the workflow file is). Needs an owner decision | Any verdict on those three elements |
| 2e | policy authoring | GCC, IL5 | none | none | UNMEASURABLE: GCC and IL5 are both supported-in-code, never exercised (no GCC tenant; IL5 never deployed) | n/a |
| 3 | Prompt Shields availability | GCC-High, IL5 | curl of Learn pages, grep `gov|sovereign|fedramp|usgov|dod|il[2456]` | see below | **UNVERIFIED** (Learn does not state it) | A positive "available in Azure Government": no page names it. Also not "unavailable": absence of a statement is not a statement |
| 4 | Q5 SKU decision | Commercial/GCC/DMLZ and Premium classic in GCC-High/IL5 | decision record | `REFERENCE.md` 2.4 (answered 2026-10-29) | stay on PremiumV2; Premium classic in GCC-High/IL5 | Not re-measured here; orchestrator to confirm it is recorded on #4442 |
| 5 | #4458 IL5 `/contentsafety` fallback in audit scope | IL5 | `gh issue view 4458` comments (4, latest 2026-10-04) | none | 2026-11-15: NO DETERMINATION. **Superseded 2026-11-28: operator determination recorded (see the 2026-11-28 section, task 5)** | A determination: the comments are leads and a partial fix (#4912), not a decision |
| 6 | `azure-api.net` private-DNS A records | Commercial DMLZ | read-only `az` with `--subscription e093f4fd-5047-4ee4-968d-a56942c665f3` | commands below | one A record: `apim-csa-loom-centralus` -> 10.0.4.4; zone has 2 record sets (SOA + that A), 1 VNet link `link-apim-console` (registration off) to `vnet-csa-loom-hub-centralus` | A record in another resource group or subscription: only `rg-csa-loom-admin-centralus` was listed |

## Task 3 detail (Learn, fetched 2026-11-14)

| Page | ms.date | Names Azure Government for Prompt Shields? |
|---|---|---|
| https://learn.microsoft.com/en-us/azure/ai-services/content-safety/overview | 2026-11-06 | No (0 lines matching azure government / sovereign / fedramp / usgov) |
| https://learn.microsoft.com/en-us/azure/ai-services/content-safety/concepts/jailbreak-detection | 2026-08-28 | No (0 gov lines; 21 mentions of Prompt Shields) |
| https://learn.microsoft.com/en-us/azure/ai-services/content-safety/region-availability | 2026-09-18 | No (0 gov lines; 10 mentions of Prompt Shields) |
| https://learn.microsoft.com/en-us/azure/azure-government/compare-azure-government-global-azure | 2025-08-21 | No Content Safety row; only Content Moderator features are listed as unavailable |

Positive controls: the region page matches `east us|sweden` (2 lines) so the grep reads a real region table; the Government comparison page returns 108 `azure government|usgov|fedramp` matching lines through the same pipeline. Verdict: **UNVERIFIED** for GCC-High and IL5. The IL5 gap row stays open and `apim-WD-service-families` must not claim the substitute is complete. The audit-scope table (REFERENCE.md 3.4) is separate evidence: `Foundry: Azure AI Content Safety` is blank at IL4/IL5WI/IL6.

## Task 5: what exactly needs deciding (#4458)

Is the IL5 default screening path (the multi-service AIServices account's `/contentsafety` data plane) in DoD IL5 audit scope, given the governing capability row `Foundry: Azure AI Content Safety` is blank at IL4/IL5WI/IL6? Until that is answered: **IL5 must not be deployed**, and `il5.bicepparam` keeps `contentSafetyEnabled = false`. (Answered 2026-11-28 by the operator; see the 2026-11-28 section, task 5.)

## Task 6 commands and output

```
SUB=e093f4fd-5047-4ee4-968d-a56942c665f3 ; RG=rg-csa-loom-admin-centralus
az network private-dns zone list --subscription $SUB --query "[?name=='azure-api.net'].{...}"
  -> name=azure-api.net rg=rg-csa-loom-admin-centralus records=2 links=1   (rc 0)
az network private-dns record-set a list --subscription $SUB -g $RG --zone-name azure-api.net
  -> apim-csa-loom-centralus  10.0.4.4                                      (rc 0)
az network private-dns link vnet list --subscription $SUB -g $RG --zone-name azure-api.net
  -> link-apim-console reg=false vnet=.../vnet-csa-loom-hub-centralus       (rc 0)
```

Positive control: the zone query returned the known zone and the record query returned the known `apim-csa-loom-centralus` record through the same command, so the one-row result is not an empty-by-blindness read. Same as 2026-09-11. Consequence unchanged: a linked private zone is authoritative for `*.azure-api.net`, so any second APIM instance or workspace-gateway hostname needs its own A record. The design needs none that is missing today.

## 2026-11-28 re-measurement (at `origin/main` `20bb12355`)

One row per task. Boundaries: Commercial = DMLZ estate (exercised); GCC-High (exercised, last deploy receipt run 33519232492); GCC = supported-in-code, never exercised; IL5 (+DoD) = supported-in-code, never exercised.

| Task | Boundary | Instrument | Run id / URL | Raw result |
|---|---|---|---|---|
| 1 Premium classic in-boundary | GCC-High | carried from apigw W0 | Actions run 40975571002 | `apim-csa-loom-usgovvirginia`, Premium x1, Internal, Succeeded (not re-run; no new instrument) |
| 1 | IL5 | none | none | not measured: IL5 is supported-in-code, never exercised (no IL5 deploy has executed a step) |
| 1 | GCC | none | none | not measured: GCC is supported-in-code, never exercised (no GCC tenant) |
| 2 residual: `llm-semantic-cache-lookup/-store`, `llm-content-safety` authoring | GCC-High (and Commercial) | read of `scripts/measure/apiplane/_w0-policies.mjs` at `20bb12355` | none dispatched | not measured: `ELEMENTS` at `20bb12355` is still exactly `llm-token-limit, llm-emit-token-metric, trace, validate-azure-ad-token, include-fragment, rate-limit-by-key, quota-by-key`; none of the three elements is in it, and `apiplane-w0-gov-probe.yml` inputs (`apim_name`, `families`, `latency_poll_seconds`) select families, not elements. A dispatch would have reproduced run 43675290897 and measured nothing new. Extending the probe edits `_w0-policies.mjs` + its tests (outside this wave's ownership) |
| 2 residual: `llm-token-limit` runtime 429 | GCC-High | same read of the probe | none dispatched | not measured: no probe family sends a request through the gateway with an `llm-token-limit` policy attached, and the gateway is VNet-internal and unreachable from a hosted runner (apigw W0 run 40975571002). No status code was observed |
| 2 | GCC, IL5 | none | none | not measured: both supported-in-code, never exercised |
| 3 Prompt Shields | GCC-High | `microsoft_docs_search` x3 + curl/grep of 4 pages for `azure government|usgov|gcc|il5|fedramp` and `prompt shield|jailbreak` | see table below | **UNVERIFIED** |
| 3 | IL5 | same | same | **UNVERIFIED** (no Learn statement; the task 5 determination is a compliance-scope decision, not an availability observation) |
| 4 Q5 | all | decision record | REFERENCE.md 2.4 | DONE 2026-10-29: stay on PremiumV2 (Premium classic in GCC-High/IL5). Not re-measured |
| 5 #4458 | IL5 | operator determination 2026-11-28 (in-session, recorded by the orchestrator) | none (no Azure call) | "the multi-service AIServices /contentsafety data plane IS inside the IL5 audit scope. A stock IL5 deploy (contentSafetyEnabled=false) is acceptable for Prompt Shields. This does not lift the IL5 'supported-in-code, never exercised' status, and #4458 criteria #1 and #4 (adopt/BYO endpoint derivation, multi-boundary receipts) remain open." |
| 6 `azure-api.net` A records | Commercial DMLZ | local `az`, `--subscription e093f4fd-5047-4ee4-968d-a56942c665f3`, REFERENCE.md 3.5 queries 1-3 | commands below, all rc 0 | 1 A record: `apim-csa-loom-centralus 10.0.4.4`. Unchanged from 2026-09-11 and 2026-11-14 |

Task 3 pages (fetched 2026-11-28):

| Page | ms.date | gov lines | Prompt Shields / jailbreak lines | usgov region names |
|---|---|---|---|---|
| https://learn.microsoft.com/en-us/azure/ai-foundry/openai/azure-government | 2026-09-01 | 21 | 0 | 8 |
| https://learn.microsoft.com/en-us/azure/ai-services/content-safety/region-availability | 2026-09-18 | 0 | 10 | 0 |
| https://learn.microsoft.com/en-us/azure/ai-foundry/openai/concepts/default-safety-policies | 2026-10-08 | 0 | 5 | 0 |
| https://learn.microsoft.com/en-us/azure/ai-services/content-safety/concepts/jailbreak-detection | 2026-08-28 | 0 | 39 | 0 |

Positive control: the Government AOAI page returns 21 gov lines and 8 usgov region names through the same grep, so the grep reads Gov content when it is present. That page states "Automated Content Classification and Filtering remains enabled by default for Azure Government", and the default-safety-policies page lists "User prompt injection attack (Jailbreak)" for text models, but neither page connects the two for Government, and the region-availability tables list no usgov region for Prompt Shields. Combining them would be an inference, so the verdict stays UNVERIFIED. `apim-WD-service-families` must not claim the substitute is complete on this evidence.

Task 6 output, 2026-11-28 (verbatim):

```
(1) [{"links": 1, "name": "azure-api.net", "records": 2, "rg": "rg-csa-loom-admin-centralus"}]   rc1=0
(2) Name                     Ips
    -----------------------  --------
    apim-csa-loom-centralus  10.0.4.4                                                        rc2=0
(3) [{"name": "link-apim-console", "reg": false,
      "vnet": "/subscriptions/e093f4fd-5047-4ee4-968d-a56942c665f3/resourceGroups/rg-csa-loom-admin-centralus/providers/Microsoft.Network/virtualNetworks/vnet-csa-loom-hub-centralus"}]   rc3=0
```

`records=2` is the SOA plus the one A record. Every stderr file was empty.

## Run ledger

| Run | Workflow | Result |
|---|---|---|
| 43675286242 | `apiplane-w0-commercial-probe` `-f families=policies` | job failure by design (exit 3, 10 unknown cells); precheck 3 steps, probe 16 steps |
| 43675290897 | `apiplane-w0-gov-probe` `-f families=policies` | job failure by design (exit 3, 10 unknown cells); precheck 3 steps, probe 18 steps; no approval wait |

Both red runs gate nothing; the same shape as 40974529572 / 40975571002.

## Open items for the orchestrator or operator

1. #4458 determination (task 5): given 2026-11-28 by the operator. IL5 stays supported-in-code, never exercised; #4458 criteria #1 and #4 remain open.
2. Decide whether to extend `_w0-policies.mjs` with `llm-semantic-cache-*` and `llm-content-safety` (task 2d); a standalone fragment may fail for missing cache/embeddings backend rather than boundary reasons, so design the fixture first.
3. Record Q5 on #4442 if absent; post the drafted comments (`W0-COMMENT-4442.md`, `W0-COMMENT-4460.md`).
