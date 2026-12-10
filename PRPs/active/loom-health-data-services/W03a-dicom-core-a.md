---
name: W03a-dicom-core-a
status: active
priority: P1
order: 6
depends_on: [W01b-close-deploy-receipts]
review: required
orchestrator_model: sonnet
implementer_model: sonnet
created: 2026-11-14
branch: feat/lhds-w3a-dicom-core
allow_parallel: true
---
# W3a — DICOM core, part A: dcm4chee image, Blob storage layout, DICOMweb gateway

## Goal
dcm4chee-arc-light runs per tenant on a stamp with hardened defaults, pixel data in per-tenant Azure Blob (CMK, versioning, lifecycle), and the Loom DICOMweb gateway in front exposes the AHDS-shaped `/v1` surface with PDP
filtering and audit. Change feed, tags, partitions, lifecycle, item/editor, viewer and load are `W03b-dicom-core-b.md`.

## Why
Imaging is the largest data volume and runs as a parallel track to FHIR (operator decision 3). The security defaults (AE registration enforced, HL7 auth on, DIMSE off) and the irreversible Blob layout must be right
before anything is stored.

## Scope / Non-goals
Items W3-1, W3-2, W3-3. Non-goals: everything in W03b; W6 DICOM export; the viewer product (W09). License posture: dcm4chee is MPL/LGPL, acceptable; Orthanc is off the table (AGPL, `OPERATOR-DECISIONS-2026-10-22.md` Q3).
> ASSUMPTION: W0-2 (dcm4chee on DEV, #5107) passed the ADR-002 bar, so dcm4chee is the engine; the fallback (Loom-built DICOMweb-on-Blob) is not in scope here. Confirm in `adr/ADR-002-dicom-engine.md` status line before starting.
GCC supported-in-code only, never exercised.

## Acceptance criteria
- [ ] W3-1: image pinned >= 5.35.2, Trivy CRITICAL = 0, cosign verify passes; a STOW from an UNREGISTERED AE title is rejected (fails if it is accepted), and a STOW from a registered AE succeeds (positive control); DIMSE listener port closed (a TCP connect to 11112 fails).
- [ ] W3-2: STOW then WADO is dataset-equivalent (operator decision 2026-12-06, #5555): every element the client sent outside file-meta group 0002, INCLUDING Pixel Data (7FE0,0010), comes back byte-identical, and the only allowed addition is Issuer of Patient ID (0010,0021), absent in the sent file and present in the returned one with exactly `DCM4CHEE.{PatientName,hash}.{PatientBirthDate,hash}` (probe patient: `DCM4CHEE.B9801C17.null`, 22 B; dcm4chee default coercion `SupplementIssuerOfPatientID`, `ArchiveDeviceFactory.java:1569-1576`, observed live in probe 47712403922); (0008,0054) and (0008,0056) were predicted but did not appear and are NOT allowed; any other difference fails, including (0010,0021) sent and changed. Whole-file sha256 is NOT the bar, because dcm4chee 5.35.2 regenerates group 0002 and re-encodes on retrieve (`DicomObjectOutput.java:68-93`, `RetrieveServiceImpl:722-737,911-919`); blob listing matches the documented tenant-year path layout; container shows CMK, versioning, soft delete on; Gov endpoint suffix test (`blob.core.usgovcloudapi.net`) fails if the Commercial suffix leaks.
- [ ] W3-3: the DICOMweb suite in `TEST-STRATEGY.md` section 3 has 0 failures; cross-tenant QIDO with tenant B token returns 0 rows (and 403 on direct study fetch); a 2 GB STOW keeps RSS < 2x request size (fails above 4 GB RSS); unauthenticated request is 401/403, a PDP timeout is 503.
- [ ] Live rows are claimed only against the W01b stamp; Commercial and GCC-High are separate receipts; GCC-High not exercised until an Actions run exists.

## Read first
`W0-RECEIPT.md` section W0-2 (dcm4chee findings); `adr/ADR-002`, `adr/ADR-004`; `apps/loom-health-pdp/README.md`; `scripts/measure/health/dicom-engine-{deploy,lib,ops}.sh` (reuse the W0 recipe); `AHDS-MODEL-MAP.md` (DICOMweb surface); `TEST-STRATEGY.md` section 3;
`platform/fiab/bicep/modules/health/{tenant,storage,aks}.bicep`; `CONTRACT-FREEZE-W2.md`.

## Owns
`apps/loom-health-dicom/**`; `apps/loom-health-dicom-gateway/**` (W3-3, `src/` root only; `src/{changefeed,tags,partitions,lifecycle}/**` belong to W03b);
`platform/fiab/bicep/modules/health/tenant.bicep` (DICOM storage block only); `apps/loom-health-cp/src/jobs/dicom-tenant-*.ts` (new).

## Must NOT touch
`apps/loom-health-fhir/**`; `engines.bicep` (W02a/W04/W05); `apps/loom-health-cp/src/relay/**`; `lib/copilot/health-tools.ts`, `lib/gates/registry/health.ts`, `lib/catalog/item-types/health.ts` (W03b/W02b); `apps/loom-health-pdp/policies/**`; `main.bicep`.

## Consumes
PDP decision API and its PROVISIONAL input fields (`CONTRACT-FREEZE-W2.md` section 1; W3-3 builds against them and MERGES after W2-3); tenant DB and keys from W1-2; stamp from W01b.

## Provides
Hardened engine image + Helm chart, tenant storage layout and `dicom-tenant.*` jobs, the gateway skeleton W03b extends (routes, PDP middleware, audit, Valkey cache).

## Steps
1. W3-1 image/Helm/LDAP (reviewed: security defaults), matrix row last.
2. W3-2 storage + CMK + lifecycle + content-hash table (one bicep PR, queued per INTERLOCK).
3. W3-3 gateway (after W3-1 contract; merge after W2-3 if it changed the PDP input).
W3-1 -> W3-2 and W3-1 -> W3-3 in parallel worktrees.

### Integration step (serialized)
- `.github/workflows/build-fiab-images-acr-tasks.yml`: add the dicom and gateway matrix rows only, last commit (freeze order). Owner: `W01b-close-deploy-receipts` (in the `depends_on` chain). W02a edits the same file for its scrubber row: rebase on whichever merged first.

## Validation
```bash
node --test apps/loom-health-dicom/tests/                                  # static contract (hardened-defaults file check); fails if AE enforcement flag is absent
helm lint apps/loom-health-dicom/chart && helm template apps/loom-health-dicom/chart | grep -c 'AE_ENFORCE'   # must be >= 1
cd apps/loom-health-dicom-gateway && npm ci && npm test                    # PDP filter, streaming memory assertion, QIDO caps
az bicep build --file platform/fiab/bicep/health.bicep --stdout >/dev/null
node scripts/ci/check-bicep-sync.mjs
# on-stamp (after W01b): STOW/WADO byte-equality + cross-tenant QIDO probe via scripts/measure/health/dicom-engine-ops.sh (reuse) - receipt table attached
```
Mutation receipts on a sandbox copy: flip AE enforcement off (unregistered-AE test RED); remove the PDP filter from QIDO (cross-tenant probe RED). Merged is "merged, not deployed".

## Rollback
Gateway + engine scaled to 0; Blob containers retained (never deleted on rollback); `LOOM_HEALTH_DICOM_ENABLED=false`.

## Docs to update
`docs/fiab/health/index.md` per-cloud table, `ARCHITECTURE.md` section 6, `adr/ADR-002` and `ADR-004` status lines, `docs/fiab/health/runbooks` (storage layout).

## Wave / Blocked-by / Branch / Worktree
Wave: 2 · Blocked-by: W01b-close-deploy-receipts (live verification) · Branch: feat/lhds-w3a-dicom-core · Worktree: E:/Repos/_lhds-w3a

## Hot files
`tenant.bicep`, `health.bicep`, `build-fiab-images-acr-tasks.yml` matrix (after W2-5's row), `apps/loom-health-pdp/input-contract.json` (read only). `touches_bicep: yes` (W3-2; serialized with W02a's W2-2).
Bicep queue: see PRPs/reference/GLOBAL-SCHEDULE.md

## Kickoff prompt
Fresh session, Sonnet. Read `PRPs/active/loom-health-data-services/W03a-dicom-core-a.md`, `CONTRACT-FREEZE-W2.md`, `adr/ADR-002-dicom-engine.md`, `adr/ADR-004-dicom-storage-layout.md`, and the W0-2 section of `W0-RECEIPT.md`. Reuse `scripts/measure/health/dicom-engine-*.sh`.
Review required on all three items (security defaults, irreversible layout, authorization). Proof of done: the Validation block plus the on-stamp receipt after W01b. Report merged vs deployed separately.

## Execution state

| Item | Status | Branch | Model | Evidence | Updated |
|---|---|---|---|---|---|
| W3-1 dcm4chee image + hardened defaults + Helm | merged | feat/lhds-w3-1-dcm4chee-image | sonnet | #5313 = `474898abf`, merged, not deployed. Local live verify passed (registered and unregistered AE, HL7, DIMSE off); Trivy CRITICAL 3 -> 0 through a patch layer; producer rows for the archive and LDAP images. #5315 (NetworkPolicy, AE enumeration, fail-closed read-back, `aeEnforce` string bypass) MUST land before any DICOM stamp is live. 2026-11-16: landed as #5335 = `c2f4e033d`, merged, not deployed. 23 tests through `helm template`; 7 mutations RED (author + reviewer); the port-set pin is weak (#5340). #5315 stays open until the change is live on a stamp. | 2026-11-17 |
| W3-2 Blob storage layout, CMK, lifecycle | merged | feat/lhds-w3-2-dicom-storage | sonnet | #5559 = `dac8ecbaa`, **DEPLOYED and VERIFIED on Commercial dev01 2026-11-30**. `tenant.create` chains `dicom-tenant.ensure-storage` (job.succeeded for both probe tenants). ARM read-back: `dicom-pixel-tiering` on `pixel/` (cool 90 d, non-current versions 365 d), versioning, 30 d blob/container soft delete, CMK `t-<slug>-st-pixel`, PNA Disabled, shared key off. Self-heal refuses to create over a soft-deleted `pixel` container and names the restore. Review: APPROVE. Mutations: Commercial suffix 1 RED, gcc-high suffix 5 RED, chain removed 4 RED, soft-delete check 1 RED, 0/0 policy 2 RED. Integration edits outside Owns: `compose.ts`, `main.ts`, `tenant-jobs.ts`, `fhir-engine-host.ts` (`PgSqlRunner` extraction). STOW/WADO byte-equality is owed by W3-4. GCC-High not exercised (#5123). | 2026-11-30 |
| W3-3 DICOMweb gateway | merged | feat/lhds-w3-3-dicomweb-gateway | sonnet | #5336 = `29e697583`, merged, not deployed. 74 tests against a stub archive and PDP: a fail-closed PDP, tenant B gets 0 QIDO rows and a 403 on a direct fetch, and STOW grows RSS 69 MiB on 2 GiB; 6 mutations RED. The encoded-separator guard is an equivalent mutant (defence in depth). Producer row added. Owed live: real-archive conformance, the real PDP Rego, pod RSS, receipts per cloud. The gateway workload (bicep/Helm) must set label `app.kubernetes.io/name: loom-health-dicom-gateway`, or the #5335 NetworkPolicy blocks it. Follow-ups #5340. | 2026-11-17 |
| W3-4 deliver dcm4chee to the stamp + Blob descriptor + ADR-002 token refresher (#5555) | merged | feat/lhds-w3-4-dicom-engine-delivery | sonnet | **2026-12-10: DEPLOYED and VERIFIED on Commercial dev01 (DICOM flag on for dev01 only, #5609).** Receipt probe 47739772548 VERDICT PASS (STOW, WADO dataset equivalence per the 2026-12-06 operator decision, Blob layout, cross-tenant QIDO 403 / 0 rows, unauthenticated 401). **ADR-002 kill criterion PASS**, run 48238748835 on `28ed37e15`: 2347/2347 STOWs over 200 min, 2 token expiries crossed, 8 credential rewrites, 0 archive restarts (receipt on #5555). Three probe defects were found live and fixed first, none in the engine: the leading-zero load UID and 600 s refresh vs the 300 s token (#5673), and BusyBox wget truncating the body at the first NUL (#5674). Follow-ups #5675. The version-purge vs immutability decision is made and implemented: ADR-004 (non-current versions purged after 365 d; a tenant with immutability or a legal hold has the purge forced to 0), `tenant.bicep:349` `dicomPurgeEffective`, pinned by `lhds-dicom-engine-flag.test.mjs:205`. The 365 d purge was read back live on dev01 by W3-2 (2026-11-30). The held-tenant path (`dicomImmutabilityOrLegalHold=true`) has not been exercised live. GCC-High not exercised: the PDP publish lane has no in-VNet runner there (#5123). **Slice 1 (2026-12-01, merged is not deployed):** `dicom-tenant.ensure-engine` / `.teardown` (CP jobs, runCommand like FHIR), per-tenant NetworkPolicies, least-privilege grant on `dicom_content_hash` (SELECT, INSERT, UPDATE of last_verified_at), Blob descriptor + refresher CronJob (`ldap/descriptor-sync.sh`), chained from `tenant.create`, torn down by `tenant.destroy`; OFF until `LOOM_HEALTH_CP_DICOM_IMAGE` + `LOOM_HEALTH_CP_DICOM_LDAP_IMAGE` are set. Edits outside Owns (serialized integration): `compose.ts`, `main.ts`, `tenant-jobs.ts`, `tenant-arm.ts`, `cp-bicep-fhir-identity.test.ts`; `tenant.bicep` gains one federated credential + `identityClientId`. **Owed:** archive image with the PostgreSQL Entra datasource plugin (password auth is Disabled), gateway workload delivery (must carry labels `app.kubernetes.io/name: loom-health-dicom-gateway` and `loom.health/tenant`), the live kill-criterion run (2 token expiries under STOW load, 0 failed STOWs), STOW/WADO byte-equality, version-purge vs immutability decision. Original brief: | Added 2026-11-29 by operator decision: no W03a item delivered the engine or wired its storage. ADR-002 kill criterion: at least 2 token expiries under STOW load, 0 failed STOWs (else Fallback B). Also owes the engine/gateway grant on `dicom_content_hash` and the version-purge vs immutability decision. Fresh session, review required. | 2026-11-29 |
