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

**A. Relay in the control plane (direct pg + @azure/event-hubs).** Rejected.
- Latency: a poll loop in-process can meet the 5 s p95 if the network path exists; no Job start cost. Unmeasured, since no such client exists.
- Failure and ordering: mark-after-send holds (`relayOnce`); a CP crash between send and mark re-sends, consumers upsert on `seq`. One CP replica per tenant partition needs a lease or leader election (the CP already has `subject-lock.ts`, not verified for this use).
- Blast radius: largest. The CP gets a standing PG connection to every tenant database and send rights on every tenant hub; a relay bug or stall shares a process with provisioning and auth. Cross-tenant risk: `relayOnce` refuses rows from another tenant, which is the only guard.
- Cloud parity: needs a network route CP to tenant PG. On `aks` it exists; on `containerApps` there are 0 peerings, so it fails there until a route is built. Gov depends on which `cpPlatform` GCC-High uses (not established here).
- Auto-bind: the CP must be granted a PG role per tenant database and Event Hubs Data Sender per hub, through the existing `ensurePrincipal` job; doable, new code.

**B. Relay in the engine pod.** B2 (sidecar) accepted; B1 rejected.
- B1, in-process in the HAPI JVM: reuses the live DataSource, so the outbox read costs no new connection. Needs the Event Hubs Java client in the plugin and a scheduler thread. Shares memory and CPU with the engine (limits 2 CPU / 2 Gi), so a relay fault can degrade writes.
- B2, a third container (sidecar) in the same pod: isolates the relay from the JVM, uses the pod's workload identity for both PG (same token flow) and Event Hubs (one new role assignment on the tenant hub). Own resource limits; restart does not restart HAPI. Needs a new image, digest-pinned and built like the scrubber (`build-fiab-images-acr-tasks.yml`), and a pod revision change per tenant.
- Latency: local network to PG, same VNet as Event Hubs private endpoint; best option for the 5 s p95. Unmeasured.
- Failure and ordering: replicas is 1, so one relayer per tenant with no election. If the engine is scaled later this needs a lease. Mark-after-send is identical. A pod down means no relay, but the outbox keeps the rows (7-day retention), and the writes are down too.
- Blast radius: one tenant. Rights are the tenant UAMI only (cannot send on another tenant's hub).
- Cloud parity: no cross-network route needed in either cloud; PG scope already differs per cloud in `fhir-engine-config.ts`. Event Hubs endpoint suffix differs in Gov (`servicebus.usgovcloudapi.net`) and must come from config, not code.
- Auto-bind: the role assignment and the sidecar come from `tenant.bicep` and `renderEngineManifest`; no user step. Gap alert consumers stay outside the pod.

**C. Job-per-poll (a PG Job or runCommand per cycle).** Rejected.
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
- The interceptor registration lane (#5893) and the relay lane ship separately; #5893 depends on the relay placement only through the outbox table it writes.
- W02b's line "the relay runs in the control plane image" no longer holds; the control plane keeps the change-feed pager and gap detector.
- Receipts owed on Commercial and GCC-High: lag p95 <= 5 s and a gap alert within 60 s. GCC stays supported-in-code, never exercised.

This amendment does not edit the Status line above; #5890's edit to that line and this section do not overlap.
