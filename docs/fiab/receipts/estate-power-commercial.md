# Estate power receipts: Commercial

Recorded 2026-12-18 for PRP `estate-power-A-commercial-receipts` (issues #4876, #4243). Commercial only. Every cell below cites a GitHub Actions run id or a captured file line. Where nothing was measured the cell says "not measured". GUIDs are redacted.

## Live build

- `/build-marker.txt` read 2026-12-18 after the pause leg: `sha=062fffcc471bcfe4c288c274df5a43b4cec33410 stamp=50385884072` (a `full-app-deploy` run).
- `git log --oneline 062fffcc4..origin/main | wc -l` gives 3 (origin/main at `2cc912761`).
- One of the three changes `apps/fiab-console/lib/estate/*`: **#5826** (`2cc912761`, merged 2026-12-18T23:41:27Z, after the pause leg) clears a pinned `template.revisionSuffix` in the pause and resume scale PATCH. It is merged, not deployed. The other two (#5823 Gov image lanes, #5822 apigw) do not touch estate code or `scripts/estate-power`.
- Consequence: the pause leg below ran against a console without #5826 and needed a manual patch (see history).

## Pause leg: run 50410589706 (workflow_dispatch, 2026-12-18 23:29Z)

Run log: `VERIFIED: the console reports PAUSED.` at 23:33:18Z. That line is the console's own report. The independent check is the ARM readback at 23:40Z (`temp/rs/armread-pause.txt`, produced by `armread.py` with `az containerapp show`, `az vm get-instance-view`, `az synapse sql pool show` and `az rest` GET for ADX and AAS). It did not use Resource Graph.

| Resource | Type | Console line (run log) | Independent ARM readback (23:40Z) |
|---|---|---|---|
| vm-loom-pbigw-centralus | VM | Deallocated | PowerState/deallocated |
| loompool | Synapse SQL pool | Paused | status Paused, sku DW200c |
| adx-csa-loom-z52x3p | ADX cluster | Stopped | state=Stopped |
| aasloomk6mvh5sm6z7do | Analysis Services | Paused | state=Paused |
| loom-dab-preview | Container App | Paused | minReplicas=0 |
| loom-udf-runtime | Container App | Paused | minReplicas=0 |
| loom-directlake | Container App | Paused | minReplicas=0 |
| loom-transform-runner | Container App | Paused | minReplicas=0 |
| loom-mcp | Container App | Paused | minReplicas=0 |
| loom-mcp-bridge | Container App | Paused | minReplicas=0 |

The Container App rows read `runningStatus=Running` with min 0, which is the scale-to-zero shape, not a stopped app.

The same run's hourly lane (23:39:46Z) also read back: LHDS stamp AKS `aks-lhds-dev01` Stopped, App Gateway `agw-lhds-dev01` Stopped, PostgreSQL `psql-lhds-dev01-xpmsalxj5i7bs` Stopped (each "DONE ... read back Stopped after stop"), `loom-airflow` ALREADY stopped with 0 replicas, `loompool` ALREADY Paused. Those LHDS rows are read back by the lane itself; there is no separate independent ARM read for them in this receipt: not measured independently.

What would have failed this leg: any Container App at minReplicas above 0, loompool at Online, a VM not deallocated, or the console state `PAUSE_FAILED`. The run began at `state=PAUSE_FAILED` (run log 23:30:13Z) and ended `PAUSED`.

### What preceded it

- #5818 (via #5820) unstuck an 8 h `PAUSING` state.
- Earlier pauses the same day, 50405524620 and 50407079957, ended `PAUSE_FAILED`: three apps carried a pinned `revisionSuffix` from `full-app-deploy` run 50385884072, so the scale PATCH could not take effect (#5825). The fix is #5826, merged after this pause and not yet rolled.
- The operator approved a manual `revisionSuffix:""` merge-patch on those three apps before run 50410589706. So this run shows the pause works with the pin cleared by hand. It does not show the product handles the pin. Re-measure after #5826 is deployed.
- Pause 50365573279 (18:57Z) timed out client-side while the scale writes landed (#5818 comment; the inline-retry latency risk is tracked in #5821).

## Resume leg: run 50375843715 (workflow_dispatch, 2026-12-18 19:51Z)

Start state in the log: `state=PAUSED` (19:53:07Z). `VERIFIED: the console reports RUNNING.` at 20:06:13Z. Independent ARM readback at 20:52Z (`temp/rs/armread-resume.txt`), 46 minutes after the VERIFIED line:

| Resource | Readback | Pre-pause value |
|---|---|---|
| loom-dab-preview | minReplicas=1 | 1 |
| loom-udf-runtime | minReplicas=1 | 1 |
| loom-directlake | minReplicas=1 | 1 |
| loom-transform-runner | minReplicas=1 | 1 |
| loom-mcp-bridge | minReplicas=1 | 1 |
| loom-mcp | minReplicas=1 | not measured (the #5818 comments name only the five apps above) |
| vm-loom-pbigw-centralus | PowerState/running | running |
| loompool | Online, DW200c | DW200c (same sku in the pause readback) |
| adx-csa-loom-z52x3p | state=Running | not measured before pause |
| aasloomk6mvh5sm6z7do | state=Succeeded (active) | not measured before pause |

The pre-pause value of 1 for the five named apps comes from the #5818 comment that records the restore ("all five apps read template minReplicas=1 again, with 1 Running replica each"). Failure shape: any app at min 0, or state `RESUME_FAILED` or `RESUMING`. None was read.

Console health: the CLI poll saw the console report `RUNNING`. The signed-in page load and UAT at that time were done by the orchestrator and are not measured in this document.

## Unattended idle auto-pause: `estate-idle-autopause.yml`, event `schedule`

| Run | Event | Started | Decision line | Verify line |
|---|---|---|---|---|
| 50195428347 | schedule | 2026-12-18 00:46:50Z | `AUTOPAUSE Commercial: PAUSE (idle) - idle 4385s >= 3600s (idleHours=1), no pipeline run in the window` (00:47:21Z) | `VERIFIED: the console reports PAUSED.` (00:52:54Z) |
| 50223244275 | schedule | 2026-12-18 04:15:08Z | `AUTOPAUSE Commercial: PAUSE (idle) - idle 5123s >= 3600s (idleHours=1), no pipeline run in the window` (04:15:43Z) | `VERIFIED: the console reports PAUSED.` (04:21:16Z) |

Both log `ignoring 2 stale queued run(s) older than 6 h (never started a job)` (#5801): `loom-dataplane-roll.yml` run 47900596493 and `deploy-loom-verify.yml` run 47899610809.

Both are `schedule` events, so neither is a `workflow_dispatch` substitute. The idle threshold on this estate was `idleHours=1`, not the default 2. These two runs have no independent ARM readback, only the console's VERIFIED line: per-resource ARM state not measured for these pauses. Population: only these two scheduled pause decisions were read for 2026-12-18; other scheduled runs in the window were not counted here.

### Resume after the auto-pause

Resume run 50235587528 (workflow_dispatch, 05:52:57Z) started at `state=PAUSED lastPausedAt=2026-12-18T04:21:16.388Z`, which is the end of auto-pause 50223244275, and logged `VERIFIED: the console reports RUNNING.` at 06:05:11Z. No ARM readback was taken for this resume: not measured. The ARM-backed resume evidence is run 50375843715 above.

## Final state

After run 50410589706 the independent readback shows every resource in the pause set paused or stopped (table above), and the console reported PAUSED. Whether PAUSED is the operator's declared state is not recorded here: not measured. No readback was taken after 23:40Z. None of these runs deleted anything.

## Gaps against the PRP acceptance criteria

- Pause per-resource ARM rows: filled for the 4 pause-set resources and 6 apps. LHDS AKS, App Gateway and PostgreSQL rely on the lane's own readback only.
- Resume: filled except the pre-pause value for `loom-mcp`, ADX and AAS, and the signed-in page load.
- Idle auto-pause: schedule runs cited; no ARM readback for them.
- Live SHA: filled; #5826 named as the unrolled estate change.
- Estate returned to declared state: declared state not recorded; current readback is PAUSED.
- #4876 stays open until the GCC-High lane also holds, and until #5826 is deployed and a pause is re-run without a manual patch.
