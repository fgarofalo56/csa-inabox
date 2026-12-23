# ADR-007 — Async write path: transactional outbox, Event Hubs, idempotent consumers

Status: Proposed. Date: 2026-10-22. W2-4 (2026-12-21): outbox interceptor, relay core, gap detector and change-feed pager are in code and unit-tested, NOT yet registered in the engine or wired to Event Hubs/PostgreSQL adapters; merged is not deployed. Evidence: `../research/terminology-conformance-ops-facts.md` section C (Event Hubs limits), `../research/azure-gov-availability.md`.

## Context
Downstream consumers (lakehouse sink, subscriptions, DICOM-to-FHIR
`ImagingStudy`, audit index, MPI) must never lose a change and must never slow
the synchronous write path. Event Hubs Premium/Dedicated are in Gov audit
scope (research; Premium/Dedicated Gov SKU availability UNVERIFIED — W0 confirms).

## Options
1. Engine-native subscriptions pushing to consumers — rejected: at-most-once in practice, no replay.
2. Change-data-capture from PostgreSQL (logical decoding) — strong, but couples consumers to engine schemas; kept as the backfill tool.
3. **Transactional outbox** in each tenant database written in the same transaction as the resource (engine interceptor for HAPI; dcm4chee's audit/export hooks for DICOM), relayed to Event Hubs by a relay worker with offsets, consumed idempotently — chosen.
4. Service Bus instead of Event Hubs — Service Bus is the right fit for work queues (conversion jobs, de-id jobs, export jobs: FIFO, dead-letter, sessions); Event Hubs for the change stream (replayable log). **Both are used, by role.**

## Decision
- Outbox row: `(seq bigserial, tenant, kind: fhir|dicom, resourceType, id, versionId, op, occurredAt, hash)`; no payload (consumers fetch by id/version; keeps PHI out of the event path).
- Relay: one worker per tenant partition, publishes to the tenant's hub with `seq` as the idempotency key; marks rows relayed; retention 7 days in the table, 90 days in Event Hubs Premium (cited max).
- Consumers: `(tenant, kind, id, versionId)` upsert semantics; a consumer records the highest contiguous `seq` and alerts on a gap > 60 s (the "exactly-once-ish" contract: at-least-once + idempotent + gap detection).
- Work queues (conversion, de-id, export, reindex, evacuation copy) use Service Bus queues/sessions with dead-letter + alert; KEDA scales workers on queue length.
- Change feed APIs exposed to tenants (AHDS shape) read from the outbox table with `seq` paging.

## Consequences
A second durable write per resource (one row); relay lag is an SLO (5 s p95).
Replay/backfill is a query over the outbox or a CDC run, both without touching
the engines' hot path.

## Reversal cost
Low; the outbox table is additive and consumers are isolated.

## Amendment A1 (2026-12-21): where the relay runs

Status: Accepted (operator, 2026-12-21): B2, the relay as a digest-pinned sidecar in the engine pod. Tracking: #5892. Code context: #5890 (relay core as ports only).

ADR-007 says "one worker per tenant partition" and does not say where it runs. #5890 implements `relayOnce` (read unrelayed rows in ascending `seq`, publish, then mark relayed) behind two ports, `OutboxReader` (PostgreSQL) and `EventSink` (Event Hubs). Nothing implements the ports yet. This section compares the places the worker can live. Facts below are from the code at origin/main plus #5890; anything not found in code is marked unmeasured.

### Measured facts that constrain the choice
- The control plane (CP) has no PostgreSQL client and no `@azure/event-hubs` dependency (`apps/loom-health-cp/package.json`: cosmos, identity, jose, zod). It runs SQL against tenant PG only through `runPgJob` (`fhir-engine-host.ts`): ARM runCommand applies a Job, polls status every 6 s, reads logs. runCommand is polled every 3 s and Microsoft documents a 60 s pod-scheduling timeout (`aks-run-command.ts`).
- Where the CP runs differs by placement: on `containerApps` it sits outside the stamp VNet (0 peerings, measured 2026-11-21, comment in `health.bicep`); on `aks` it is inside the stamp VNet. PG is on a delegated subnet with a private DNS zone; Event Hubs has a private endpoint and zone (`stamp.bicep`).
- The engine pod already has what a relay needs for PG: workload identity, and a JDBC datasource whose credential is an Entra token minted by the azure-identity-extensions plugin (`fhir-tenant-config.ts`). It has no Event Hubs role or client today. The pod has two app containers (hapi, scrubber), egress is open by design (a NetworkPolicy cannot express the login FQDN), and replicas is 1.
- The outbox table is written by the interceptor in the engine's own transaction (#5890), so the engine already holds a live DataSource to that database.
- Event Hubs is Premium in the production profile; Premium/Dedicated availability in Gov is still UNVERIFIED per this ADR's header.

### Options

**A. Relay in the control plane (direct pg + @azure/event-hubs).**
 Rejected.
- Latency: a poll loop in-process can meet the 5 s p95 if the network path exists; no Job start cost. Unmeasured, since no such client exists.
- Failure and ordering: mark-after-send holds (`relayOnce`); a CP crash between send and mark re-sends, consumers upsert on `seq`. One CP replica per tenant partition needs a lease or leader election (the CP already has `subject-lock.ts`, not verified for this use).
- Blast radius: largest. The CP gets a standing PG connection to every tenant database and send rights on every tenant hub; a relay bug or stall shares a process with provisioning and auth. Cross-tenant risk: `relayOnce` refuses rows from another tenant, which is the only guard.
- Cloud parity: needs a network route CP to tenant PG. On `aks` it exists; on `containerApps` there are 0 peerings, so it fails there until a route is built. Gov depends on which `cpPlatform` GCC-High uses (not established here).
- Auto-bind: the CP must be granted a PG role per tenant database and Event Hubs Data Sender per hub, through the existing `ensurePrincipal` job; doable, new code.

**B. Relay in the engine pod.**
 B2 (sidecar) accepted; B1 rejected.
- B1, in-process in the HAPI JVM: reuses the live DataSource, so the outbox read costs no new connection. Needs the Event Hubs Java client in the plugin and a scheduler thread. Shares memory and CPU with the engine (limits 2 CPU / 2 Gi), so a relay fault can degrade writes.
- B2, a third container (sidecar) in the same pod: isolates the relay from the JVM, uses the pod's workload identity for both PG (same token flow) and Event Hubs (one new role assignment on the tenant hub). Own resource limits; restart does not restart HAPI. Needs a new image, digest-pinned and built like the scrubber (`build-fiab-images-acr-tasks.yml`), and a pod revision change per tenant.
- Latency: local network to PG, same VNet as Event Hubs private endpoint; best option for the 5 s p95. Unmeasured.
- Failure and ordering: replicas is 1, so one relayer per tenant with no election. If the engine is scaled later this needs a lease. Mark-after-send is identical. A pod down means no relay, but the outbox keeps the rows (7-day retention), and the writes are down too.
- Blast radius: one tenant. Rights are the tenant UAMI only (cannot send on another tenant's hub).
- Cloud parity: no cross-network route needed in either cloud; PG scope already differs per cloud in `fhir-engine-config.ts`. Event Hubs endpoint suffix differs in Gov (`servicebus.usgovcloudapi.net`) and must come from config, not code.
- Auto-bind: the role assignment and the sidecar come from `tenant.bicep` and `renderEngineManifest`; no user step. Gap alert consumers stay outside the pod.

**C. Job-per-poll (a PG Job or runCommand per cycle).**
 Rejected.
- Latency: cannot meet 5 s p95. One `runPgJob` costs at minimum one 6 s status poll sleep before the first read, plus pod schedule, image start, and a 3 s runCommand poll per kubectl call. The measured Job start latency is NOT recorded in code or receipts, so the exact figure is unmeasured; the 6 s poll floor alone exceeds 5 s.
- Failure and ordering: workable (Jobs are idempotent), but a Job cannot send to Event Hubs without becoming option B in a different shape.
- Blast radius: low per run, high in volume: one Job and several runCommands per tenant per cycle against the 60 s ARM scheduling limit and ARM throttling. Cost is unmeasured.
- Cloud parity: same as the existing PG Jobs.
- Auto-bind: nothing new, but it fails the SLO, so it is useful only as the backfill and reconciliation path, not the live relay.

### Decision
B2: the relay is a sidecar container in each tenant's engine pod, using the pod's workload identity for both PostgreSQL and Event Hubs. Rejected, one line each:
- A, relay in the control plane: needs a pg and Event Hubs client the CP lacks, a standing connection to every tenant database, and a network route that does not exist on the `containerApps` placement (0 peerings).
- B1, in-process in the HAPI JVM: a relay fault shares memory and CPU with the engine and can degrade writes; a sidecar has its own limits and restarts alone.
- C, Job-per-poll: the 6 s status poll floor in `runPgJob` alone exceeds the 5 s p95 target (Job start latency itself is unmeasured); kept only for backfill and reconciliation.

### Consequences
- New relay image, built and shipped like the scrubber: a row in the `build-fiab-images-acr-tasks.yml` matrix, Trivy and cosign gates, and a digest pin resolved and verified by deploy-health (a setting beside the fhir and scrubber images, refused unpinned). `renderEngineManifest` adds the container and the revision hash includes its digest, so every engine re-applies on the next ensure.
- Event Hubs Data Sender granted to each tenant identity on that tenant's hub only, from `tenant.bicep` (`touches_bicep: yes`). The Event Hubs endpoint suffix comes from config, since Gov differs.
- replicas stays 1, so there is one relayer per tenant with no election; scaling the engine later needs a lease.
- Wiring note (2026-12-23): listing the interceptor by class name now gives it a writer on the engine's datasource, in the write's transaction (engine-config-probe C12). It is still not listed by the control plane. Open before it is: the frozen row carries no facility partition (two facilities of one tenant can hold the same client-assigned id), and batch-job writes do not pass the REST server's interceptors.
- The interceptor registration lane (#5893) and the relay lane ship separately; #5893 depends on the relay placement only through the outbox table it writes.
- W02b's line "the relay runs in the control plane image" no longer holds; the control plane keeps the change-feed pager and gap detector.
- Receipts owed on Commercial and GCC-High: lag p95 <= 5 s and a gap alert within 60 s. GCC stays supported-in-code, never exercised.

This amendment does not edit the Status line above; #5890's edit to that line and this section do not overlap.

## Amendment A2 (2026-12-21): who writes DICOM outbox rows

Status: Accepted (operator, 2026-12-23 UTC): Option C, with the corrections recorded under Decision below. Text the measurement disproved is struck through. Tracking: LHDS issue "ADR-007 A2, who writes DICOM outbox rows" (Refs #5906, #5892, #5893). A1 settled where the relay runs; it did not say what produces `kind=dicom` rows. For FHIR the producer is the HAPI interceptor (#5890), which inserts in the engine's own transaction. For DICOM nothing writes rows today: #5906 adds the change-feed pager and purge planner over the `OutboxReader` port, and the DICOM tag and partition work that would feed them is blocked on this. Facts are from code at origin/main; anything not in code is marked unmeasured.

### Measured facts
- The gateway (`apps/loom-health-dicom-gateway`) routes only `qido`, `wado` and `stow`: GET, HEAD and POST. Any other method or path is 404 or 405 before authentication (`routes.ts`; the README lists `delete` under "Not here"). It has no PostgreSQL client or config key (`config.ts` holds PDP, public base, archive template, AET, timeouts, STOW cap).
- The archive Service is reachable only from pods labelled as the tenant's gateway, on port 8080 (NetworkPolicy, `dicom-tenant-gateway.ts`). ~~Whether any other port (DIMSE, HL7) is exposed by the Service is unmeasured.~~ Corrected 2026-12-23: the Service exposes only http 8080 (Q6). Whether DIMSE or HL7 accept data from outside the gateway is still open.
- The archive is dcm4chee-arc-light 5.35.2, PostgreSQL flavour, digest-pinned (`apps/loom-health-dicom/Dockerfile`). It stores in the tenant database named by `POSTGRES_DB`; the control plane applies the vendored 5.35.2 schema (`dicom-archive-schema-sql.ts`, sha256-asserted) and grants the archive identity DML on those tables, explicitly no TRIGGER, TRUNCATE or REFERENCES (`dicom-tenant-engine.ts`). The control plane therefore already owns DDL on that database.
- The outbox DDL (`outbox.sql`) is created by the FHIR plugin's `ensureSchema`; the DICOM database has no `loom_outbox` table. Row shape is frozen (CONTRACT-FREEZE-W2 section 2): `kind=dicom`, `resource_type` is `study|series|instance`, `id` the UID, `version_id NOT NULL`, `op` in create/update/delete, no payload. DICOM has no version number; the mapping for `version_id` and `hash` is not defined and is part of this decision.
- The gap detector flags a missing `seq` in rows that exist. It cannot see an event that was never inserted.

### Options

**A. Gateway-side observer (STOW and DELETE through Loom's gateway).**
- Completeness: sees only requests that pass the gateway. A STOW reply can report partial success (stored and failed SOP lists), so the observer must parse the reply body to know which instances committed; the gateway buffers bodies only up to 16 MiB. Bypassed: anything dcm4chee does itself (scheduled deletion, rejection expiry, storage verification, any DIMSE or HL7 ingest if a port is exposed), and the future DELETE route only if every delete goes through it. Lifecycle deletes in W3-5 are Loom-initiated but their path is not built yet.
- Ordering: `seq` reflects the order the gateway inserted rows, not the order the archive committed.
- Transactions: none. Archive commit and outbox insert are two systems. A gateway crash after the archive commits loses the event; inserting first can publish an event for a store that failed. Neither is detectable by the gap detector.
- B2 fit: the gateway would need a PG role and connection per tenant, new code in a service that today holds none. The relay sidecar is unchanged.
- Blast radius: on the request path of every STOW; a PG outage either fails uploads or silently drops events.
- Cloud parity: no cloud-specific part. Auto-bind: needs a PG grant and env wiring from the control plane.

**B. dcm4chee export, audit or notification hooks.**
- What 5.35.2 exposes (documentation, not measured against our image): Export Rules that queue an Exporter (DICOM, WADO and custom exporters, a custom one being a jar on the archive's class path) per received instance ([Export Rule](https://github.com/dcm4che/dcm4chee-arc-light/wiki/Export-Rule), [Exporter descriptor](https://dcm4chee-arc-cs.readthedocs.io/en/latest/networking/config/exporter.html)); an Audit Logger that emits DICOM audit messages over syslog UDP or TLS and supports suppress criteria ([Audit Logger](https://github.com/dcm4che/dcm4chee-arc-light/wiki/Audit-Logger), [Emission of Audit Messages](https://github.com/dcm4che/dcm4chee-arc-light/wiki/Emission-of-Audit-Messages)); the instance availability task table `ian_task` exists in the schema. Export rules fire on receive, so they do not cover delete; whether an audit message exists for each delete and reject path is unmeasured.
- Completeness: audit covers store and delete if the archive emits for every path (unmeasured). UDP syslog is lossy by design; TLS syslog needs a listener that is up when the archive writes.
- Ordering: emission is asynchronous through a queue; order and timing are not tied to commit order.
- Transactions: none. Delivery is after commit and at most once on UDP.
- B2 fit: a syslog listener could live in the relay sidecar over localhost, but then the sidecar parses DICOM audit XML and owns a second ingest path next to the outbox.
- Coupling and upgrade risk: configuration lives in the archive's LDAP store (we manage it in `ldap/harden.sh` and `descriptor-sync.sh`), message formats and queue behaviour change with archive versions, and a custom exporter jar would be our code inside the WildFly module tree, which the Dockerfile already patches by hand for CVEs. Highest upgrade cost of the three.
- Cloud parity: no cloud-specific part. Auto-bind: LDAP configuration through the existing descriptor sync.

**C. PostgreSQL triggers on the archive tables writing `loom_outbox` (new option from the code).**
- Idea: the control plane, which already applies the archive schema and holds DDL rights, also creates `loom_outbox` in the DICOM database and AFTER INSERT and AFTER DELETE triggers on `study`, `series` and `instance`, ~~plus an AFTER UPDATE trigger on `instance` for the rejection state change (`reject_code_fk`) that models a soft delete~~ (corrected 2026-12-23: a reject does not update `reject_code_fk`; see Decision). Triggers run as the writing role; the archive's DML grant needs INSERT on `loom_outbox` and USAGE on its sequence.
- Completeness: every writer that goes through the database, including dcm4chee's own internal jobs, direct access and lifecycle deletes. It does not see blob-only changes; W3-5 purge deletes blobs after a delete already produced a row. ~~Whether soft delete is one UPDATE on `instance` or a separate table write is unmeasured.~~ Measured 2026-12-23: it is a separate table write, to `rejected_instance`. ~~Trigger noise is a risk: each store also updates `series` and `study` counters,~~ (corrected: the STOW steps measured no `series` or `study` UPDATE; a reject does update both) so only INSERT and DELETE are hooked there.
- Ordering and transactions: the row commits in the same transaction as the metadata row, so a rolled-back store leaves no event and a committed one cannot lose its event. `seq` is assigned at insert, so two concurrent STOWs can commit out of `seq` order; `relayOnce` reads unrelayed rows by ascending `seq`, so a late lower `seq` is relayed late but not lost, and the 60 s gap alert must tolerate that. This applies to FHIR as well and has not been measured for either. Pixel data is written to Blob around the metadata commit; the order is unmeasured, so an event can precede blob visibility.
- B2 fit: best. The same relay image reads `loom_outbox` the same way; it needs a second sidecar placement in the archive pod (`dcm-<tenant>`), using the pod's workload identity and the same Entra JDBC flow the archive already uses. Whether the #5893 sidecar image is parameterised for that pod is unmeasured.
- Blast radius: a trigger fault aborts the archive's store transaction for that tenant, which is the same fail-closed posture as the FHIR interceptor. Per tenant only.
- Coupling and upgrade risk: depends on 5.35.2 table and column names. The schema is already pinned by version and sha256, so a bump has a test to extend (assert trigger targets exist). Triggers are applied by a separate idempotent step, since the schema step runs only when no archive table exists.
- Cloud parity: plain SQL and the same image digest in every cloud; Event Hubs suffix from config as in A1. Auto-bind: one more `ensure-engine` step beside the schema steps, re-asserted on the existing refresh schedule so a dropped trigger heals.

### Recommendation
Option C, with a periodic reconcile of archive instance counts against the outbox (the archive already serves `/instances/count`) as the backstop that the gap detector cannot provide. A is rejected for completeness and for having no transaction with the store; B is kept only as a possible audit cross-check.

### Decision
Option C, accepted by the operator on 2026-12-23 UTC. A and B are not built. The measurement behind it is run 51187952657 (Commercial dev01, 2026-12-23). The run exited 2 because some questions were left partial or unmeasured: Q3, Q4 and Q7 are PARTIAL, Q5 is UNKNOWN, and Q6 has one item that needs an operator test.

Corrected trigger set, all writing `loom_outbox`:
- AFTER INSERT and AFTER DELETE on `study`, `series` and `instance`.
- AFTER INSERT on `rejected_instance`, which is how a soft delete is detected. No UPDATE trigger on `instance`: the reject changed no `reject_code_fk`.

A reject also inserts one `series` row and one `instance` row (the same for a one-instance reject and a three-instance reject). These are probably the rejection note, which the run did not confirm. They must not produce create events, and the implementing lane must confirm how to recognise them. A hard delete and the expiry call removed more `series` and `instance` rows than the images stored, so the same lane must decide what the DELETE triggers do with those rows.

`version_id` is a monotonic counter per UID. `hash` is a hash of UID, level and op. The counter has to survive both the deletion of the archive row and the 7-day outbox retention.

The periodic reconcile of archive instance counts against the outbox stays, and it has to account for the rows a reject adds.

### Measured 2026-12-23 (run 51187952657, Commercial dev01)
- Writes per step (Q1, a counting trigger on 41 of 41 archive tables). A one-instance STOW inserts into `study`, `series`, `instance`, `location`, `patient`, `patient_id`, `person_name`, `soundex_code` and `dicomattrs`, and updates `patient`. A multi-series STOW (3 series, sent as 3 requests) inserts 1 `study`, 3 `series` and 3 `instance` rows.
- Soft delete (Q1): inserts into `rejected_instance`, `series`, `instance`, `location`, `code` and `dicomattrs`, and updates `study`, `series` and `patient`. The reject code used was the first in the archive's list (113038 by the order in the Q2 result), not 113039. The write set of a 113039 reject was not measured.
- Hard delete (Q1, study level, 204): deletes from `study`, `series`, `instance`, `rejected_instance` and `dicomattrs`; `location` rows are updated, not deleted.
- Expiry (Q1): `DELETE /dcm4chee-arc/reject/{code}?rejectedBefore=` returned 200 and deleted `study`, `series`, `instance`, `rejected_instance` and `dicomattrs` rows. This was the on-demand call. A scheduled expiry job was not observed, and nothing purged on its own within 5 minutes (Q3).
- Overhead (Q6): STOW p95 without and with triggers was 80 ms and 76 ms at 100 images, and 82 ms and 79 ms at 1,000. The single-image cell has one sample and no p95. No STOW failed, and 1,121 instance INSERT events matched 1,121 successful STOWs. The measured trigger set was the earlier one (INSERT and DELETE on the three tables, UPDATE on `instance`), so it had no `rejected_instance` trigger.
- Privileges (Q6): the admin identity created the triggers, the tenant role's insert grant was enough, and the tenant role was refused CREATE TRIGGER.

### Still open
- Commit order versus `seq` under concurrent STOW: `track_commit_timestamp` is off. Insert time against `seq` showed 0 inversions, which does not measure commit order.
- Whether the DIMSE and HL7 ports accept data from outside the gateway (needs an operator test). The Service exposes only http 8080, with no HL7 port, and the run could not read the NetworkPolicy. The 1,121 match shows no outside writer during that window only.
- Blob write versus metadata commit order: 10 of 10 compared pairs tied at one-second resolution.
- How to recognise the rows a reject adds.
- Latency and privileges with the `rejected_instance` trigger in place.
- Gov and GCC receipts, all of them, GCC-High included. GCC stays supported-in-code, never exercised.
- Whether audit messages exist for every delete and reject path (only if B is kept as a cross-check).
