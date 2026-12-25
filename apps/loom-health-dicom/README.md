# loom-health-dicom

dcm4chee-arc-light 5.35.2 (ADR-002) with Loom's hardened defaults, plus the Helm chart that runs it
per tenant. LHDS W3-1. Not deployed by this directory alone: the ACR matrix row is a separate
integration PR, and the Blob storage descriptor is W3-2.

| Piece | What it is |
|---|---|
| `Dockerfile` | Thin layer on `dcm4che/dcm4chee-arc-psql`, pinned by digest. Carries no hardening. |
| `ldap/Dockerfile`, `ldap/harden.sh` | The `slapd-dcm4chee` config store (digest-pinned) plus the script that applies the defaults to it. |
| `chart/` | Renders LDAP StatefulSet, archive Deployment, Services. The archive pod has a `harden` initContainer, so the archive never boots on the image's accept-anything defaults. |
| `scripts/verify-image.sh` | Live acceptance on a private docker network (below). |
| `tests/` | Static + stub-driven contract; `node --test apps/loom-health-dicom/tests/`. |

## Hardened defaults

Hardening lives in the LDAP configuration store, not the image, because that is where dcm4chee keeps it.

- **AE registration enforced** (`AE_ENFORCE=true`): `dcmAcceptedCallingAETitle` lists the registered
  calling AEs (default `LOOMGW`); any other calling AE gets A-ASSOCIATE-RJ. The image default is "any if absent".
  DICOMweb addresses the archive's own AE title in the URL, so an unregistered title there is 404 in dcm4chee
  regardless of this flag. The flag governs DIMSE calling AEs.
- **HL7 auth on** (`HL7_AUTH=true`): `hl7AcceptedSendingApplication` replaces the accept-any wildcard sender.
- **DIMSE listener off** (`DIMSE_ENABLED=false`): the DICOM connections get no `dicomPort`, so nothing binds 11112.
  The chart exposes 11112 only when `hardening.dimseEnabled=true`.
- The allow-list is applied to EVERY archive AE under the device (`objectClass=dcmNetworkAE`, e.g. `DCM4CHEE_ADMIN`, `IOCM_*`),
  and every write is read back (a failed `ldapsearch` fails the init container; `cn=dicom`, `cn=dicom-tls` and HL7
  are all read).
- The chart refuses `aeEnforce` other than true unless `allowUnenforced=true` (compared as a string, so a quoted
  "false" is refused too), and refuses `dimseEnabled=true` unless `allowDimse=true`.
- **NetworkPolicy** (default-deny ingress): archive pods accept 8080 only from pods labelled
  `networkPolicy.gatewayPodLabels` (default `app.kubernetes.io/name: loom-health-dicom-gateway`, same namespace: the
  W3-3 gateway). 2575 (HL7) is denied to everyone unless `networkPolicy.hl7Enabled=true` (then gateway-only); 11112
  is opened (gateway-only) only with DIMSE on. The LDAP store accepts 389 from the archive pod only. Egress is not
  restricted. Requires a CNI that enforces NetworkPolicy.

## Patched jars

Upstream 5.35.2 ships netty-handler 4.1.136 (CVE-2026-75595), bcprov 1.84 (CVE-2026-8763) and
kafka-clients 4.2.1 (CVE-2026-110985, CVE-2026-111108, CVE-2026-111115; replaced with 4.2.2). The Dockerfile
swaps in netty-handler 4.1.137.Final and bcprov 1.85 (sha256-verified at build) and rewrites the WildFly
`module.xml` resource-root names. `bin/client/jboss-client.jar`, which shades the old netty and is not loaded by
the server, is removed. netty-handler is now one patch release ahead of its sibling netty modules (4.1.136);
patch releases are binary compatible and the live run boots and serves with this mix.

## Blob descriptor and token refresher (W3-4, #5555)

`ldap/descriptor-sync.sh` writes the tenant's `jclouds:azureblob` descriptor (`azureAd` mode) into the LDAP store and, on
every later run, rewrites only its `credential` (ADR-002: jclouds 2.7.0 has no managed-identity flow, shared key is refused,
a bearer token lives 89 minutes). The control plane (`apps/loom-health-cp/src/jobs/dicom-tenant-engine.ts`) delivers the
engine per tenant WITHOUT this chart (it has no helm in the runCommand pod) and keeps the two in step: a test lifts this chart's
hardened values and archive env names and compares them with what the control plane renders. The refresher is a CronJob
(`*/30`) whose pod template also runs once at delivery; an initContainer fetches the token with workload identity and hands
it over as a file. A newly created descriptor restarts the archive once; a refresh reloads its configuration (below) and never restarts it.

**Storage layout (ADR-004).** The descriptor also sets `dcmStoragePathFormat` to `<tenant>/{now,date,yyyy}/{0020000D}/{0020000E}/{00080018}`
(raw Study/Series/SOP UIDs, receipt year), rendered by `dicomStoragePathFormat` and tested equal to `dicomBlobPath`. The upstream default is a
`yyyy/MM/dd` tree with HASHED uids. The descriptor sets `identity=<account>`: dcm4chee-arc-light's `CloudStorage` hands `credential` to jclouds only when
`identity` is set.

**Bounded reload.** After a refresh the script POSTs `/dcm4chee-arc/ctrl/reload` on the tenant's archive Service (busybox `wget`, 5 tries 6 s apart, then
exit 4: the Job fails visibly). Source (dcm4chee-arc-light 5.35.2): `ArchiveCtrl.reload` -> `ArchiveServiceImpl.reload` -> `ArchiveDeviceProducer.reloadConfiguration`
-> `device.reconfigure(findDevice())` re-reads LDAP, `ArchiveDeviceExtension.reconfigure` replaces the in-memory storage descriptors; a jclouds `Storage` is built
from the descriptor per store/retrieve session (`StoreSessionImpl.getStorage`, `RetrieveServiceImpl.getStorage`), so the NEXT session uses the new credential.
Sessions already open keep the old token (valid ~89 min, refresh every 30). The reload runs on every refresh, not only when the token differs: Entra returns a
cached token while it is valid, so "unchanged in LDAP" does not prove the archive loaded it. The REST is unauthenticated (the `unsecure` WAR); the archive
NetworkPolicy admits this tenant's refresher pod on 8080 as the only control. Established from source and a busybox wget request capture, NOT yet measured live.

Not measured live: that a running archive uses a rewritten credential after the reload (the ADR-002 kill criterion: two token
expiries under STOW load, zero failed STOWs, else Fallback B), and that the image can authenticate to PostgreSQL with Entra
(the stamp server has password auth Disabled; the image needs the Azure datasource plugin the FHIR engine image carries).

## Archive schema (W3-4, #5555)

This image ships **no database schema**: upstream delivers it through the separate `dcm4che/postgres-dcm4chee` image, which the
managed stamp PostgreSQL never ran. Without it every archive query, including the startup probe's `/rs/instances/count`, returns HTTP 500.
The control plane applies it: `dicom-tenant.ensure-engine` runs the vendored dcm4chee-arc 5.35.2 SQL (`apps/loom-health-cp/src/jobs/dicom-archive-schema-sql.ts`,
byte-pinned by sha256 in its test) before the archive starts, only when the tenant database holds no archive table, in one transaction, then
grants the tenant identity SELECT/INSERT/UPDATE/DELETE on exactly the archive tables and USAGE on exactly its sequences. A database holding any
other table set (another version, or a partial schema) is refused untouched, never altered. Teardown removes it with the tenant database.

## Not covered here

- DICOMweb itself is unauthenticated (the upstream `unsecure` WAR): it is reachable only through the Loom
  gateway (W3-3) via the NetworkPolicy above. Not verified on a live cluster: enforcement depends on the CNI.
- Hostname validation of calling AEs/HL7 senders is not set: pod IPs are dynamic.
- Cosign signing and Trivy gating are CI steps; Blob storage and the token refresher are W3-2.
- GCC-High / IL5: supported-in-code only, never exercised (`cloud-parity.md`).

## Entra (passwordless) PostgreSQL auth (W3-4 slice 2, #5555)

The stamp PostgreSQL has password auth disabled. The image bakes the Azure identity JDBC extension
(`jdbc-auth.lock.tsv`, sha256-pinned, `azure-identity-extensions` 1.3.1) as resource-roots of WildFly's
`org.postgresql` module, so pgjdbc loads `authenticationPluginClassName` from its own class loader. The control plane
renders `POSTGRES_JDBC_PARAMS=sslmode=require&currentSchema=dcm4chee&authenticationPluginClassName=...` (the archive owns the `dcm4chee` schema; the tenant FHIR engine keeps `public`) (no leading `?`: `setenv.sh` adds one)
and `POSTGRES_USER=<tenant identity>`; the token comes from the pod workload identity. `scripts/verify-jdbc-auth.sh <image>`
proves the wiring without Azure.
