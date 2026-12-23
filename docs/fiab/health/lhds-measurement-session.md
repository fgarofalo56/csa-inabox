# LHDS measurement session (mode=measure)

The live-stamp measurement for ADR-007 A2 and the W2/W3 unblock questions Q1 to Q7 runs as one dispatch of `.github/workflows/lhds-dicom-probe.yml` with `mode=measure`. It reuses the probe's synthetic tenants and `az aks command invoke` path, plus its PDP publish approval and cleanup that always runs. Code: `scripts/measure/health/lhds-measure-run.mjs` (runner), `lhds-measure.sh` and `lhds-measure-pgq.sh` (in-cluster), `lhds-measure-lib.mjs` (parsing and decisions), `lhds-measure-sql.mjs` (SQL).

Status per boundary: Commercial dev01 only, supported in code, not yet exercised (the first dispatch is the receipt). Azure Government, GCC-High and GCC have no in-VNet runner for this lane; Archive-tier availability in Gov stays an open item (`PRPs/active/loom-health-data-services/AZURE-GOV-AVAILABILITY.md`).

## What it may touch

Writes happen only on the two synthetic tenants `ms-a-<yyyymmddhhmm>` and `ms-b-<...>` that the run creates and destroys: STOW, reject and delete calls, plus scratch triggers and tables named `loom_mq1_*` / `loom_mq6_*` in the tenant's archive schema, and the access tier of one blob in that tenant's pixel account. The create job grants the CI identity Storage Blob Data Contributor on that one account; it goes away with the account. The kept demo tenant is read only: one unauthenticated `GET /<demo>/fhir/metadata` and one `BEGIN READ ONLY` query against its database. No HL7 or DIMSE port is opened or connected to; that sub-item of Q6 is reported as `needsOperator`.

## What each changed question measures

The rejects use 113039^DCM, the only code run 51187952657 found hidden from both QIDO and WADO. 113038^DCM runs beside it in Q1 and Q3 as a comparison. If the archive's `GET /dcm4chee-arc/reject` list does not hold 113039, Q1 and Q3 report `UNKNOWN` with an `UNMEASURED` reason and Q6 runs its STOW load without rejects.

- Q1 counts the writes per step and records what a trigger row holds when an `instance` or `series` row is inserted or deleted. A rejection note instance is looked for as `sop_cuid` = Key Object Selection (KOS) plus `srcode_fk` pointing at a reject concept in `code`. A `series` row has no concept code, so a KOS series a user stored looks the same.
- Q3 rejects one instance, one series and one study, and counts the KOS rows in each listing to say whether an extra row is the rejection note. It then sends `DELETE studies/{uid}` for each of the three studies and records the archive's reason for a refusal.
- Q5 looks for the two study UIDs it stored in every QIDO answer, so studies left by earlier questions do not fail its control.
- Q6 installs the accepted ADR-007 A2 trigger set (INSERT and DELETE on `study`, `series` and `instance`; INSERT on `rejected_instance`; no UPDATE trigger). It times 30 rejects without and with the triggers, apart from STOW latency, and times the note lookup. Reject latency is measured directly against the archive, so it is not comparable with STOW latency through the gateway.

dcm4chee 5.35.2 has no REST route that deletes a single series or instance, so the session does not test one. Its source (`StudyMgtRS`, `PamRS`, `DeleteRejected`) has DELETE for a study, a patient and instances already rejected under a code; removing one series or instance means rejecting it first. This comes from reading the source, not from a run.

## Dispatch

```
gh workflow run lhds-dicom-probe.yml -f mode=measure -f measure_budget_min=45 -f questions=q1,q2,q3,q4,q5,q6,q7 -f demo_tenant=demo-loom-hea-ab3844
```

The run pauses at environment `health-pdp-publish` until an approver releases it. Expect about 4 to 5 hours: create and engines up to 45 minutes, Q1 to Q5 and Q7 about 90 minutes (Q3 includes a fixed 5 minute wait), Q6 bounded by `measure_budget_min` (six cells share it), cleanup up to 30 minutes.

## Before dispatching

1. Start PostgreSQL `psql-lhds-dev01-*` (the workflow starts only the AKS, through the power hold).
2. The control plane Container App `loom-health-cp` runs and its image includes the merged DICOM code. `ms-` tenants get 2048-bit keys only after a control plane rebuild that carries the updated `synthetic-tenant-prefixes.json`; before that they mint 3072-bit Advanced HSM keys (cost, not correctness).
3. The `loom-aca` runner fleet has a replica available (KEDA can sit at zero: `az containerapp job start` on the runner job).
4. An approver for `health-pdp-publish` is online.
5. No infra deploy or image build is running (the deploy re-locks the ACR mid-push).

## Output

Per question a JSON file (`q1.json` to `q7.json`), plus `summary.json` and `summary.md`, uploaded as the artifact `lhds-measure-results` and appended to the job summary. Each file names what was measured, the decision the plan asks for, and a status:

- `ANSWERED`: every sub-fact the decision needs was measured, each with its positive control.
- `PARTIAL`: some sub-facts are `UNKNOWN`; `reason` names each.
- `UNKNOWN`: nothing the decision needs was measured; `reason` names the step or value that was missing.
- `NEEDS_OPERATOR`: needs an operator action this run may not take. Sub-items of that kind appear under `needsOperator` without changing the status of the rest.

Exit code 0 means every selected question is `ANSWERED`; 2 means some are not (a statement about what was measured, not a defect); 1 means the runner or its cleanup failed. The summary opens with one line that says which: for example `Measured, 3 questions partial, 1 unmeasured, ...`, or `RUN FAILED` for exit 1. Result files hold no subscription id, tenant GUID, token or host name.

## Known limits

- The dcm4chee REST paths for reject and for hard delete or expiry (`/dcm4chee-arc/aets/DCM4CHEE/rs/studies/...`, `/dcm4chee-arc/reject`) are from the dcm4chee-arc-light documentation, not from this repo. A wrong path shows as an HTTP status in the step and an `UNKNOWN` for that step.
- The trigger SQL has run on a local PostgreSQL 16 against the vendored schema with hand-inserted rows. What dcm4chee itself writes is only known after a live run.
- Q5 does not try a custom (private tag) query attribute: that needs an archive configuration write. Q5 therefore stays `PARTIAL`.
- Q7 does not run Patient CRUD or the search count; dispatch `lhds-fhir-crud-probe.yml` in the same window and cite that run. Q7 stays `PARTIAL` until then.
- Q6 commit order is only measured when `track_commit_timestamp` is on (a server-start parameter this run does not change); otherwise it is `UNKNOWN` and the insert-time versus `seq` count is labelled a proxy.
- If the run is killed, scratch objects live in the synthetic tenant's database and are dropped with it at tenant destroy; leftover Jobs and ConfigMaps in `loom-health` carry `ttlSecondsAfterFinished`.

After the run, stop AKS and PostgreSQL. Then confirm no `ms-*` tenant row or storage account remains (the audit accounts are retained by design).
