#!/usr/bin/env node
/**
 * GUARDRAIL: env-sync  (merge-blocker)
 * ------------------------------------------------------------------------
 * RULE (no-vaporware.md "Bicep sync requirement"):
 *   Every `process.env.LOOM_*` name that the fiab-console reads at runtime
 *   must EITHER be emitted by the platform bicep (so a from-scratch
 *   `az deployment` produces a working console) OR be explicitly declared
 *   here as a legitimately runtime-only / derived / opt-in variable.
 *
 *   A var that code reads but bicep never sets is silent config drift: it
 *   worked in the live deployment (where someone `az containerapp update`-d
 *   it by hand) but a clean redeploy ships it unset -> the feature gates off
 *   or 500s. This check catches that class before merge.
 *
 * WHAT IT DOES:
 *   1. Collects every LOOM_* name read under apps/fiab-console/{app,lib}.
 *   2. Collects every LOOM_* name emitted anywhere under
 *      platform/fiab/bicep/**\/*.bicep  (env-array `name: 'LOOM_..'` AND any
 *      other CODE reference — params, vars, string interpolation) — with
 *      DOCUMENTATION excluded: `//` comments, block comments, and the argument
 *      of `@description(…)` / `@metadata(…)`. See `stripBicepDocs` for why
 *      (until 2026-08-04 this scanned raw text, so a var merely NAMED in prose
 *      read as "the deploy sets this"; the guard was measuring documentation).
 *   3. Reports read-but-never-emitted names that are NOT covered by an
 *      ALLOWLIST_PATTERN or the explicit ALLOWLIST below. Exits 1 if any.
 *
 * HOW TO ADD AN ALLOWLIST ENTRY (when you add a NEW read-only-at-runtime var):
 *   - If it fits an existing category (a tuning knob, a backend selector, a
 *     secret injected via KV secretRef, an AAD scope / host-suffix derived
 *     from the cloud, an *_API_VERSION pinned in code, an *_ENABLED flag),
 *     it is already matched by an ALLOWLIST_PATTERN — nothing to do.
 *   - Otherwise, if the var is genuinely derived at runtime (e.g. computed
 *     from another emitted var) or is an OPT-IN feature that is intentionally
 *     unset by default, add its exact name to the explicit ALLOWLIST array
 *     with a one-line `// reason`.
 *   - If instead the var SHOULD ship with the deployment, do NOT allowlist it
 *     — add it to the console app's env array in
 *     platform/fiab/bicep/modules/admin-plane/main.bicep (or the owning
 *     module). That is the fix this guard is asking for.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLogicalLines } from './_logical-lines.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

const CONSOLE_ROOT = path.join(REPO_ROOT, 'apps', 'fiab-console');
const BICEP_ROOT = path.join(REPO_ROOT, 'platform', 'fiab', 'bicep');

// ── Allowlist patterns: whole categories of legitimately-runtime-only vars ──
// Each is a regex tested against the bare NAME (e.g. "LOOM_QUERY_CACHE").
const ALLOWLIST_PATTERNS = [
  /_BACKEND$/,              // backend selectors — Azure-native is the DEFAULT; only set to opt into an alternative (no-fabric-dependency.md)
  /_ENABLED$/,              // feature toggles — default off, code has a fallback
  /_MS$/,                   // millisecond tuning knobs / TTLs / budgets (code default)
  /_TTL(_MS)?$/,            // cache TTLs
  /_BUDGET_MS$/,            // time budgets
  /_MAX_[A-Z0-9_]+$/,       // MAX_ROWS / MAX_TABLES / MAX_NODES / MAX_CONCURRENCY caps
  /_CONCURRENCY$/,          // concurrency caps
  /_POLLS$/,                // poll-count knobs
  /_CACHE$/,                // cache on/off knobs
  /_RATE_LIMIT$/,           // rate-limit knob
  /_ROWS_PER_PAGE$/,        // paging knob
  /_MAX_AGE_SECS$/,         // session lifetime knob
  /_KEY$/,                  // secrets — injected via KV secretRef (not a plain bicep env literal)
  /_SECRET$/,               // secrets — KV secretRef
  /_TOKEN$/,                // secrets — KV secretRef / PAT
  /_BEARER$/,               // secrets — KV secretRef
  /_CONNECTION_STRING$/,    // secrets — KV secretRef
  /_SCOPE$/,                // AAD resource scopes derived from the cloud (cloud-endpoints.ts)
  /_SUFFIX$/,               // data-plane host suffixes derived from the cloud
  /_API_VERSION$/,          // service API versions pinned in code with a default
  /_MCP_ENDPOINT$/,         // opt-in MCP server endpoints (unset unless deployed)
];

// ── Explicit allowlist: named vars that are runtime-derived, ambient, or opt-in.
// Seeded from the CURRENT tree (2026-07). Each MUST carry a reason.
const ALLOWLIST = new Set([
  // ---- Build / ambient (injected by the container runtime or platform, not app bicep) ----
  'LOOM_CONSOLE_URL',               // read only inside GENERATED hosted-app source (workshop eject-to-code server.js template in _palantir-codegen.ts) — the eject route seeds it as an app binding; never a console-runtime var
  'LOOM_READ_WARMER_DISABLED',      // runtime-only opt-out for the dashboard read-warmer (lib/perf/read-warmer.ts) — warming is on by default, never a deploy dependency
  'LOOM_READ_WARMER_INTERVAL_MS',   // runtime-only tuning knob for the read-warmer interval (default 10 min)
  'LOOM_WARMER_ARM_CONCURRENCY',    // runtime-only tuning knob: max warmer ARM reads in flight (arm-read-gate.ts, default 8, clamped 1..32) — bounded without it, never a deploy dependency
  'LOOM_WARMER_ARM_READS_PER_SEC',  // runtime-only tuning knob: warmer ARM read token-bucket rate (arm-read-gate.ts, default 10, clamped 1..25) — bounded without it, never a deploy dependency
  'LOOM_DL_FRAME_TTL_SECONDS',       // WS-3.3 runtime-only tuning knob: how long the Direct Lake substitute reuses a resolved Delta frame/version before re-framing (default 30s in columnar-cache-query.ts) — framing works without it, never a deploy dependency
  'LOOM_BUILD_SHA',                 // stamped at image build time
  'LOOM_BUILD_TIMESTAMP',           // stamped at image build time
  'LOOM_APP_REVISION',              // ambient container revision fallback for the PSR-1 perf runner (CONTAINER_APP_REVISION is the real ACA-injected value; this is a manual override) — never a blocking dependency
  'LOOM_URL',                       // ambient console base-URL fallback for the PSR-1 perf runner's page-TTI GETs (LOOM_CONSOLE_BASE_URL / the request origin take precedence); also the standard UAT/e2e base-URL convention
  'LOOM_TENANT_ID',                 // ambient Entra tenant (from MSI / token)
  'LOOM_ENTRA_TENANT_ID',           // ambient Entra tenant alias
  'LOOM_REGION',                    // ambient deployment region
  'LOOM_AZURE_LOCATION',            // ambient deployment region alias
  'LOOM_GCCH',                      // cloud flag derived from ARM environment
  'LOOM_IL5',                       // cloud flag derived from ARM environment
  'LOOM_TEMPLATE_TENANT',           // opt-in multi-tenant template mode
  'LOOM_SKIP_DEPLOY_PREFLIGHT',     // dev/opt-in escape hatch
  'LOOM_UDF_ALLOWED_FUNCTION_BASES',// OPT-IN operator approval list for per-item UDF function-host overrides (lib/azure/udf-endpoint-policy.ts). Unset by default: the bicep-emitted LOOM_UDF_FUNCTION_BASE is the only approved endpoint, which is the secure default — an operator adds a host here only to allow their own Azure Function App.
  'LOOM_CLI_APP_IDS',               // OPT-IN list of client ids of the apps that may sign in as a service principal (app/api/auth/cli-session). Unset by default: no app can sign in, which is the secure default.
  'LOOM_GIT_ALLOWED_HOSTS',         // OPT-IN extra exact git hosts (GitHub Enterprise Server) a workspace PAT may be sent to (lib/azure/git-host-policy.ts). Unset by default: the built-in list (github.com, api.github.com, *.ghe.com, dev.azure.com) is sufficient, and nothing is deployed until a customer needs GHES.
  'LOOM_FABRIC_UDF_ALLOWED_HOSTS',  // OPT-IN extra approved hosts for the opt-in Fabric UDF backend (LOOM_UDF_BACKEND=fabric). Unset by default; LOOM_FABRIC_UDF_HOST alone is sufficient (no-fabric-dependency.md keeps Fabric off the default path).
  'LOOM_MAPS_GEOCODE_URL',          // opt-in self-hosted OSS Nominatim (OpenStreetMap) geocoder for the MapLibre (GCC-High) backend; unset => the map's address-geocode sub-feature honest-gates (503) while lat/long + filled layers render. Not a deploy dependency.
  'LOOM_OPENLINEAGE_AUDIENCE',      // L2 opt-in override of the OpenLineage ingest's pinned token audience (defaults to the bicep-wired LOOM_MSAL_CLIENT_ID / api://<clientId>) — runtime-only, never a deploy dependency
  'LOOM_PYLSP_DEBUG',               // dev-only language-server debug flag
  'LOOM_PYLSP_PYTHON',              // dev-only python path override
  'LOOM_POWERPLATFORM_ASSUME_CRED', // opt-in Power Platform cred mode
  'LOOM_COPILOT_STUDIO_PORTAL_URL',  // opt-in cloud override for the Copilot Studio maker-portal deep link (default commercial copilotstudio.microsoft.com; set for Gov) — T93
  'LOOM_M365_ADMIN_CENTER_URL',      // opt-in cloud override for the M365 admin-center approval link (default commercial admin.microsoft.com; admin.microsoft.us for Gov) — T93
  'LOOM_IQ_MCP_ALLOWED_OIDS',       // OPT-IN list of object ids an external agent may act as on /api/iq/mcp. Unset by default: no external caller, which is the secure default.
  'LOOM_CI_ALLOWED_OIDS',           // OPT-IN list of object ids a CI token may act as on the deployment-pipeline routes. Unset by default: no CI caller, which is the secure default.
  'LOOM_INTERNAL_ALLOWED_OIDS',     // opt-in allowlist of automation oids for the token-gated internal surface (rel-T10/B3); unset default = any well-formed GUID
  'LOOM_MCP_EGRESS_ALLOW',          // opt-in SSRF egress allow-list for admin MCP test-connection (rel-T13)
  'LOOM_A2A_EGRESS_ALLOW',          // WS-5.2 gov-safe A2A OUTBOUND egress allow-list; runtime-only knob, unset = outbound A2A disabled (sovereign default). Inbound A2A needs no config. Also gates the WS-9 mesh A2A/MCP hops.
  'LOOM_MESH_PROFILE',              // opt-in WS-9 mesh egress profile override (commercial|gov|air-gap); unset = cloud default (gov cloud → gov, else commercial)
  'LOOM_EVAL_MONITOR_ACTION_GROUP_ID', // WS-1.5 opt-in Azure Monitor action group ARM resource ID for the eval-regression alert; unset = alert fires silently (Azure Monitor still captures it) with no email/webhook routing
  'LOOM_EVAL_SEARCH_PRINCIPAL_OID',  // SRCH1 opt-in eval principal oid for /api/internal/copilot/search-probe (the demo/admin oid whose accessible workspaces hold the golden search items); unset = federated-search evals honest-gate (no fabricated results)
  'LOOM_MULTIUSER_ACL',             // opt-out kill switch for the multi-user ACL fallback (default on in code; rel-T11)
  'LOOM_ONBOARDING_ENTRA_GROUP_ID', // #2758 opt-in: the Entra group an onboarded access requester is added to. Unset => falls back to LOOM_TENANT_ADMIN_GROUP_ID (already bicep-wired); the access-gov wizards still invite/create without it (workspace roles grant access). Never a deploy dependency.
  'LOOM_PUBLIC_URL',                // #2758 ambient opt-in override for the guest-invite redeem redirect. The request Origin header is the primary source; this is only a fallback for that one link. Never a deploy dependency.
  'LOOM_APP_URL',                   // #2758 ambient alias of LOOM_PUBLIC_URL (same redeem-redirect fallback) — never a deploy dependency.
  'LOOM_SEMANTIC_LINK',             // opt-out kill switch for injecting the Semantic Link notebook helper preamble (default on in code; FGC-17) — Azure-native, no Fabric
  'LOOM_SCHEDULER_EMAIL_WEBHOOK',   // opt-in email relay (ACS/Logic App/SMTP) for scheduler failure alerts (rel-T81); unset = alerts land in the Loom inbox + optional webhook only
  'LOOM_DATABRICKS_UC_STORAGE_ROOT', // opt-in managed-location base (abfss://…) for domain→UC-catalog sync when the metastore has no default storage_root; unset = send no storage_root (metastores with a default root work as-is)
  'LOOM_ITEM_VERSION_CAP',          // opt-in tuning knob for the per-item version-history retention cap (W6); unset default = 50 in code (lib/versions/item-version-store.ts)
  'LOOM_DAB_APP_NAME',              // opt-in override for the shared DAB preview Container App name (apply-to-runtime route #19); unset = derived from the LOOM_DAB_PREVIEW_URL host's first FQDN label
  // ---- `LOOM_ESTATE_ID` WAS ALLOWLISTED HERE. IT IS NOT ANY MORE (#3922). ----
  // The entry's own stated condition for removal was "the real fix is
  // deploy-side tag stamping, tracked separately; when that lands, this entry
  // comes out with it." That landed: platform/fiab/bicep/main.bicep folds
  // `loom-estate-id` into the tag bag every resource receives, and
  // modules/admin-plane/main.bicep emits LOOM_ESTATE_ID from the SAME
  // expression, right below the LOOM_SUBSCRIPTION_ID / LOOM_ADMIN_RG it would
  // otherwise be derived from.
  //
  // So this guard now ENFORCES that wiring instead of excusing its absence. The
  // reason the exemption was correct before is exactly why removing it matters
  // now: emitting the env half without the tag half narrows ownership to a key
  // nothing carries, and stamping the tag half without the env half leaves
  // lib/brain-actions/state-store.ts#estateScope() writing findings to the
  // 'unscoped' partition. Both halves or neither — and both is what ships.
  //
  // scripts/ci/check-estate-tag-coverage.mjs holds the other end of the same
  // invariant (every taggable resource carries the tag, and the env value uses
  // the identical `loom:<sub8>:<rg>` algorithm the console synthesizes).
  // ---- #3730 cross-cloud estate drift: per-estate endpoint OVERRIDES ----
  // Optional overrides of the estate registry (apps/fiab-console/lib/admin/
  // estate-fleet.ts and scripts/ci/_estate-registry.mjs, which share these four
  // names deliberately — one name per endpoint, not one per surface). The
  // defaults are the LIVE, measured, unauthenticated endpoints of each console,
  // so unset is the working production state: the readiness fleet table reads
  // both estates with none of these set. Runtime-only knobs, never a deploy
  // dependency, and bicep emitting them would only restate a constant the image
  // already carries.
  //
  // STATED PLAINLY BECAUSE IT IS A REAL LIMITATION, not a shrug: the Gov default
  // is an Azure Front Door FQDN with a generated label
  // (loom-console-<hash>.z01.azurefd.us). If Gov is ever redeployed behind a NEW
  // Front Door, that default goes stale and the estate reads UNREACHABLE — which
  // is loud and honest (never a false "current"), but it is a redeploy away from
  // needing LOOM_GOV_ESTATE_MARKER_URL set. These overrides are how that is
  // fixed without a code change, which is why they exist at all.
  //
  // LOOM_ESTATE_MARKER_URL predates this work — check-deploy-staleness.mjs has
  // read it since the Commercial estate probe was written.
  'LOOM_ESTATE_MARKER_URL',
  'LOOM_ESTATE_VERSION_URL',
  'LOOM_GOV_ESTATE_MARKER_URL',
  'LOOM_GOV_ESTATE_VERSION_URL',
  'LOOM_CANVAS_COMMENT_CAP',        // opt-in tuning knob for the per-(item,canvas) comment/sticky retention cap (W4); unset default = 300 in code (lib/collab/canvas-comment-model.ts)
  'LOOM_ADT_ENDPOINT',
  'LOOM_SPARK_POOL_REAP',            // opt-out kill switch for the stale-Livy-session reaper (#1796; default ON — pool self-cleans leaked sessions)
  'LOOM_SPARK_POOL_REAP_GRACE',      // opt-in tune: grace seconds before an untracked Livy session is reaped (default 600)              // opt-in Azure Digital Twins endpoint (FGC-12); default twin backend is ADX-native — deploy platform/fiab/bicep/modules/integration/adt-instance.bicep to enable
  // LOOM_ICEBERG_CATALOG_URL is NO LONGER allowlisted: the N1 Iceberg REST
  // Catalog is DEFAULT-ON. admin-plane/main.bicep deploys
  // data-plane/iceberg-catalog-aca.bicep and emits the var, so this guard now
  // ENFORCES that wiring instead of excusing its absence — which is exactly how
  // the live estate ended up carrying a hand-set 0.0.0.0 placeholder.
  // (LOOM_ICEBERG_CATALOG_TOKEN auto-allowed by /_TOKEN$/.)
  // LOOM_RISINGWAVE_URL and LOOM_DUCKDB_URL were allowlisted here as "opt-in …
  // deployed out-of-band via data-plane/*.bicep (admin-plane/main.bicep at the
  // 256-param ceiling), then set on the console app". BOTH reasons are stale —
  // admin-plane/main.bicep deploys each tier by DEFAULT and emits the var:
  //   LOOM_RISINGWAVE_URL  main.bicep:3796  (module :5808, `risingwaveActive`)
  //   LOOM_DUCKDB_URL      main.bicep:5005  (`duckdbTierActive`)
  // The note immediately below already CLAIMED LOOM_DUCKDB_URL had been removed
  // in #2640 round 2; it had not — the entry survived, so the claim in the file
  // and the contents of the file disagreed, and nothing enforced the default-ON
  // promise for either var. An allowlisted var is INVISIBLE to this guard: if a
  // future edit drops the bicep emission, the guard stays green. Both entries
  // are REMOVED so the guard enforces the emission it is here to enforce.
  // (LOOM_RISINGWAVE_DATABASE / _USER stay below — they are genuine code-default
  // runtime knobs, not deploy dependencies.)
  'LOOM_RISINGWAVE_DATABASE',        // N7a opt-in RisingWave database override (code default 'dev') — runtime-only knob, never a deploy dependency
  'LOOM_RISINGWAVE_USER',            // N7a opt-in RisingWave user override (code default 'root') — runtime-only knob, never a deploy dependency
  // LOOM_RISINGWAVE_PASSWORD was allowlisted here as "opt-in; single-node default
  // is in-VNet trust (no password)". That default WAS the vulnerability: RisingWave
  // ships `root` with no password, and every app in a Container Apps environment
  // draws its pod IP from the same infrastructure subnet, so "in-VNet trust" meant
  // loom-script-runner and loom-udf-runtime — two services that execute
  // user-supplied code — could open a root session. The credential is now
  // MANDATORY and admin-plane/main.bicep emits it as a Key-Vault-backed
  // secretRef, so the entry is REMOVED and the guard enforces the emission.
  'LOOM_MIGRATE_AUDIENCE',           // M1 opt-in AAD audience (app id URI) for the loom-migrate reader's bearer token; unset => the BFF reaches the internal-ingress reader on in-VNet trust (no anonymous public path exists).
  // (LOOM_DUCKDB_URL and LOOM_FLIGHTSQL_URL used to be allowlisted here as
  //  "deployed out-of-band". REMOVED in PR #2640 round 2: admin-plane/main.bicep now
  //  deploys the N2b/N3 DuckDB serving tier by default (duckdbTierActive) via
  //  data-plane/duckdb-aca.bicep and binds both vars on the Console, so the guard
  //  fails if that wiring is ever regressed away. Without the tier the DuckLake
  //  catalog gate below could never actually clear — the engine that runs its
  //  ATTACH did not exist in any deployment.)
  // (LOOM_DUCKLAKE_CATALOG_URL used to be allowlisted here as "operator-provided /
  //  not bicep-emitted". It is now DEFAULT-ON and emitted by admin-plane/main.bicep
  //  as a Key Vault secretRef backed by data-plane/ducklake-catalog-postgres.bicep.
  //  The allowlist entry was removed DELIBERATELY so this guard fails if that
  //  wiring is ever regressed away.)
  'LOOM_FLIGHTSQL_PUBLIC_URL',       // N3 opt-in EXTERNALLY-reachable Flight endpoint an operator publishes (behind Front Door / a private-link listener). Deliberately not bicep-emitted: the internal-ingress address must never be handed to a client, so this is set only when a real public listener exists. Unset => the Connect tab honestly reports "in-VNet only" instead of printing an unreachable host.
  'LOOM_FLIGHT_ROW_THRESHOLD',       // N3 opt-in tuning knob: rows past which Loom's own grids switch from JSON to the Arrow transport; unset default = 5000 in code (lib/arrow/transport-policy.ts)
  'LOOM_ICEBERG_CATALOG_PREFIX',     // N1 opt-in IRC path prefix override (code default /api/2.1/unity-catalog/iceberg) — runtime-only knob, never a deploy dependency
  'LOOM_ICEBERG_CATALOG_WAREHOUSE',  // N1 opt-in IRC warehouse override (code default 'loom') — runtime-only knob, never a deploy dependency
  'LOOM_ICEBERG_CATALOG_AUDIENCE',   // N1 opt-in Entra audience for the upstream catalog hop (defaults to api://<LOOM_MSAL_CLIENT_ID>) — runtime-only knob
  // LOOM_TRINO_URL is NO LONGER allowlisted: N7e is DEFAULT-ON. The push-button
  // deploy stands up the scale-to-zero single-node Trino Container App
  // (data-plane/loom-trino-aca.bicep) and admin-plane/main.bicep emits the var,
  // so this guard now enforces that wiring instead of excusing its absence.
  // (LOOM_TRINO_TOKEN auto-allowed by /_TOKEN$/; LOOM_TRINO_FETCH_TIMEOUT_MS by /_MS$/.)
  // LOOM_TRINO_AUDIENCE is NO LONGER allowlisted either. Its old note said
  // "unset => the BFF reaches the internal-ingress cluster on in-VNet trust",
  // which stopped being true the moment the engine started ENFORCING Entra bearer
  // authorization (#2678 §3) — in-VNet trust is precisely the posture that was
  // removed. admin-plane/main.bicep emits it alongside LOOM_TRINO_AUTH_MODE.
  'LOOM_TRINO_ICEBERG_CATALOG',      // N7e opt-in Trino catalog name that fronts the Loom Iceberg REST Catalog (code default 'iceberg') — runtime-only knob, never a deploy dependency
  'LOOM_SHARING_AUDIENCE',          // LU-9 the Entra AUDIENCE an external Delta Sharing RECIPIENT's token must carry: a DEDICATED app registration (App ID URI) for the sharing API. When set it REPLACES the fallback (api://<LOOM_MSAL_CLIENT_ID>) rather than adding to it, so the Console's own API stops being a data-export credential. One of this or LOOM_SHARING_SCOPE is REQUIRED once LOOM_SHARING_URL is set (env-check svc-loom-sharing anyOf) — /api/delta-sharing/* fails CLOSED with 503 otherwise. Runtime-only (an Entra app registration, not an ARM resource), never a deploy dependency.
  'LOOM_SHARING_SCOPE',             // LU-9 the alternative half of the same pin: a scope or app role (comma/space separated) that a recipient token must carry in scp/roles. Lets an estate keep the Console's own registration as the audience while still separating recipient tokens from ordinary Console API tokens — expose the scope on the Console app registration and consent it ONLY to recipient apps. Runtime-only. See lib/sharing/store.sharingAudiencePinned + docs/fiab/delta-sharing-gov.md.
  // LU-9 the sharing SERVER's own URL. Surfaced by the doc-blindness fix: it
  // appeared "emitted" only through comments + an @description in
  // compute/loom-sharing-app.bicep. That module is a STANDALONE out-of-band
  // entrypoint (admin-plane/main.bicep is at the ARM 256-param ceiling), so no
  // orchestrator invokes it and no template can emit its FQDN. Its two audience
  // pins above are already allowlisted for the same reason. Unset (the default)
  // => /api/delta-sharing/* honest-gates; nothing else changes.
  'LOOM_SHARING_URL',
  'LOOM_POWERBI_USER_PASSTHROUGH',  // opt-out kill switch for Power BI user-passthrough (OBO) auth (#1800 PBI slice; default ON in code — all Power BI tie-ins authenticate as the signed-in user, Synapse-style); set 'false' to revert every Power BI call to the console service principal
  'LOOM_POWERPLATFORM_USER_PASSTHROUGH', // opt-out kill switch for the SAME passthrough on the Power Platform / Copilot Studio clients (default ON in code). Those clients now try the signed-in user FIRST and RETRY as the service principal on 401/403 (lib/azure/powerplatform-client.ts ppFetch), because only a licensed USER can author Power Automate flows / act as a Dataverse application user, while only the registered management app can use the BAP admin scope. Set 'false' to revert both clients to the pure service-principal path.
  'LOOM_POWERAPPS_SCOPE',           // opt-in override for the Power Apps AAD audience (default https://service.powerapps.com/.default). Sovereign boundaries can use a different audience than the Commercial one, and it is NOT derivable from the REST host — runtime-only knob, resolved in lib/azure/cloud-endpoints.powerPlatformEndpoints().
  'LOOM_FLOW_SCOPE',                // opt-in override for the Power Automate (Flow) AAD audience (default https://service.flow.microsoft.com/.default) — same rationale as LOOM_POWERAPPS_SCOPE.
  'LOOM_RESULT_CACHE_REDIS_BREAKER_THRESHOLD', // opt-in tune: consecutive Redis-tier failures before the cache circuit breaker opens (default 3 in redis-cache-client.ts)
  'LOOM_SETUP_DISCOVERY_CACHE_DISABLED', // opt-out kill switch for the in-process cross-sub discovery SWR cache (Setup / Add-landing-zone wizards); default on in code (lib/azure/cross-sub-cache.ts) — a latency-only memo, no infra
  'LOOM_BATCH_SUB',                 // opt-in subscription override for the Azure Batch account (SVC-5); default = LOOM_SUBSCRIPTION_ID
  // The three remaining names the doc-blindness fix surfaced, each genuinely
  // un-emittable by the shipped orchestrators:
  //
  // LOOM_CAPACITY_BROKER_URL — a LEGACY ALIAS, not a deploy dependency. The
  //   name the deploy emits is LOOM_BROKER_URL (admin-plane/main.bicep:3816,
  //   empty default), which is also the name the readiness gate, EDITABLE_ENV,
  //   self-audit and docs/fiab/hyperscale.md all use. lib/azure/
  //   capacity-broker-client.ts historically read ONLY this alias, so following
  //   the documented remediation turned the gate green while leaving the client
  //   disabled; the client now reads LOOM_BROKER_URL as well (see its header),
  //   and this entry keeps estates that already set the alias working.
  'LOOM_CAPACITY_BROKER_URL',
  // LOOM_EVENTGRID_SAS_AUTH — an opt-IN to the LESS secure posture. Entra-only
  //   publish is the deployed default and is MANDATORY at GCC-High/IL5
  //   (landing-zone/eventgrid*.bicep disableLocalAuth). Emitting it would mean
  //   shipping a var whose only purpose is to weaken auth; unset is correct.
  'LOOM_EVENTGRID_SAS_AUTH',
  // LOOM_PERF_DCR_ENDPOINT / LOOM_PERF_DCR_ID — outputs of
  //   admin-plane/perf-benchmarks-dcr.bicep, which NO orchestrator invokes: its
  //   own header documents a standalone `az deployment group create` and the
  //   operator then sets these two values. Verified: the only repo references
  //   are inside that module. Unset => the perf-benchmark publisher no-ops.
  'LOOM_PERF_DCR_ENDPOINT',
  'LOOM_PERF_DCR_ID',
  'LOOM_CANVAS_AI_SUGGEST',         // opt-out kill switch for the W7 AOAI ghost-suggestion engine (default on in code)
  'LOOM_COPILOT_MEMORY',            // opt-out kill switch for the CTS-06 dump-to-memory action (default on in code)
  'LOOM_COPILOT_MEMORY_AGENT_ID',   // opt-in override for the memory agent identity (CTS-06); unset default in code
  'LOOM_COPILOT_MEMORY_FLUSH_N',    // opt-in tuning knob: how many turns a memory flush extracts (CTS-06)
  'LOOM_COPILOT_MEMORY_CAP',        // opt-in tuning knob: per-scope memory cap before oldest-eviction (CTS-08)
  'LOOM_COPILOT_MEMORY_VEC_INDEX',  // opt-in override for the AI Search vector-mirror index name (CTS-08; default 'copilot-memory-vec' in code)
  'LOOM_COPILOT_MEMORY_L0_LIMIT',   // opt-in tuning knob: L0 identity/preference recall count (CTS-08)
  'LOOM_COPILOT_MEMORY_L1_LIMIT',   // opt-in tuning knob: L1 high-confidence fact recall count (CTS-08)
  'LOOM_COPILOT_MEMORY_L2_TOPK',    // opt-in tuning knob: L2 vector-relevant recall top-K (CTS-08)
  'LOOM_COPILOT_MEMORY_CONSOLIDATE_SCAN', // opt-in tuning knob: per-scope scan depth for the CTS-13 nightly pass
  'LOOM_COPILOT_MEMORY_DEDUPE_SIM', // opt-in tuning knob: Jaccard similarity threshold for CTS-13 near-duplicate merge
  'LOOM_COPILOT_MEMORY_TOPIC_MIN',  // opt-in tuning knob: min tag recurrence to promote a CTS-13 topic page
  'LOOM_SPARK_POOL_CONCURRENT',     // opt-out kill switch for the FGC-10 concurrent shared-session mode (default on in code)
  'LOOM_SPARK_POOL_SHARED_MAX',     // opt-in tuning knob: max read-only leases sharing one warm session (PSR-3/FGC-10)
  'LOOM_SPARK_VCORE_BUDGET',        // opt-in tuning knob (A12): max estimated active Spark vCores before refusing a new session; default 400 in code (0 = unlimited)
  'LOOM_SPARK_TENANT_SESSION_MAX',  // opt-in tuning knob (A12): max concurrent active Spark sessions; default 50 in code (0 = unlimited)
  // (The PSR-5/6 result-cache trio — LOOM_RESULT_CACHE_REDIS, _PASSWORD and
  //  _TLS — used to be allowlisted here as "opt-in; the shared Redis is the
  //  hband-shared.bicep instance deployed out-of-band". REMOVED in #2642:
  //  admin-plane/main.bicep now DEPLOYS the sovereign OSS Valkey cache
  //  (shared/redis-oss-aca.bicep, redisOssActive) and binds all three on the
  //  Console — the endpoint, the Key-Vault-backed password secretRef, and the
  //  TLS-off flag that plaintext ACA TCP ingress requires. The entries were
  //  dropped DELIBERATELY so this guard fails if that wiring is ever regressed
  //  away. The old note was also never followable: compute/hband-shared.bicep
  //  has ZERO module invocations repo-wide, so the "deployed out-of-band"
  //  instance it pointed at could not be produced by any shipped deploy path.)
  // Same H-band shared-Redis family as LOOM_RESULT_CACHE_REDIS above, and the
  // one member of it that was never allowlisted — it read as "emitted" only via
  // an @description in compute/hband-shared.bicep:423 and a comment in
  // landing-zone/cosmos.bicep:336, both of which merely NAME it. Surfaced by the
  // doc-blindness fix in stripBicepDocs(). Opt-in exactly like its siblings:
  // unset = the Spark session pool keeps its lease ledger in Cosmos
  // (LOOM_SPARK_POOL_LEASE_CONTAINER, which IS emitted) and nothing gates.
  'LOOM_SPARK_POOL_REDIS',
  'LOOM_QUERY_CACHE_TTL_MS_DEDICATED', // opt-in tuning knob: dedicated-pool result TTL override (PSR-5)
  'LOOM_QUERY_CACHE_TTL_MS_SERVERLESS',// opt-in tuning knob: serverless result TTL override (PSR-5)
  // OBS-CACHE — per-backend result-TTL overrides for the observability routes'
  // stale-while-revalidate cache (chargeback/usage/audit/copilot-usage/monitor).
  // All opt-in tuning knobs: unset default = the route's own default TTL in code.
  'LOOM_QUERY_CACHE_TTL_MS_COSTMGMT',    // opt-in: chargeback / cost-attribution TTL override (default 20m)
  'LOOM_QUERY_CACHE_TTL_MS_USAGEROLLUP', // opt-in: usage-metrics TTL override (default 5m)
  'LOOM_QUERY_CACHE_TTL_MS_AUDITMERGE',  // opt-in: audit-log 3-backend-merge TTL override (default 5m)
  'LOOM_QUERY_CACHE_TTL_MS_COPILOTUSAGE',// opt-in: copilot-usage TTL override (default 10m)
  'LOOM_QUERY_CACHE_TTL_MS_MONITOR',     // opt-in: monitor inventory/health/activity/metrics TTL override (default 90s)
  // PSR-8 Copilot turn-latency SLO — opt-in tuning knobs; unset defaults match the
  // perf-budgets ceilings so the CI gate and the runtime SLO never disagree.
  'LOOM_COPILOT_SLO_FIRST_TOKEN_MS', // opt-in: streaming first-token p95 budget override (default 5000)
  'LOOM_COPILOT_SLO_FULL_TURN_MS',   // opt-in: full-turn p95 budget override (default 30000)
  'LOOM_COPILOT_SLO_OBJECTIVE',      // opt-in: SLO attainment objective 0..1 override (default 0.95)
  // Databricks pipeline linked-service binding — opt-in (Databricks is an
  // alternative Azure-native compute; Synapse is the default). Used by the
  // dev-pipeline seeder to auto-stub / bind the AzureDatabricks linked service a
  // bundle's Databricks-notebook activities require. Unset default = honest
  // remediation gate on those pipeline items (lib/install/provisioners/_seed-dev-pipeline.ts).
  'LOOM_DATABRICKS_WORKSPACE_URL',        // opt-in Databricks workspace URL (alias of LOOM_DATABRICKS_HOSTNAME with scheme)
  'LOOM_DATABRICKS_WORKSPACE_RESOURCE_ID', // opt-in Databricks workspace ARM resourceId — enables MSI auth on the auto-stubbed linked service
  'LOOM_DATABRICKS_LINKED_SERVICE',       // opt-in name of an already-registered AzureDatabricks linked service to reuse instead of auto-stubbing
  // SVC-1/SVC-8 — AI-enrichment cognitive endpoints. NOW EMITTED default-ON by
  // admin-plane/main.bicep (LOOM_DOCINTEL/VISION/LANGUAGE/TRANSLATOR_ENDPOINT +
  // LOOM_TRANSLATOR_REGION), derived from the multi-service AIServices (Foundry)
  // custom-domain endpoint the Console UAMI already has "Cognitive Services User"
  // on — so they are no longer allowlisted (a clean deploy wires them). Dedicated
  // single-kind accounts (deploy-planner/cognitive-account.bicep) remain an opt-in
  // override set via /admin/env-config.

  // ---- Derived from an emitted var at runtime (KV name<->url, cosmos endpoint<->id, etc.) ----
  'LOOM_KEY_VAULT_NAME',            // derived from LOOM_KEY_VAULT_URL
  'LOOM_KEY_VAULT_URL',             // derived from KV name / emitted per-module
  'LOOM_COSMOS_DB',                 // default 'loom'; derived when unset
  'LOOM_COSMOS_ACCOUNT_ENDPOINT',   // derived from cosmos account id
  'LOOM_COSMOS_ACCOUNT_ID',         // derived from account name + sub
  'LOOM_CAE_ID',                    // derived from CAE name + rg
  'LOOM_CAE_NAME',                  // derived / ambient container-app env name
  'LOOM_CAE_DEFAULT_DOMAIN',        // derived from CAE ingress
  'LOOM_CONSOLE_APP_NAME',          // ambient container-app name
  'LOOM_CONSOLE_PUBLIC_URL',        // derived from ingress FQDN / Front Door
  'LOOM_PUBLIC_BASE_URL',           // derived from ingress FQDN / Front Door
  'LOOM_DOMAIN_NAME',               // derived per-workspace domain
  'LOOM_UAMI_APP_ID',               // derived from the bound user-assigned MI
  'LOOM_UAMI_NAME',                 // derived from the bound user-assigned MI
  'LOOM_ONELAKE_BASE',              // derived from cloud endpoints
  'LOOM_ONELAKE_DFS_BASE',          // derived from cloud endpoints
  'LOOM_DLP_GRAPH_BASE',            // derived from cloud endpoints (Graph)
  'LOOM_DEVOPS_BASE',               // derived from cloud endpoints (Azure DevOps)
  'LOOM_DOCS_BASE_URL',             // derived from public docs site
  // LEGACY ALIAS, and the comment on this line used to be a LIE that hid a real bug.
  // It read "derived from cloud endpoints (BAP)" — but no code derived anything:
  // copilot-studio-client read THIS var directly while bicep emitted the DIFFERENT
  // var LOOM_BAP_BASE, so the entire Copilot Studio family was pinned to the
  // Commercial host in every sovereign boundary. Seven parity docs told operators
  // to set this name; this exemption is why nobody noticed nothing consumed it.
  // The claim is now TRUE: lib/azure/cloud-endpoints.powerPlatformEndpoints()
  // derives the BAP host from the detected cloud and accepts this name only as a
  // back-compat alias for LOOM_BAP_BASE, so an estate that set it is not regressed.
  // Keep the entry (nothing emits the alias); do NOT restore the old wording.
  'LOOM_POWER_PLATFORM_BAP_BASE',
  'LOOM_POWERBI_EMBED_HOST',        // derived from cloud endpoints (Power BI)
  'LOOM_AZURE_MAPS_SEARCH_HOST',    // derived from cloud endpoints (Azure Maps)
  'LOOM_AML_DATAPLANE_HOST',        // derived from AML workspace region
  'LOOM_FABRIC_UDF_HOST',           // opt-in Fabric UDF host
  'LOOM_ARG_URL',                   // derived ARM Resource Graph endpoint
  'LOOM_DIRECTLINE_TOKEN_URL',      // derived DirectLine endpoint
  'LOOM_COPILOT_DIRECTLINE_AGENT',  // opt-in: the <envId>/<agentId> that LOOM_COPILOT_DIRECTLINE_SECRET belongs to

  // ---- Optional / opt-in service targets (unset unless that service is provisioned) ----
  'LOOM_AAS_DB',                    // Azure Analysis Services db (opt-in semantic layer)
  'LOOM_AAS_LOCATION',              // AAS region (opt-in)
  'LOOM_AAS_SKU',                   // AAS sku (opt-in)
  'LOOM_AAS_XMLA_URL',              // AAS XMLA endpoint (opt-in)
  'LOOM_ADLS_CONTAINER',            // default 'loom'; derived when unset
  'LOOM_AML_SCHEDULE_ENVIRONMENT',  // AML curated env name (code default)
  'LOOM_AML_SERVERLESS_VMSIZE',     // AML serverless job VM size (code default Standard_DS3_v2)
  'LOOM_AML_SPARK_INSTANCE_TYPE',   // AML spark sizing (code default)
  'LOOM_AML_SPARK_RUNTIME',         // AML spark runtime version (code default)
  'LOOM_ADMIN_RESOURCE_GROUP',      // script-context alias for LOOM_ADMIN_RG; falls back to resourceGroup()/ARM
  'LOOM_AML_WORKSPACE_NAME',        // derived from Foundry hub
  'LOOM_APPS_KEY_VAULT_URI',        // opt-in KV uri for Loom Apps secretRef env resolution; falls back to LOOM_KEY_VAULT_URI (loom-apps-client)
  'LOOM_AOAI_CLIENT_V2',            // opt-in AOAI client switch
  // Model-strategy M4 — OPT-IN APIM AI-gateway routing. Emitted by admin-plane/main.bicep
  // (default OFF/direct), and read via an injected `env` param in aoai-apim-gateway.ts
  // (resolveAoaiCallTarget) rather than a literal process.env.* — so the reader-scan
  // does not see them; allowlisted explicitly to document intent. Default = direct-with-MI.
  'LOOM_AOAI_VIA_APIM',             // opt-in: route AOAI through the APIM gateway (default false → direct)
  'LOOM_AOAI_APIM_URL',             // opt-in: APIM gateway URL (emitted only when the AI-gateway is authored)
  'LOOM_AOAI_APIM_SUBSCRIPTION_KEY',// opt-in APIM subscription key for the AI-gateway (secret; MI bearer works without it)
  // Model-strategy M5 — cloud-aware best-available model resolution. Opt-OUT
  // kill switch (default ON): the runtime degrades a configured-but-undeployed
  // model down to a supported one (per model-availability-matrix.ts) against the
  // account's live deployment list. Cached + non-fatal; never blocks a chat.
  'LOOM_AOAI_AVAILABILITY_CHECK',   // opt-out: disable the M5 best-available-model fallback (default ON → configured-but-missing model degrades gracefully instead of 404ing)
  'LOOM_AZURE_SQL_DEFAULT_DB',      // sample-DB default (code default)
  'LOOM_AZURE_SQL_DEFAULT_SERVER',  // sample-DB default (code default)
  'LOOM_BI_RENDER_FUNCTION_NAME',   // derived report-render function name
  'LOOM_COPILOT_FUNCTION_URL',      // derived copilot function endpoint
  'LOOM_COSMOS_VCORE_DATABASE',     // opt-in cosmos vCore (pgvector alt)
  'LOOM_COST_SUBSCRIPTIONS',        // opt-in cost-scope subscription list
  // GHSA-v8r7-c2p5-mjf2 — opt-in NARROWING/widening of the Azure SQL /
  // PostgreSQL authorization boundary. Not an auto-bind violation: the DEFAULT
  // is derived from LOOM_SUBSCRIPTION_ID + LOOM_DLZ_SUBSCRIPTION_ID, both of
  // which the deploy already emits, so the feature works with zero operator
  // configuration. Deliberately NOT delivered as an always-empty env entry —
  // that would be the inert shape this file's own always-empty check rejects.
  'LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS',
  'LOOM_DATABRICKS_CATALOG',        // UC catalog default (code default)
  'LOOM_DATABRICKS_CLUSTER_ID',     // derived / opt-in default cluster
  // Surfaced by the comment-blindness fix in collectEmitted() (2026-08-04): it
  // was "emitted" only by admin-plane/spark-session-pool.bicep:27, a comment
  // DOCUMENTING that an operator sets it. Same family as
  // LOOM_DATABRICKS_CLUSTER_ID above and genuinely un-emittable: the value is a
  // Databricks all-purpose cluster id created by the user INSIDE their
  // workspace, which no ARM template can know. It gates nothing — when unset,
  // spark-session-pool.ts simply skips Databricks pre-warm (`if (gate.backend
  // === 'databricks' && !process.env.LOOM_DATABRICKS_DEFAULT_CLUSTER) return;`)
  // and the prove-warm route answers 200 with `configured:false`.
  'LOOM_DATABRICKS_DEFAULT_CLUSTER',
  'LOOM_DATABRICKS_DEFAULT_CATALOG',// UC catalog default (code default)
  'LOOM_DATABRICKS_DEFAULT_SCHEMA', // UC schema default (code default)
  'LOOM_DATABRICKS_SCHEMA',         // UC schema default (code default)
  'LOOM_DATABRICKS_SUBSCRIPTIONS',  // opt-in databricks discovery scope
  'LOOM_DBT_RUNNER_AUDIENCE',       // opt-in dbt runner audience
  'LOOM_TRANSFORM_RUNNER_AUDIENCE', // N4 — opt-in Entra audience for the loom-transform-runner ACA app when Easy Auth is layered on its internal ingress; unset = in-VNet trust (the deployed default). The runner URL itself IS bicep-emitted (LOOM_TRANSFORM_RUNNER_URL).
  'LOOM_DEFAULT_POWERBI_WORKSPACE', // opt-in Power BI workspace (Fabric-family, opt-in)
  'LOOM_PBI_CAPACITY_ID',           // opt-in Fabric/Premium capacity id (Weave→Power BI D2); unset default = the VM on-prem data gateway is used. When set, the Network pane recommends the managed VNet data gateway auto-upgrade (LOOM_PBI_GATEWAY_MODE=auto). Operator provides per D3.
  'LOOM_PBI_WORKSPACE_ID',          // opt-in bound Power BI workspace id (Weave→Power BI D3, real-PBI destination W5); unset default = the real Power BI Service destination honest-gates and the Azure-native/loom-native path is used. Operator provides.
  'LOOM_PBI_TEMPLATE_REPORT',       // opt-in blank template report (id or name) the real-PBI report/dashboard targets clone (Power BI REST has no create-report-bound-to-model API — W5); unset default = report/dashboard on the real-PBI path honest-gates. Operator uploads a blank .pbix + sets this.
  'LOOM_DELTA_SHARING_VOLUME',      // opt-in delta-sharing volume
  'LOOM_DEVCENTER_CATALOG',         // opt-in DevCenter catalog
  'LOOM_DEVCENTER_ENV_TYPE',        // opt-in DevCenter env type
  'LOOM_DEVCENTER_URI',             // opt-in DevCenter uri
  'LOOM_DIRECT_LAKE_COSMOS_CONTAINER', // opt-in Direct Lake mirror
  'LOOM_DIRECT_LAKE_COSMOS_DB',     // opt-in Direct Lake mirror
  // LOOM_DIRECTLAKE_URL was here. REMOVED (#3291): it is now EMITTED by
  // platform/fiab/bicep/modules/admin-plane/main.bicep from the loomDirectLake
  // module's own fqdn output (directLakeSvcActive, default-ON), so it no longer
  // qualifies as "an OPT-IN feature intentionally unset by default" — which is
  // the only thing this list is for. The old entry also carried the false
  // justification this guard helped keep alive for a year: "deploy
  // compute/loom-directlake-app.bicep out-of-band (admin-plane/main.bicep at the
  // 256-param ceiling)". Measured at the time of the fix: 238 params, 18 of
  // headroom, and wiring the module added ZERO new params. An allowlist entry
  // that repeats an unverified reason is how a dead capability stays invisible.
  'LOOM_DQ_SOURCE_CONNECTION_STRING', // handled by _CONNECTION_STRING pattern; kept for clarity
  'LOOM_DSPM_AI_AGENT_ITEM_TYPES',  // classifier config list (code default)
  'LOOM_DSPM_AI_WINDOW_DAYS',       // opt-in default usage-window override (code default 14)
  'LOOM_DSPM_AI_TTL_MS',            // opt-in posture-memo TTL tuning (code default 60s)
  'LOOM_EVENTHUB_CONSUMER_GROUP',   // opt-in consumer-group override for the EH health-exercise probe (code default 'loom')
  'LOOM_EVENTHUB_DEFAULT_HUB',      // opt-in default hub name for the EH health-exercise probe (code default 'loom-eventstream')
  'LOOM_EVENTSTREAM_EVENTS_TABLE',  // ADX table default (code default)
  'LOOM_ASA_REFERENCE_CONTAINER',   // opt-in blob container for the ASA reference-data geofence (falls back to 'landing' → first configured container)
  'LOOM_EVENTSTREAM_HUB',           // opt-in eventstream hub-name alias for the EH health-exercise probe (fallback for LOOM_EVENTHUB_DEFAULT_HUB)
  'LOOM_FABRIC_GRAPH_WORKSPACE',    // opt-in Fabric graph workspace
  'LOOM_FABRIC_SEMANTIC_MODEL_ID',  // opt-in Fabric semantic model
  'LOOM_FABRIC_WORKSPACE_ID',       // opt-in Fabric workspace (no-fabric-dependency.md: never a default gate)
  'LOOM_FOUNDRY_EVAL_DATASET',      // opt-in eval dataset
  // GENUINELY opt-in as of #3508, and it was not before. The entry read
  // "opt-in eval deployment" while evaluation.ts HARD-GATED install on it —
  // an unset var that blocks a first-class item type is not opt-in, it is a
  // missing wire, and this allowlist entry is what let that sit unnoticed
  // (no bicep module sets it: `git grep LOOM_FOUNDRY_EVAL_DEPLOYMENT --
  // platform/fiab/bicep` is empty). The provisioner now defaults the judge to
  // the platform standard tier (LOOM_AOAI_DEPLOYMENT, which bicep DOES wire),
  // so this var is what the comment always claimed: an override for a
  // different judge model.
  'LOOM_FOUNDRY_EVAL_DEPLOYMENT',   // opt-in override for the judge model (default: LOOM_AOAI_DEPLOYMENT)
  'LOOM_FOUNDRY_HUB_NAME',          // derived from Foundry hub
  // LOOM_FOUNDRY_PROJECT is NO LONGER allowlisted (#4185). Its reason said
  // "derived from Foundry project", which was not true of the deployed estate:
  // nothing derived it and nothing emitted it, so `evaluation.ts:98` and
  // `prompt-flow.ts:92` read an env var that was never set and both returned a
  // remediation gate telling the operator to set it by hand. The deploy had the
  // value all along and shipped it as LOOM_FOUNDRY_PROJECT_NAME, which no source
  // file reads. admin-plane/main.bicep now emits the bare name too, so this
  // entry is exactly what the docblock above says an allowlist must never be:
  // a silenced guard standing in for a missing emission.
  'LOOM_GHCR_OWNER',                // opt-in GHCR mirror owner
  'LOOM_GHCR_REGISTRY',             // opt-in GHCR mirror registry
  'LOOM_GITHUB_REPO_NAME',          // opt-in GitHub integration
  'LOOM_GITHUB_REPO_OWNER',         // opt-in GitHub integration
  'LOOM_FEEDBACK_REPO_NAME',        // opt-in feedback repo
  'LOOM_FEEDBACK_REPO_OWNER',       // opt-in feedback repo
  // Default branch the /api/admin/deploy-status estate-drift comparison runs
  // against. Same family as the two above and allowlisted for the same reason:
  // it names the UPSTREAM repo, not anything this deployment owns, and its
  // default ('main') is correct for every estate that tracks this repo. Only a
  // fork whose default branch is not `main` needs to set it. Deliberately NOT a
  // bicep param — main.bicep sits at 251/256 and this buys no capability.
  // If it is wrong, the compare call 404s and the banner reports UNKNOWN, which
  // is a visible warning rather than a false "up to date".
  'LOOM_UPSTREAM_BRANCH',           // opt-in upstream default-branch override
  'LOOM_IOTHUB_RG',                 // opt-in IoT Hub resource group
  'LOOM_IOTHUB_SUB',                // opt-in IoT Hub subscription
  'LOOM_KUSTO_FABRIC_MANAGED',      // opt-in Fabric-managed Kusto flag
  'LOOM_LOGIC_LOCATION',            // Logic App region (derived)
  // The THIRD member of the LOOM_LOGIC_* trio, and the one that was never
  // allowlisted — it passed only because deploy-planner/logic-app.bicep:55 says
  // "…into LOOM_LOGIC_RG (== this DLZ RG)" in a COMMENT. Its two siblings
  // (LOOM_LOGIC_SUB, LOOM_LOGIC_LOCATION) are both explicitly allowlisted right
  // here as derived/opt-in, so the guard was treating one third of one gate
  // differently purely by accident of prose. It is derived exactly like they
  // are: lib/install/provisioners/logic-app.ts:86 reads
  // `LOOM_LOGIC_RG || LOOM_DLZ_RG`, and LOOM_DLZ_RG IS bicep-emitted — so a
  // from-scratch deploy resolves a resource group with this var unset. It is an
  // OVERRIDE for installing workflows into a different RG, never a day-one gate.
  'LOOM_LOGIC_RG',
  'LOOM_MIRROR_SOURCE_CONNECTION_ID', // opt-in mirror source binding
  'LOOM_OPEN_MIRROR_POOL',          // opt-in open-mirror pool
  'LOOM_PGVECTOR_DATABASE',         // opt-in pgvector db
  // LOOM_PGVECTOR_HOST was here, reasoned as an "opt-in pgvector host". #3372
  // measured that it was emitted by NO template on ANY cloud (0 occurrences in
  // the compiled deploy-templates/main.json), so "opt-in" described a var the
  // operator had to set by hand — auto-bind-by-default.md §5's exact violation.
  // admin-plane/main.bicep now emits it from the Weave PG server it deploys on
  // every topology, so it is DELIVERED and must stay that way: it is deliberately
  // NOT allowlisted, which makes this guard fail if the emission is ever removed.
  'LOOM_POSTGRES_HOST',             // Lakebase server FQDN — genuinely opt-in/metered (landing-zone/postgres-flexible.bicep is a standalone entrypoint by design); pgvector no longer depends on it, see LOOM_PGVECTOR_HOST above
  'LOOM_PURVIEW_AUTOSCAN',          // opt-in Purview auto-register flag
  'LOOM_GOVERNANCE_ENROLL',         // W5a rollback switch: 'off' disables governance enrollment (default ON, so no deploy value is needed)
  'LOOM_GOVERNANCE_RETENTION_DAYS', // W5a opt-in override: days a retired governance source is kept before deregistration (code default 30)
  'LOOM_PURVIEW_DEFAULT_DOMAIN_NAME', // Purview domain default (code default)
  'LOOM_PURVIEW_ENDPOINT',          // optional operator override: explicit Purview data-plane base URL (default: ARM-derived endpoints → cloud-aware convention host; purview-endpoints.ts)
  'LOOM_PURVIEW_GOVERNANCE_DOMAIN_ID', // derived Purview governance domain
  'LOOM_PURVIEW_MANAGED_VNET',      // opt-in Purview managed VNet flag
  'LOOM_PURVIEW_MANAGED_VNET_IR',   // opt-in Purview managed VNet IR
  'LOOM_PURVIEW_SHIR_IR_NAME',      // Purview SHIR IR name (code default)
  'LOOM_REPORT_CERTIFIERS',         // report certifier list (code default)
  'LOOM_SERVERLESS_DB',             // Synapse serverless db default (code default)
  'LOOM_SWA_RG',                    // opt-in Static Web Apps resource group
  'LOOM_SYNAPSE_LAKEHOUSE_DB',      // Synapse lakehouse db default (code default)
  'LOOM_WAREHOUSE_DB',              // Synapse warehouse db default (code default)
  'LOOM_WAREHOUSE_SERVER',          // derived Synapse SQL endpoint
  'LOOM_WS_IDENTITY_RG',            // opt-in per-workspace identity resource group
  'LOOM_WS_IDENTITY_SUB',           // opt-in per-workspace identity subscription
  'LOOM_LOGIC_SUB',                 // opt-in Logic App subscription
  'LOOM_DLZ_SUB',                   // opt-in data-landing-zone subscription
  'LOOM_AML_SUB',                   // opt-in AML subscription override
  'LOOM_CAPACITY_LCU',              // capacity-unit tuning knob (code default)
  'LOOM_OBO_CLIENT_ID',             // opt-in on-behalf-of flow (default off; EH Phase-1 scaffold)
  'LOOM_OBO_DATA_PLANE',            // opt-in on-behalf-of data-plane target (default off)
  'LOOM_QUERY_CACHE_COSMOS_CONTAINER', // opt-in override of the query-cache Cosmos container id (default 'query-result-cache' when a Cosmos endpoint is set — PSR-5 default-ON)
  'LOOM_QUERY_CACHE_COSMOS_DISABLED', // opt-OUT of the distributed (Cosmos) result-cache tier (PSR-5 default-ON; set '1' to disable)
  'LOOM_QUERY_CACHE_DISABLED',      // query-cache toggle (code default)
  'LOOM_QUERY_CACHE_MAX',           // query-cache size cap (code default)
  // #3400 cross-replica SQL query cancel. The FEATURE is default-ON and needs no
  // env var: azure-sql-client.ts opens the cancel-intent store whenever
  // LOOM_COSMOS_ENDPOINT (already emitted, already delivered) is set. This name
  // is the opt-OUT kill switch only, read as `=== '1'` and unset by every
  // deployment — same class as LOOM_QUERY_CACHE_COSMOS_DISABLED above. Emitting
  // it from bicep would be the wrong fix: the deploy has no value to supply.
  'LOOM_SQL_CANCEL_INTENTS_DISABLED', // opt-OUT of cross-replica cancel intents (default-ON wherever Cosmos is configured; set '1' to disable)
  'LOOM_ADMIN_CENTER_MCP_ENDPOINT', // opt-in M365 Admin Center MCP
  'LOOM_DATAVERSE_MCP_ENDPOINT',    // opt-in Dataverse MCP
  'LOOM_ONEDRIVE_SHAREPOINT_MCP_ENDPOINT', // opt-in OneDrive/SharePoint MCP
  // AIF-18 — browser-automation tool runner. Opt-in, unset by default (the tool
  // honest-gates). Deploy platform/fiab/bicep/modules/copilot/browser-tool.bicep
  // (ACA Job) and set LOOM_BROWSER_TOOL_JOB to its resource id, or point
  // LOOM_BROWSER_TOOL_ENDPOINT at a synchronous HTTP Playwright runner.
  'LOOM_BROWSER_TOOL_JOB',          // opt-in Playwright ACA-job resource id (default off — honest gate)
  'LOOM_BROWSER_TOOL_ENDPOINT',     // opt-in synchronous Playwright HTTP runner (default off — honest gate)
  // BR-WEBHOOK — outbound webhook delivery. DIRECT HTTPS + HMAC is the zero-infra
  // DEFAULT (default-ON); Event Grid is the opt-in ALTERNATIVE transport. The
  // topic endpoint is unset unless the operator deploys the standalone
  // platform/fiab/bicep/modules/admin-plane/event-grid-webhooks.bicep module
  // (NOT wired into admin-plane/main.bicep — that file is at the 256-param
  // ceiling). LOOM_EVENTGRID_TOPIC_KEY is a secret (matched by the _KEY pattern).
  'LOOM_EVENTGRID_TOPIC_ENDPOINT',  // opt-in Event Grid custom-topic endpoint (default off — direct HTTPS delivery is used)
  'LOOM_ACCESS_REQUEST_WEBHOOK',    // opt-in best-effort Teams/Logic App incoming webhook pinged on a new sign-in access request (lib/access/signin-access-request.ts); unset = silent no-op, the /admin/access-requests queue is the source of truth
  'LOOM_ONBOARDING_ENTRA_GROUP_NAME', // opt-in display override for the onboarding group named in the approve-request instruction (app/api/admin/access-requests/[id]/route.ts); unset = falls back to LOOM_TENANT_ADMIN_GROUP_ID — cosmetic, never a gate
  'LOOM_SELF_BASE_URL',             // derived/ambient override for the server-side same-origin self-call base in demo-deploy (lib/apps/demo-deploy.ts); unset default = http://127.0.0.1:$PORT (the container hairpin), never a deployed literal
  'LOOM_UPDATE_IMAGE_REGISTRY',     // opt-in registry override for the in-place update-apply image resolution (app/api/admin/updates/apply/route.ts); unset default = swap the tag on the app's CURRENT image (its own private ACR), no public-ghcr dependency
  'LOOM_SKILL_LEARNER_MIN_SAMPLES', // CTS-11 opt-in tuning knob: min recurring prompts on a pane before the skill self-evolution learner proposes a SUGGESTED skill (default 5 in lib/azure/skill-learner.ts); admin-reviewed, never auto-published. (LOOM_SKILL_LEARNER_ENABLED matched by /_ENABLED$/, LOOM_SKILL_LEARNER_MAX_* by /_MAX_.../)
  'LOOM_AGENT_MEMORY_RETENTION_DAYS', // B-N14d opt-in tuning knob: default lifetime of an agent memory (default 180 in lib/copilot/agent-memory-core.ts; 0 = keep forever). Read via an injected `env` param, never a gate — unset just uses the code default. (LOOM_AGENT_MEMORY_MAX_RETENTION_DAYS matched by /_MAX_.../; LOOM_AGENT_MEMORY_CAP / _TOPK are read dynamically by the AIF-14 client.)
  'LOOM_AGENT_MEMORY_CAP',          // B-N14d/AIF-14 tuning knob: per-scope memory count cap (default 200); unset = code default, never a gate
  // #3334 sign-in circuit breaker — the counting WINDOW, in seconds. A pure
  // tuning knob with a code default (600, mirroring AUTHFLOW_MAX_AGE_SECS) in
  // lib/auth/auth-breaker.ts, and NOT a gate: the breaker is default-ON and
  // fully functional with all three of its vars unset. Emitting it from bicep
  // would put a value the deploy has no opinion about into the app env, where
  // a bicep re-render could then drift it. The siblings are already matched by
  // the patterns above — LOOM_AUTH_BREAKER_ENABLED by /_ENABLED$/ and
  // LOOM_AUTH_BREAKER_MAX_ATTEMPTS by /_MAX_[A-Z0-9_]+$/.
  'LOOM_AUTH_BREAKER_WINDOW_SECS',
  // Same family, same rationale — surfaced by the comment-blindness fix, which
  // found it "emitted" by landing-zone/cosmos.bicep:295, a comment explaining
  // what the cap DOES. lib/azure/agent-memory-client.ts:26 reads it as
  // `intEnv('LOOM_AGENT_THREAD_CAP', 50)`: a pure tuning knob with a code
  // default that gates nothing.
  'LOOM_AGENT_THREAD_CAP',
  // L2 OpenLineage per-pool principal registrations
  // (`<pool-app-client-id>=<workspace-id>[,…]`). Cannot be a bicep literal by
  // construction: each pair is minted at runtime by
  // scripts/csa-loom/openlineage-pool-setup.sh when an operator registers a
  // Spark pool, so the value does not exist at template-authoring time. It was
  // passing only on admin-plane/main.bicep:4425, a comment naming it alongside
  // the per-workspace token secret. Its sibling LOOM_OPENLINEAGE_AUDIENCE is
  // already allowlisted for the same runtime-only reason. Unset => the ingest
  // rejects an unregistered principal with the exact remediation text.
  'LOOM_OPENLINEAGE_POOL_PRINCIPALS',
  'LOOM_AGENT_MEMORY_TOPK',         // B-N14d/AIF-14 tuning knob: memories packed into one agent turn (default 8); unset = code default, never a gate

  // ── NEXT_PUBLIC_LOOM_* — the 7 names widening the population made VISIBLE ──
  //
  // Widening ENV_READ_RE / ENV_NAME_RE to `(NEXT_PUBLIC_)?LOOM_*` (#3940, see the
  // note above ENV_READ_RE) took the read population from 754 to 765 and flagged
  // exactly these 7. NONE of them is a new defect and none is being silenced to
  // make the widening look free: each read site was OPENED and the fallback read,
  // and every one resolves to a working value with the var unset. The reasons
  // below are what the code says, not what would be convenient — the other 4
  // NEXT_PUBLIC_LOOM_* reads the widening surfaced (ASA_JOB_NAME, BI_BACKEND,
  // COSMOS_GREMLIN_ENDPOINT, VERSION) are genuinely emitted and are deliberately
  // NOT listed here, so the guard now enforces THEIR wiring.
  //
  // The load-bearing consequence is forward-looking: before this change a NEW
  // `process.env.NEXT_PUBLIC_LOOM_*` read that the deploy never emits was
  // invisible to this guard permanently. It is now RED. That is proved by
  // mutation in scripts/ci/__tests__/env-sync-population.test.mjs, not asserted.
  'NEXT_PUBLIC_LOOM_CONSOLE_URL',   // third choice in app/api/items/plan/[id]/approval/route.ts consoleBaseUrl(): LOOM_CONSOLE_BASE_URL first, this second, and with BOTH unset the base is derived from the request's x-forwarded-proto/host — which is the shape that actually runs behind the Container Apps ingress. Never a deploy dependency.
  'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER', // browser-side twin of LOOM_AZURE_SQL_DEFAULT_SERVER (already allowlisted as a sample-DB code default). app/api/sqldb/_shared.ts:106 reads `NEXT_PUBLIC_… || LOOM_… || ''` and only as a STANDALONE fallback after the item's own binding failed to resolve a server; lib/editors/azure-sql-editors.tsx:894 seeds an empty text field with it. Unset => the editor opens on the server picker and sqlConfigGate() honest-gates.
  'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB',     // the database half of the pair immediately above, same two call sites, same `|| ''` fallback.
  'NEXT_PUBLIC_LOOM_DATABRICKS_HOSTNAME',      // COSMETIC ONLY. Both reads are display fallbacks in lib/editors/mirrored-databricks-editor.tsx — a `<Caption1>` whose final fallback is the literal '(uses LOOM_DATABRICKS_HOSTNAME)' and a text-field `placeholder`. The value the mirror actually connects with is the server-side LOOM_DATABRICKS_HOSTNAME, which IS emitted. Unset changes one caption, nothing else.
  'NEXT_PUBLIC_LOOM_DOCS_BASE',     // lib/learn/content.ts:66 exports LOOM_DOCS_BASE with the literal default 'https://fgarofalo56.github.io/csa-inabox' — the real published docs site, so unset is the WORKING state. Same family as LOOM_DOCS_BASE_URL, already allowlisted.
  'NEXT_PUBLIC_LOOM_ICON_BASE',     // opt-in CDN base for item-type glyphs. lib/components/ui/item-type-visual.ts:413 returns undefined when it is unset, and the caller then renders the BUNDLED icon — the deploy-planner's own test asserts exactly that ('iconUrl stays undefined (bundled fallback) when the base is unset'). An estate sets it only to serve icons from its own CDN.
  // MEASURED, AND IT IS A REAL GAP — allowlisted because the fix is a bicep
  // emission in a file this change does not own, NOT because it is fine.
  // lib/editors/phase3/scorecard-editor.tsx:248 reads it with `??`, not `||`, and
  // the comment on the line above says an EMPTY string is meaningful: it HIDES
  // the Power BI link on GCC-High / IL5 where app.powerbi.com is not reachable.
  // Unset therefore falls through to the hard-coded Commercial host on every
  // sovereign boundary — a cloud-parity.md gap, filed rather than papered over.
  // Remove this entry the day admin-plane/main.bicep emits it per boundary.
  'NEXT_PUBLIC_LOOM_POWERBI_PORTAL',
]);

// ── Filesystem helpers (no deps) ──
export function walk(dir, exts, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.next' || e.name === 'temp' || e.name === 'dist') continue;
      walk(full, exts, out);
    } else if (exts.some((x) => e.name.endsWith(x))) {
      out.push(full);
    }
  }
  return out;
}

// ── POPULATION: `NEXT_PUBLIC_LOOM_*` IS IN SCOPE FOR EVERY LAYER (#3940) ──────
//
// #3940 was closed on the LAYER-3 half of the fix: parseEnvEntries() was widened
// from `LOOM_*` to `(NEXT_PUBLIC_)?LOOM_*`. Layers 1 and 2 were not, and nothing
// said so — so the issue read as done while two thirds of the guard kept the
// exact blindness the issue is about. Re-measured at 5f1ee0d1 before this change:
//
//   process.env.LOOM_*             754   (the entire examined set of layer 1)
//   process.env.NEXT_PUBLIC_LOOM_*  11   (UNEXAMINED — invisible to collectReads)
//   name: 'NEXT_PUBLIC_LOOM_*' in admin-plane/main.bicep
//                                   13   (UNEXAMINED — invisible to
//                                        collectConsoleDelivered's ENV_NAME_RE,
//                                        which anchors the quote directly onto
//                                        `LOOM_`)
//
// `NEXT_PUBLIC_*` is the prefix that reaches the BROWSER. A read of one that the
// deploy never emits produces a client-side feature that silently no-ops, which
// is the hardest class to notice from the server side — so it is the LAST prefix
// that should have been outside the population.
//
// LOOM_TOKEN_RE keeps adding the BARE name for a `NEXT_PUBLIC_LOOM_X` token as
// well as the prefixed one. That is deliberate and is not a fail-open being
// preserved out of laziness: layer 1 only asks "does this name appear in bicep
// at all", it is superseded by layers 2 and 3 for anything that matters, and
// narrowing it here would surface unrelated churn in files this change does not
// own. This commit WIDENS what is examined; it narrows nothing.
const ENV_READ_RE = /process\.env\.((?:NEXT_PUBLIC_)?LOOM_[A-Z0-9_]+)/g;
const LOOM_TOKEN_RE = /(?:NEXT_PUBLIC_)?LOOM_[A-Z0-9_]+/g;
// Written as a code point so the literal never has to survive a shell heredoc
// or an editor that re-escapes it.
const BACKSLASH = String.fromCharCode(92);

/** Every LOOM_* / NEXT_PUBLIC_LOOM_* name read under apps/fiab-console/{app,lib}. */
export function collectReads() {
  const reads = new Set();
  const files = [
    ...walk(path.join(CONSOLE_ROOT, 'app'), ['.ts', '.tsx']),
    ...walk(path.join(CONSOLE_ROOT, 'lib'), ['.ts', '.tsx']),
  ];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    let m;
    ENV_READ_RE.lastIndex = 0;
    while ((m = ENV_READ_RE.exec(src)) !== null) reads.add(m[1]);
  }
  return reads;
}

/**
 * Strip bicep DOCUMENTATION — `//` and block comments, plus the argument of the
 * `@description(…)` / `@metadata(…)` decorators — before scanning for emitted
 * names.
 *
 * WHY (measured 2026-08-04, mutation-proved twice). `collectEmitted()` used to
 * tokenize the RAW file text, so a var merely MENTIONED in prose counted as
 * "emitted by platform bicep" — the one thing this guard exists to establish.
 *
 * Proof, round 1 (comments). With `LOOM_RISINGWAVE_URL` removed from the
 * ALLOWLIST below — i.e. the guard is now supposed to enforce its emission —
 * renaming the SOLE real emission
 *
 *   admin-plane/main.bicep:3796  { name: 'LOOM_RISINGWAVE_URL', value: … }
 *
 * left the guard GREEN, because line 744 of the same file says
 * `// Backs LOOM_RISINGWAVE_URL (the streaming-sql item …)`.
 *
 * Proof, round 2 (decorator docs). With comments stripped, the SAME mutation
 * was STILL green, because data-plane/loom-risingwave-aca.bicep:426 says
 * `@description('Internal FQDN — set on the Console app as LOOM_RISINGWAVE_URL …')`.
 * `@description` is bicep's doc-comment idiom; its argument is prose that no
 * deployment ever emits, so it must be treated exactly like a comment.
 *
 * In both rounds a from-scratch deploy would have shipped the var unset and the
 * guard would not have noticed. Removing an allowlist entry bought NOTHING
 * until both were fixed — the repo's recurring "guard that cannot fail" shape:
 * the check ran, printed a number, and measured prose.
 *
 * ORDINARY string literals are PRESERVED, and must be: the real emission is
 * itself a string (`name: 'LOOM_RISINGWAVE_URL'`), and a bicep author can
 * legitimately assemble an env name inside one. The scanner tracks single-quoted
 * and ''' multi-line strings so a `//` inside a URL literal (`https://…`) is
 * never mistaken for the start of a comment.
 */
export function stripBicepDocs(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  // `@description(` / `@sys.description(` / `@metadata(` / `@sys.metadata(`
  const DOC_DECORATOR = /@(?:sys\.)?(?:description|metadata)\s*\(/y;
  while (i < n) {
    const c = src[i];
    // Documentation decorator: skip its whole argument list, string-aware so a
    // ')' inside the prose does not end it early.
    if (c === '@') {
      DOC_DECORATOR.lastIndex = i;
      if (DOC_DECORATOR.test(src)) {
        let j = DOC_DECORATOR.lastIndex; // just past the '('
        let depth = 1;
        while (j < n && depth > 0) {
          if (src.startsWith("'''", j)) {
            const end = src.indexOf("'''", j + 3);
            j = end === -1 ? n : end + 3;
            continue;
          }
          if (src[j] === "'") {
            let k = j + 1;
            while (k < n && src[k] !== "'" && src[k] !== '\n') {
              if (src[k] === BACKSLASH) k++;
              k++;
            }
            j = Math.min(k + 1, n);
            continue;
          }
          if (src[j] === '(') depth++;
          else if (src[j] === ')') depth--;
          j++;
        }
        i = j;
        continue;
      }
    }
    // ''' multi-line string
    if (c === "'" && src.startsWith("'''", i)) {
      const end = src.indexOf("'''", i + 3);
      const stop = end === -1 ? n : end + 3;
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    // single-quoted string (bicep strings never span a newline)
    if (c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== "'" && src[j] !== '\n') {
        if (src[j] === BACKSLASH) j++;
        j++;
      }
      const stop = Math.min(j + 1, n);
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// ── Per-APP delivery (#3012) ────────────────────────────────────────────────
//
// WHY `collectEmitted()` IS NOT ENOUGH. It flattens every LOOM_* token from every
// file under platform/fiab/bicep into ONE set, so a name counts as "emitted"
// when ANY bicep file anywhere references it — including a file that wires a
// COMPLETELY DIFFERENT container app. It cannot tell emission from mention, and
// it cannot tell WHICH app receives the value. Verified concretely on 2026-08-05:
// deleting every `LOOM_ICEBERG_CATALOG_URL` occurrence from admin-plane/main.bicep
// (count -> 0) left this guard exiting 0, because sibling bicep files mention the
// name.
//
// That is the same class as the other guard-blindness incidents in this program:
// a route guard matching a DELETED symbol in prose (#2985); a guard skipping any
// file without a literal `getSession(` (#2995); a deploy guard scoped by FILENAME
// that excluded 11 gov-provision-* workflows. In each case the guard measured a
// proxy instead of the subject.
//
// The subject here is: DOES THE CONSOLE CONTAINER APP ACTUALLY RECEIVE THIS VALUE?
// A var the console reads but the deploy sets on loom-trino / loom-sharing /
// loom-duckdb is UNSET in the console's process — the exact silent config drift
// the guard's own header says it exists to catch.

const ADMIN_PLANE = path.join(BICEP_ROOT, 'modules', 'admin-plane');
/** The apps[] orchestrator that declares the console container app. */
const CONSOLE_APP_FILE = path.join(ADMIN_PLANE, 'main.bicep');
/** The module that materialises apps[] and adds env applied to EVERY app. */
const APP_DEPLOYMENTS_FILE = path.join(ADMIN_PLANE, 'app-deployments.bicep');

// `(?:NEXT_PUBLIC_)?` per #3940 — see the population note above ENV_READ_RE.
const ENV_NAME_RE = /name:\s*'((?:NEXT_PUBLIC_)?LOOM_[A-Z0-9_]+)'/g;

/** The balanced `open`..close slice of `text` beginning at index `start`. */
function balancedSlice(text, start, openChar, closeChar) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === openChar) depth++;
    else if (c === closeChar) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

/**
 * The set of LOOM_* names the loom-console container app actually RECEIVES:
 * the `env` of its own `apps[]` entry, plus the env `app-deployments.bicep`
 * applies to every app it deploys.
 *
 * `secretRef` entries count — they still carry `name: 'LOOM_X'`, and a value
 * injected from Key Vault is delivered just as much as a literal.
 */
export function collectConsoleDelivered() {
  const delivered = new Set();

  const main = fs.readFileSync(CONSOLE_APP_FILE, 'utf8');
  const marker = main.indexOf("name: 'loom-console'");
  if (marker < 0) {
    throw new Error(
      "check-env-sync: no `name: 'loom-console'` app entry in admin-plane/main.bicep — " +
        'the console app declaration moved. Fix collectConsoleDelivered(); do not ' +
        'let this guard silently measure nothing.',
    );
  }
  const appObj = balancedSlice(main, main.lastIndexOf('{', marker), '{', '}');
  const envIdx = appObj.indexOf('env:');
  if (envIdx < 0) throw new Error('check-env-sync: loom-console app entry has no env: block.');
  const afterEnv = appObj.slice(envIdx);
  // `env:` is either `concat( … )` or a bare `[ … ]`.
  const paren = afterEnv.indexOf('(');
  const brack = afterEnv.indexOf('[');
  const envBlock =
    paren >= 0 && (brack < 0 || paren < brack)
      ? balancedSlice(afterEnv, paren, '(', ')')
      : balancedSlice(afterEnv, brack, '[', ']');
  let m;
  ENV_NAME_RE.lastIndex = 0;
  while ((m = ENV_NAME_RE.exec(envBlock)) !== null) delivered.add(m[1]);

  const shared = fs.readFileSync(APP_DEPLOYMENTS_FILE, 'utf8');
  ENV_NAME_RE.lastIndex = 0;
  while ((m = ENV_NAME_RE.exec(shared)) !== null) delivered.add(m[1]);

  return delivered;
}

/**
 * KNOWN GAPS — read by the console, but the deploy sets them on a DIFFERENT app.
 * This is a RATCHET, not an allowlist: it is the pre-existing debt this stricter
 * check surfaced on the day it was written. It must only ever SHRINK. Adding a
 * name here is not a fix — the fix is an entry in the loom-console `env` array.
 *
 * Each is genuinely mis-delivered today:
 *   LOOM_LAKE_ACCOUNT      -> set on duckdb-aca + iceberg-catalog-aca, not the console
 *   LOOM_SHARING_ENDPOINT  -> set on loom-sharing-app itself
 *   LOOM_SHARING_BEARER    -> set on loom-sharing-app; its own comment says it should
 *                             also be a secretRef ON THE CONSOLE, which was never done
 *   LOOM_DLZ_SUBSCRIPTION_ID -> named only in an @description + a shell comment in
 *                             landing-zone/hub-console-dlz-env.bicep
 *   LOOM_CONSOLE_PRINCIPAL_ID -> not set by any .bicep at all
 */
export const KNOWN_UNDELIVERED = new Set([
  'LOOM_CONSOLE_PRINCIPAL_ID',
  'LOOM_DLZ_SUBSCRIPTION_ID',
  'LOOM_LAKE_ACCOUNT',
  'LOOM_SHARING_BEARER',
  'LOOM_SHARING_ENDPOINT',
]);

/**
 * Vars that are READ by the console and pass the flat `emitted` check, but are
 * NOT delivered to the console app and are NOT allowlisted / fenced.
 */
export function computeUndelivered() {
  const reads = collectReads();
  const delivered = collectConsoleDelivered();
  const out = [];
  for (const name of [...reads].sort()) {
    if (delivered.has(name)) continue;
    if (isAllowlisted(name)) continue;
    if (KNOWN_UNDELIVERED.has(name)) continue;
    out.push(name);
  }
  return { delivered, undelivered: out };
}

/** Every LOOM_* name referenced in the platform bicep OUTSIDE of documentation. */
export function collectEmitted() {
  const emitted = new Set();
  const files = walk(BICEP_ROOT, ['.bicep', '.bicepparam']);
  for (const f of files) {
    const src = stripBicepDocs(fs.readFileSync(f, 'utf8'));
    let m;
    LOOM_TOKEN_RE.lastIndex = 0;
    while ((m = LOOM_TOKEN_RE.exec(src)) !== null) emitted.add(m[0]);
  }
  return emitted;
}

function isAllowlisted(name) {
  if (ALLOWLIST.has(name)) return true;
  return ALLOWLIST_PATTERNS.some((re) => re.test(name));
}

export function computeMissing() {
  const reads = collectReads();
  const emitted = collectEmitted();
  const missing = [];
  for (const name of [...reads].sort()) {
    if (emitted.has(name)) continue;
    if (isAllowlisted(name)) continue;
    missing.push(name);
  }
  return { reads, emitted, missing };
}

// ══════════════════════════════════════════════════════════════════════════════
// LAYER 3 (#3370/#3371/#3372) — DELIVERED, BUT THE VALUE IS ALWAYS EMPTY.
//
// Layers 1 and 2 above ask "is the NAME in bicep?" and "does the CONSOLE APP get
// an entry for it?". Both pass on this:
//
//     { name: 'LOOM_ONELAKE_URL', value: '' }
//
// The name is in bicep. The console receives the entry. The value is, and can
// only ever be, the empty string — and the bicep comment beside it said, in so
// many words, that the OPERATOR sets the real value afterwards via
// /admin/env-config. That is the literal text auto-bind-by-default.md §5
// forbids: "'Set LOOM_X' as the terminal user-facing state is a violation — the
// value must be produced by the deploy."
//
// So a var could be consumed by the console, emitted by bicep, delivered to the
// right app, pass every guard in this file, and still be guaranteed unset on
// every deploy in both clouds. That is the gap this layer closes.
//
// TWO SHAPES ARE INERT, and both were live in the tree when this was written:
//
//   (a) HARD-CODED EMPTY LITERAL — `value: ''`, or a ternary whose branches are
//       both ''. Found on LOOM_ONELAKE_URL / LOOM_BROKER_URL / LOOM_BROKER_REDIS.
//
//   (b) A PARAM NOBODY PASSES — `value: someParam` where admin-plane declares
//       `param someParam string = ''` and no caller anywhere in the bicep tree
//       ever passes `someParam:`. Found on LOOM_COPYJOB_CONTROL_SQL_SERVER,
//       whose module was additionally gated `if (… && !empty(thatParam))`, so
//       the module could never run either. This shape is strictly nastier than
//       (a) because the declaration LOOKS configurable — you have to check the
//       call sites to learn it is dead.
//
// WHY NOT JUST BAN EMPTY DEFAULTS: a conditional emission
// (`x ? 'https://…' : ''`) is CORRECT and common — it is how a documented
// opt-out honest-gates. The rule is not "never empty", it is "not empty on
// EVERY path". A var with at least one branch that can produce a real value is
// not reported.
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Every `{ name: 'LOOM_X', … }` entry in the loom-console `env` block, paired
 * with the raw source text of its `value:` expression (null for `secretRef`
 * entries, which are delivered from Key Vault and carry no inline value).
 *
 * @returns {Map<string, string|null>}
 */
export function collectConsoleEnvExpressions() {
  const main = fs.readFileSync(CONSOLE_APP_FILE, 'utf8');
  const marker = main.indexOf("name: 'loom-console'");
  if (marker < 0) {
    throw new Error(
      "check-env-sync: no `name: 'loom-console'` app entry in admin-plane/main.bicep — " +
        'the console app declaration moved. Fix collectConsoleEnvExpressions(); do not ' +
        'let this guard silently measure nothing.',
    );
  }
  const appObj = balancedSlice(main, main.lastIndexOf('{', marker), '{', '}');
  const envIdx = appObj.indexOf('env:');
  if (envIdx < 0) throw new Error('check-env-sync: loom-console app entry has no env: block.');
  const afterEnv = appObj.slice(envIdx);
  const paren = afterEnv.indexOf('(');
  const brack = afterEnv.indexOf('[');
  const envBlock =
    paren >= 0 && (brack < 0 || paren < brack)
      ? balancedSlice(afterEnv, paren, '(', ')')
      : balancedSlice(afterEnv, brack, '[', ']');

  return parseEnvEntries(envBlock);
}

/**
 * Env names the console is emitted that this guard deliberately does NOT
 * police, enumerated BY NAME rather than excluded by a prefix (#3940).
 *
 * A prefix exclusion is invisible: it silently shrinks the population and the
 * verdict stays green because the examined set got smaller, not because the
 * tree got cleaner. That is exactly the defect #3940 reports. So the three
 * non-LOOM entries the deploy emits are listed here, each with the reason it is
 * out of scope, and `parseEnvEntries` FAILS CLOSED on a fourth — a new prefix
 * cannot become a second blind spot without turning this guard red first.
 *
 *   AZURE_CLOUD / AZURE_TENANT_ID  Azure SDK convention variables, not Loom
 *                                  capability bindings. Neither is a
 *                                  `param … = ''` this layer could classify.
 *   SESSION_SECRET                 delivered by `secretRef` from Key Vault, so
 *                                  it has no inline `value:` to be inert.
 */
export const NON_LOOM_CONSOLE_ENV_NAMES = Object.freeze([
  'AZURE_CLOUD', 'AZURE_TENANT_ID', 'SESSION_SECRET',
]);

/**
 * Pure parser, exported so the embedded control can drive it with synthetic
 * input. Splitting it from the file read is what lets the control prove the
 * CLASSIFIER works rather than merely proving the repo is currently clean —
 * a guard whose population happens to be empty must still be able to fail
 * (`guard_with_zero_population_needs_embedded_control`).
 *
 * ── POPULATION, NOT RULE (#3940) ──────────────────────────────────────────
 * This regex used to be `/name:\s*'(LOOM_[A-Z0-9_]+)'/g`, so every
 * `NEXT_PUBLIC_LOOM_*` entry was INVISIBLE to the layer whose whole job is to
 * catch emitted-but-inert variables. Measured on the loom-console env block at
 * 0cad3ac7: 454 distinct names — 438 `LOOM_*` (the entire examined set), 13
 * `NEXT_PUBLIC_LOOM_*` (unexamined), 3 neither. The guard was green because its
 * population was smaller than the set it is supposed to police, which is this
 * repo's most-rediscovered failure shape.
 *
 * `NEXT_PUBLIC_*` is also the prefix that reaches the BROWSER, so an
 * emitted-but-empty one produces a client feature that silently no-ops — the
 * hardest class to notice from the server side.
 *
 * After: 451 (438 + 13). The three that remain out are enumerated in
 * NON_LOOM_CONSOLE_ENV_NAMES, and anything else throws.
 *
 * @param {string} envBlock bicep source of an `env` array
 * @returns {Map<string, string|null>} name → raw `value:` expression, or null
 */
export function parseEnvEntries(envBlock) {
  const out = new Map();
  const unpoliced = new Set();
  // Match EVERY env name, then classify — so a name this layer does not police
  // is a name it has SEEN and dismissed, never one it never looked at.
  const nameRe = /name:\s*'([A-Za-z_][A-Za-z0-9_]*)'/g;
  let m;
  while ((m = nameRe.exec(envBlock)) !== null) {
    const name = m[1];
    if (!/^(?:NEXT_PUBLIC_)?LOOM_[A-Z0-9_]+$/.test(name)) {
      unpoliced.add(name);
      continue;
    }
    const open = envBlock.lastIndexOf('{', m.index);
    if (open < 0) continue;
    const entry = balancedSlice(envBlock, open, '{', '}');
    if (!entry) continue;
    const vIdx = entry.indexOf('value:');
    if (vIdx < 0) {
      out.set(name, null); // secretRef (or any non-inline delivery)
      continue;
    }
    // Everything between `value:` and the entry's closing brace.
    out.set(name, entry.slice(vIdx + 'value:'.length, entry.length - 1).trim());
  }
  // FAIL CLOSED ON A NEW PREFIX. The alternative — dropping it quietly — is the
  // #3940 defect reintroduced under a different spelling.
  const known = new Set(NON_LOOM_CONSOLE_ENV_NAMES);
  const surprises = [...unpoliced].filter((n) => !known.has(n)).sort();
  if (surprises.length > 0) {
    throw new Error(
      `check-env-sync: the console env block carries ${surprises.length} name(s) this layer neither ` +
        `policies nor has triaged: ${surprises.join(', ')}. Either they are LOOM capability bindings ` +
        '(rename them to LOOM_* / NEXT_PUBLIC_LOOM_* so they are policed) or they are not ' +
        '(add them to NON_LOOM_CONSOLE_ENV_NAMES with the reason). Silently narrowing the ' +
        'population is the defect #3940 exists for.',
    );
  }
  return out;
}

/** `param foo string = ''` style declarations whose default is the empty string. */
export function collectEmptyDefaultParams(src) {
  const out = new Set();
  const re = /^param\s+([A-Za-z_][A-Za-z0-9_]*)\s+string\s*=\s*''\s*$/gm;
  let m;
  while ((m = re.exec(src)) !== null) out.add(m[1]);
  return out;
}

/**
 * Param names that SOME bicep file passes as a module argument (`foo: …`).
 * Scanned across the whole tree, excluding the declaring file itself.
 *
 * NO LONGER THE ALIVENESS ORACLE (PR #3923 review). It was, and the claim in
 * this docstring — "a param is only alive if a CALLER supplies it" — was not
 * what it measured. It matches `^\s{2,}name\s*:\s*\S` in EVERY .bicep file, so
 * it returns 1,274 names against the 137 arguments the one real caller supplies
 * to admin-plane/main.bicep, and it never looks at the value. computeInert()
 * now uses collectAdminPlaneArgs(). This is retained as a coarse tree-wide
 * measurement and for callers outside this file; do not reintroduce it as an
 * aliveness test without reading the note above computeInert().
 */
export function collectPassedParamNames(excludeFile) {
  const passed = new Set();
  for (const f of walk(BICEP_ROOT, ['.bicep'])) {
    if (path.resolve(f) === path.resolve(excludeFile)) continue;
    const src = stripBicepDocs(fs.readFileSync(f, 'utf8'));
    const re = /^\s{2,}([A-Za-z_][A-Za-z0-9_]*)\s*:\s*\S/gm;
    let m;
    while ((m = re.exec(src)) !== null) passed.add(m[1]);
  }
  return passed;
}

/** True when `expr` is the empty-string literal, or a ternary of empty strings. */
export function isAlwaysEmptyLiteral(expr) {
  const e = String(expr).trim();
  if (e === "''") return true;
  // `cond ? '' : ''` — both branches empty.
  return /^[^?]*\?\s*''\s*:\s*''$/.test(e);
}

/** True when `expr` is a bare identifier (a param/var reference, nothing else). */
export function isBareIdentifier(expr) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(expr).trim());
}

// ══════════════════════════════════════════════════════════════════════════════
// THE CALLER'S ACTUAL ARGUMENT LIST — value, not merely name (PR #3923 review)
//
// `collectPassedParamNames()` above answers "is this param alive?" by looking
// for `<name>:` ANYWHERE under platform/fiab/bicep except the declaring file.
// Measured on this tree it returns a bag of 1,274 names, while the number of
// arguments the ONE real caller actually supplies to admin-plane/main.bicep is
// 137. Two consequences, both load-bearing:
//
//   1. It cannot tell a caller's argument from an unrelated key that happens to
//      share a spelling in one of ~350 other .bicep files.
//   2. It never inspects the VALUE. `loomCloudTier: boundary`,
//      `loomCloudTier: 'IL5'` and `loomCloudTier: ''` are indistinguishable to
//      it — so the #3433 fix could be reverted to its exact pre-fix behaviour
//      (`''`) with this guard, check-deploy-template-sync and the full 14-test
//      node:test suite ALL green. That was demonstrated in review, not
//      hypothesised.
//
// The functions below read the argument list itself: the params block of a
// named `module` invocation, parsed depth-aware so a nested object's keys do
// not masquerade as top-level arguments, and the compiled ARM artifact's own
// nested-deployment parameters. They FAIL CLOSED — a rename that makes the
// module invocation unfindable throws rather than silently measuring an empty
// set, which is the failure mode this repository keeps re-finding.
// ══════════════════════════════════════════════════════════════════════════════

/**
 * The ONE orchestrator that invokes `modules/admin-plane/main.bicep`. Verified:
 * `grep -rn "admin-plane/main.bicep" platform/fiab/bicep --include=*.bicep`
 * returns a single `module` statement (main.bicep:1162); every other hit is
 * prose inside a comment or an @description.
 */
const ROOT_ORCHESTRATOR = path.join(BICEP_ROOT, 'main.bicep');

/**
 * The COMPILED artifact that actually deploys: it is COPY'd into the console
 * image and submitted INLINE to ARM. check-deploy-template-sync.mjs proves it
 * matches its bicep; nothing proved it carried the right VALUES.
 */
const COMPILED_TEMPLATE = path.join(CONSOLE_ROOT, 'deploy-templates', 'main.json');

/**
 * The balanced `{ … }` params block of `module <symbol> …` in `src`.
 *
 * Throws when the module cannot be located unambiguously. A guard that returns
 * '' here would report every argument as missing — or, worse, report nothing as
 * mismatched — on a harmless rename.
 *
 * @param {string} src raw bicep source (comments are stripped internally)
 * @param {string} moduleSymbol e.g. 'adminPlane'
 * @returns {string} the params block INCLUDING its braces
 */
export function sliceModuleParamsBlock(src, moduleSymbol) {
  const clean = stripBicepDocs(src);
  const decl = new RegExp(String.raw`^module\s+${moduleSymbol}\s`, 'gm');
  const hits = [...clean.matchAll(decl)];
  if (hits.length !== 1) {
    throw new Error(
      `check-env-sync: expected exactly ONE \`module ${moduleSymbol}\` declaration, found ` +
        `${hits.length}. The orchestrator was renamed or duplicated; fix ` +
        'sliceModuleParamsBlock() rather than letting the binding assertions measure nothing.',
    );
  }
  const open = clean.indexOf('{', hits[0].index);
  const body = open < 0 ? '' : balancedSlice(clean, open, '{', '}');
  if (!body) {
    throw new Error(`check-env-sync: \`module ${moduleSymbol}\` has no balanced body.`);
  }
  const pIdx = body.indexOf('params:');
  if (pIdx < 0) {
    throw new Error(`check-env-sync: \`module ${moduleSymbol}\` has no \`params:\` block.`);
  }
  const pOpen = body.indexOf('{', pIdx);
  const params = pOpen < 0 ? '' : balancedSlice(body, pOpen, '{', '}');
  if (!params) {
    throw new Error(`check-env-sync: \`module ${moduleSymbol}\` params block is not balanced.`);
  }
  return params;
}

/**
 * TOP-LEVEL `key: expression` pairs of a bicep object literal, depth-aware and
 * string-aware. Keys inside a nested object/array/parenthesised expression are
 * deliberately NOT returned: a `byoExisting: { loomCloudTier: … }` nested key
 * must not be able to satisfy an assertion about a top-level argument.
 *
 * Exported so the embedded control can drive it with synthetic input whose
 * answers are known — the classifier must be provably able to FAIL.
 *
 * @param {string} block a `{ … }` object literal, braces included
 * @returns {Map<string, string>} key -> raw value expression, trimmed
 */
export function parseModuleParamExprs(block) {
  const inner = String(block).trim().slice(1, -1);
  const out = new Map();
  let i = 0;
  let depth = 0;
  while (i < inner.length) {
    const c = inner[i];
    if (c === "'") {
      let j = i + 1;
      while (j < inner.length && inner[j] !== "'" && inner[j] !== '\n') {
        if (inner[j] === BACKSLASH) j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') {
      depth++;
      i++;
      continue;
    }
    if (c === '}' || c === ']' || c === ')') {
      depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(inner.slice(i));
      // Only accept an identifier that BEGINS a line (ignoring indentation).
      const lineStart = inner.lastIndexOf('\n', i - 1) + 1;
      if (m && inner.slice(lineStart, i).trim() === '') {
        let j = i + m[0].length;
        let d2 = 0;
        while (j < inner.length) {
          const ch = inner[j];
          if (ch === "'") {
            let k = j + 1;
            while (k < inner.length && inner[k] !== "'" && inner[k] !== '\n') {
              if (inner[k] === BACKSLASH) k++;
              k++;
            }
            j = k + 1;
            continue;
          }
          if (ch === '{' || ch === '[' || ch === '(') d2++;
          else if (ch === '}' || ch === ']' || ch === ')') d2--;
          else if (ch === '\n' && d2 <= 0) break;
          j++;
        }
        out.set(m[1], inner.slice(i + m[0].length, j).trim());
        i = j;
        continue;
      }
    }
    i++;
  }
  return out;
}

/** The 137 arguments main.bicep actually supplies to the admin-plane module. */
export function collectAdminPlaneArgs() {
  return parseModuleParamExprs(
    sliceModuleParamsBlock(fs.readFileSync(ROOT_ORCHESTRATOR, 'utf8'), 'adminPlane'),
  );
}

/**
 * Every `Microsoft.Resources/deployments` in a compiled ARM template that
 * supplies `paramName`, with the value expression it supplies.
 *
 * Structural (JSON.parse + walk), not textual: `[parameters('boundary')]`
 * occurs 33 times in the shipped main.json, so a substring test proves nothing
 * about THIS parameter.
 *
 * @param {string} templateText raw main.json
 * @param {string} paramName e.g. 'loomCloudTier'
 * @returns {{name: unknown, value: unknown}[]}
 */
export function compiledNestedParamRefs(templateText, paramName) {
  const root = JSON.parse(templateText);
  const hits = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const v of node) visit(v);
      return;
    }
    const params = node.type === 'Microsoft.Resources/deployments' && node.properties
      ? node.properties.parameters
      : null;
    if (params && Object.prototype.hasOwnProperty.call(params, paramName)) {
      hits.push({ name: node.name, value: params[paramName] });
    }
    for (const v of Object.values(node)) visit(v);
  };
  visit(root);
  return hits;
}

/**
 * PRE-EXISTING INERT VARS — a shrinking RATCHET, not an allowlist.
 *
 * Each entry is a var the deploy delivers to the console with a value that can
 * only ever be ''. Adding a name here is NOT a fix and must be a reviewable act
 * in a diff; the fix is to make the deploy produce the value.
 */
export const KNOWN_INERT = new Map([
  [
    'LOOM_COSMOS_GREMLIN_DATABASE',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the graph Cosmos database), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_COSMOS_GREMLIN_ENDPOINT',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the graph Cosmos Gremlin account), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_COSMOS_GREMLIN_GRAPH',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the graph name), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_COSMOS_VECTOR_CONTAINER',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the vector-store container), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_COSMOS_VECTOR_DATABASE',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the vector-store database), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_COSMOS_VECTOR_ENDPOINT',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the vector-store Cosmos account), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_MIRROR_STAGING_ACCOUNT',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the Snowflake mirror staging account), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'NEXT_PUBLIC_LOOM_COSMOS_GREMLIN_ENDPOINT',
    "#5905 - was derived only from the single in-subscription DLZ resource group (the graph Cosmos Gremlin account, public mirror), which moved out of main.bicep into single-sub.bicep. tenant and dlz-attach never produced it, so main.bicep passes '' on every path. Binding it after a single-sub deploy is the adopt plan's job, not this template's.",
  ],
  [
    'LOOM_ONELAKE_URL',
    "#3370 — hard-coded ''. compute/loom-onelake-app.bicep exists and apps/loom-onelake has a Dockerfile, but NO orchestrator invokes the module and NO CI lane builds the image (it is absent from the APPS list in build-fiab-images-acr-tasks.yml, full-app-deploy-commercial.yml and gov-provision-dataplane-images.yml). Fixing it means the full #3291 treatment — UAMI + AcrPull + module invocation + image lanes in both clouds — not a one-line wiring change. loom-onelake-client.ts honest-503s and the per-item library path still works, so this is capability loss, not breakage.",
  ],
  [
    'LOOM_BROKER_URL',
    '#3370 — same shape as LOOM_ONELAKE_URL for compute/loom-capacity-broker-app.bicep + apps/loom-capacity-broker. capacity-broker-client.ts reads LOOM_CAPACITY_BROKER_URL || LOOM_BROKER_URL and falls back to unthrottled job submission.',
  ],
  [
    "LOOM_BROKER_REDIS",
    '#3370 — the Redis ledger for the capacity broker, which lives on the compute/hband-shared.bicep substrate no orchestrator deploys. spark-lease-store.ts reads it as one of THREE alternatives (LOOM_SPARK_POOL_REDIS || LOOM_BROKER_REDIS || LOOM_DIRECTLAKE_REDIS) with a documented in-process single-replica fallback, so it is a genuine alternative rather than a required value — but it is still not produced by any deploy.',
  ],
  [
    'LOOM_COPYJOB_CONTROL_SQL_SERVER',
    "#3372 — shape (b): admin-plane declares `param loomCopyJobControlSqlServer string = ''` and gates `module copyJobControl` on `copyJobControlEnabled && !empty(...)`, but NO orchestrator passes either, so the module never runs and the var is always ''. The issue proposed passing 'the Azure SQL logical server the estate already deploys for plan-backing' — MEASURED FALSE: `grep -rn \"Microsoft.Sql/servers@\" platform/fiab/bicep` returns exactly one hit and it is `existing`. No module in this repo creates a SQL logical server, so closing this needs a deliberate decision to deploy one (metered, needs an Entra admin), not a wiring change.",
  ],
]);

/**
 * MEASUREMENT BASELINE — always-empty vars this layer found on the day it was
 * written (2026-08-14) that have NOT been individually triaged.
 *
 * This is deliberately a SEPARATE set from {@link KNOWN_INERT}. Every name in
 * KNOWN_INERT carries a reason someone established. These carry only the
 * measurement, and saying so is the point: deploy-integrity.md R7 forbids
 * asserting a cause that was not established, and writing a confident rationale
 * for each of the 31 baseline names without having verified them would have been
 * exactly that. (31 is the 2026-08-14 baseline, not the current size — see the
 * SHRINK LOG below; the set is 30 as of 2026-08-22.)
 *
 * WHAT IS ACTUALLY KNOWN ABOUT ALL OF THEM: each is bound to an admin-plane
 * `param … string = ''` that NO caller anywhere under platform/fiab/bicep ever
 * passes (or is a hard-coded ''), so the console receives the entry with an
 * empty value on every boundary and every topology.
 *
 * WHAT IS NOT KNOWN: whether each SHOULD be produced by the deploy. Several are
 * plainly BYO/external values the platform cannot invent — a customer's Azure
 * DevOps organisation (LOOM_SQL_GIT_ADO_ORG), their GitHub host, their MLflow
 * tracking URI — and auto-bind-by-default.md §5 is about infra prerequisites the
 * PLATFORM could deploy, not about external coordinates. Others look genuinely
 * derivable and are probably defects, and are filed separately rather than
 * fixed blind.
 *
 * SHRINK LOG — 2026-08-22, LOOM_CLOUD_TIER (#3433, PR #3923). It was the
 * clearest derivable one: domains-client.ts:536 uses it to block the Fabric
 * Admin API on IL5 (not FedRAMP IL5 approved), and the always-empty value meant
 * that compliance gate had never engaged on any deploy. main.bicep now passes
 * `loomCloudTier: boundary` to the admin-plane module, so the entry is DELETED
 * here rather than reworded. Deleting it is NECESSARY, because while the name
 * sat in this set computeInert()'s `if (UNTRIAGED_INERT.has(name)) continue;`
 * skipped it — a SKIP, not an assertion — so REMOVING the new wiring and
 * leaving the entry in place still exited 0. Measured, four arms (needles
 * asserted to match exactly once; note main.bicep is LF and this file is CRLF,
 * so the needles differ):
 *   wiring PRESENT + entry PRESENT  -> RC=0  passes
 *   wiring REMOVED + entry PRESENT  -> RC=0  GUARD BLIND (the narrow revert)
 *   wiring REMOVED + entry REMOVED  -> RC=1  classifier is fine
 *   wiring PRESENT + entry REMOVED  -> RC=0  deleting the entry costs nothing
 * A fix that leaves its own allowlist entry behind ships with its guard
 * suppressed; that is why the rule below is not a formality.
 *
 * CORRECTED 2026-08-23 (PR #3923 review, deploy-integrity.md R7). The wording
 * above previously read "Deleting it is what restores this layer's teeth."
 * That overclaimed, and the review proved it by measurement: deletion restores
 * exactly ONE tooth — total removal of the `loomCloudTier: boundary` line.
 * Three NARROWER reverts still exited 0 against the deletion alone:
 *   `loomCloudTier: 'IL5'`   -> RC=0   (right on IL5, mislabels four boundaries)
 *   `loomCloudTier: ''`      -> RC=0   (the ORIGINAL #3433 defect, restored)
 *   `loomCloudTier: ''` + a regenerated main.json -> RC=0 on env-sync AND on
 *       check-deploy-template-sync, because that guard byte-compares the
 *       compiled artifact against a fresh compile and is a CONSISTENCY check,
 *       structurally unable to see a semantic regression.
 * The reason deletion cannot catch those: computeInert()'s aliveness oracle
 * asks only whether the NAME `loomCloudTier` appears as `name:` somewhere under
 * platform/fiab/bicep — it never inspects the VALUE. See TRIAGED_INERT_BINDINGS
 * below, which is the assertion that closes all three, and the precise-oracle
 * change in computeInert() that closes the `''` shape for every env var.
 *
 * This set may only SHRINK. Triaging one means deleting it here and either
 * fixing the emission or moving it to KNOWN_INERT with a real reason.
 *
 * ONE DELIBERATE EXCEPTION TO "MAY ONLY SHRINK", RECORDED RATHER THAN QUIET —
 * 2026-08-29, #3940. Widening parseEnvEntries()'s population from `LOOM_*` to
 * `(NEXT_PUBLIC_)?LOOM_*` took the examined set from 438 names to 451 and
 * immediately flagged NEXT_PUBLIC_LOOM_HDINSIGHT_LINKED_SERVICE. That is not a
 * NEW inert var: it is the second delivery form of LOOM_HDINSIGHT_LINKED_SERVICE,
 * already in this set since the 2026-08-14 baseline, bound to the identical
 * param on the adjacent line of admin-plane/main.bicep. The set therefore goes
 * 30 -> 31 without any regression in the tree — the population grew, so the
 * baseline it was measured against had to. Every other one of the 13
 * newly-visible NEXT_PUBLIC_LOOM_* names is genuinely wired and was NOT flagged.
 */
export const UNTRIAGED_INERT = new Set([
  'LOOM_ADO_HOST',
  'LOOM_ASA_TEST_WRITE_URI',
  'LOOM_BAP_BASE',
  'LOOM_COPILOT_STUDIO_ENVIRONMENT_ID',
  'LOOM_DATABRICKS_LINEAGE_WAREHOUSE_ID',
  'LOOM_DATABRICKS_SQL_WAREHOUSE_ID',
  'LOOM_DBX_DQ_MONITOR_API',
  'LOOM_DEVCENTER_PROJECT',
  'LOOM_DLZ_TEMPLATE_QUERY_STRING',
  'LOOM_DLZ_TEMPLATE_URI',
  'LOOM_EXTRA_SUBSCRIPTIONS',
  'LOOM_FLOW_BASE',
  'LOOM_GITHUB_HOST',
  'LOOM_HDINSIGHT_LINKED_SERVICE',
  // NOT A NEW DEFECT AND NOT A RELAXATION (#3940). admin-plane/main.bicep:4471-4472
  // emits the SAME `param loomHdinsightLinkedService string = ''` under two
  // names; only the LOOM_ one was ever in this set because parseEnvEntries()
  // could not SEE a NEXT_PUBLIC_ name. Now that the population includes them,
  // the twin surfaces — one param, one defect, two delivery forms. Both entries
  // are deleted together the day `module adminPlane` passes the param; deleting
  // only one would leave the other flagged and the guard red, which is the
  // coupling that keeps this honest.
  'NEXT_PUBLIC_LOOM_HDINSIGHT_LINKED_SERVICE',
  'LOOM_IOT_HUB_RESOURCE_ID',
  'LOOM_MCP_CATALOG_REGISTRY',
  'LOOM_MLFLOW_TRACKING_URI',
  'LOOM_OPS_ADMIN_ENTRA_GROUP',
  'LOOM_PAGINATED_RENDER_URL',
  'LOOM_PARAM_APPCONFIG',
  'LOOM_POSTURE_FUNCTION_URL',
  'LOOM_POWERAPPS_BASE',
  'LOOM_POWERAPPS_PLAYER_BASE',
  'LOOM_PURVIEW_UNIFIED_ACCOUNT',
  'LOOM_REPORT_RENDERER',
  'LOOM_SQL_GIT_ADO_ORG',
  'LOOM_SQL_GIT_ADO_PROJECT',
  'LOOM_SQL_GIT_ADO_REPO',
  'LOOM_SQL_GIT_GITHUB_REPO',
  'LOOM_SQL_GIT_PROVIDER',
]);

/**
 * TRIAGED BINDINGS — the other half of the shrink ratchet above.
 *
 * WHY THIS EXISTS. Deleting a name from {@link UNTRIAGED_INERT} is how a fix is
 * recorded, but deletion asserts only that the classifier no longer flags the
 * name, and the classifier only ever asked whether the param is PASSED. So the
 * ratchet's own shrink log could stay honest while the fix behind it was
 * reverted to something narrower than "deleted": measured in review on
 * PR #3923, `loomCloudTier: 'IL5'`, `loomCloudTier: ''`, and `loomCloudTier: ''`
 * plus a regenerated main.json ALL exited 0 on env-sync, and the last of those
 * also exited 0 on check-deploy-template-sync — i.e. the exact pre-fix defect
 * shipped with a fully green board.
 *
 * Every entry here pins the VALUE EXPRESSION the fix installed, in both places
 * it has to survive: the caller's argument list in platform/fiab/bicep/main.bicep
 * and the compiled ARM artifact that actually deploys. Four independent teeth
 * per entry — see computeTriagedBindings():
 *
 *   T1  the name is in NEITHER ratchet (it has genuinely been triaged out)
 *   T2  admin-plane still emits `{ name: '<ENV>', value: <param> }`
 *   T3  main.bicep's `module adminPlane` params pass `<param>: <rootExpr>` —
 *       the value expression EXACTLY, so '' / a literal / a decoy elsewhere in
 *       the tree all fail
 *   T4  the compiled main.json's admin-plane nested deployment supplies
 *       `<param>` with EXACTLY <compiledValue>
 *
 * ADDING AN ENTRY IS PART OF TRIAGING A NAME, not optional bookkeeping: a
 * derivable var whose entry is deleted from UNTRIAGED_INERT with no binding
 * pinned here is a fix with no regression protection at all.
 *
 * THE LIMIT OF THIS MECHANISM, stated rather than papered over. Every one of
 * T1..T4 is defeated by deleting the ENTRY at the same time as reverting the
 * wiring: with no entry there is nothing to assert, and `loomCloudTier: 'IL5'`
 * would then pass layer 3 too (a non-empty literal is not always-empty).
 * {@link TRIAGED_BINDINGS_FLOOR} is the answer available without git history —
 * a ratchet that may only GROW, so removing an entry additionally requires
 * lowering the floor.
 *
 * MEASURED, three arms, 2026-08-23 (needles asserted MATCHES=1 on each file;
 * this file is CRLF and main.bicep is LF, so the needles differ):
 *   delete the entry                                        -> RC=1  caught
 *   delete the entry + revert to `loomCloudTier: 'IL5'`     -> RC=1  caught
 *   delete the entry + revert + lower the floor to 0        -> RC=0  SURVIVES
 *
 * The third arm is a real, disclosed bypass. It costs three coordinated edits,
 * one of which is lowering a constant this comment calls grow-only, so it is
 * visible in review — but the guard does not stop it. Closing it needs git
 * history, and the only lane that could read it (guardrails, fetch-depth: 0)
 * is not the lane the node:test suite runs in (depth 1), so a history check
 * here would be green in one place and throwing in another. A disclosed limit
 * is better than an undisclosed flake.
 *
 * @type {Map<string, {issue: string, param: string, rootExpr: string, compiledValue: string, why: string}>}
 */
export const TRIAGED_INERT_BINDINGS = new Map([
  [
    'LOOM_CLOUD_TIER',
    {
      issue: '#3433 (PR #3923)',
      param: 'loomCloudTier',
      rootExpr: 'effectiveBoundary',
      compiledValue: "[variables('effectiveBoundary')]",
      // #3956 — THE INVARIANT THE `why` BELOW RESTS ON, not just the expression.
      // The rationale is "`boundary` is @allowed([…]) so ARM itself constrains the
      // value". Measured: removing that decorator from main.bicep compiles
      // cleanly (`az bicep build` RC=0, 0 BCP errors) and left this guard at
      // RC=0 — the registry pinned the expression while the property that makes
      // the expression SAFE was unguarded. `boundary` reaching admin-plane
      // unconstrained would let a typo'd or empty boundary reach the IL5
      // Fabric-Admin-API compliance gate in domains-client.ts.
      dependsOnAllowed: { param: 'boundary', values: ['Commercial', 'GCC', 'GCC-High', 'IL5', 'DoD'] },
      why:
        'The cloud AUTHORIZATION tier five console paths compare against, one of which ' +
        '(lib/azure/domains-client.ts) uses it to skip the Fabric Admin API on IL5 because ' +
        'that API is not FedRAMP IL5 approved. It must be the `boundary` PARAMETER ' +
        "REFERENCE, not a literal: `boundary` is @allowed(['Commercial','GCC','GCC-High'," +
        "'IL5']) so ARM itself constrains the value, and il5.bicepparam sets 'IL5'. A " +
        "hard-coded 'IL5' would satisfy IL5 and mislabel the other four boundaries; '' is " +
        'the original defect. This is a compliance control, so both are regressions.',
    },
  ],
  [
    'LOOM_IQ_MCP_ENABLED',
    {
      // #3319 flipped the TOP-LEVEL default; #3323 then found the entry was
      // STILL absent because it lived in the wrong ternary branch. Both PRs
      // touched this var; #3320 (MIP) never did -- verified via `git show` on
      // all three merge commits before this citation was corrected.
      issue: '#3319 + #3323 (pinned by #3344)',
      param: 'loomIqMcpEnabled',
      // Bicep cannot put a `bool` in an env `value:`, so the emission is the
      // param through `string()`. Pinning `string(loomIqMcpEnabled)` exactly is
      // what makes `value: 'true'` — the shape that would hard-code the flag on
      // for every boundary — a failure rather than a silent re-point.
      emitted: 'string(loomIqMcpEnabled)',
      rootExpr: 'loomIqMcpEnabled',
      compiledValue: "[parameters('loomIqMcpEnabled')]",
      why:
        'Gates the EXTERNAL Bearer-token path onto the unified Fabric IQ MCP tool surface ' +
        '(/api/iq/mcp) for Microsoft Agent 365, Azure AI Foundry and Copilot Studio. It must ' +
        'follow the PARAM: a literal would either expose the external token path on boundaries ' +
        'that did not ask for it, or seal it on the ones that did, and admin-plane/main.bicep ' +
        'records that this env var was once passed TRUE and reached the console as ABSENT ' +
        'across all 435 console env vars — the failure mode this entry exists to catch.',
    },
  ],
  [
    'LOOM_MIP_ENABLED',
    {
      // #3320 is the PR that touched loomMipEnabled (MIP default-ON); #3319
      // only ever touched loomIqMcpEnabled/loomWorkspaceM365LinkEnabled/
      // loomSharepointShortcutsEnabled -- verified via `git show` on both
      // merge commits before this citation was corrected.
      issue: '#3320 (pinned by #3344)',
      param: 'loomMipEnabled',
      // A LITERAL, and deliberately so: the param decides whether the entry is
      // emitted at all rather than what it says. That makes T2 a constant
      // compared against itself, so `conditionalOn` carries the real assertion
      // (T2b) — see checkConditionalEmission().
      emitted: "'true'",
      conditionalOn: 'loomMipEnabled',
      rootExpr: 'loomMipEnabled',
      compiledValue: "[parameters('loomMipEnabled')]",
      why:
        'Delivers the MIP sensitivity-label GUIDs the /admin/batch-labeling surface reads. The ' +
        'console treats the env var as present-or-absent, so the param gates the EMISSION and ' +
        'the value is the literal `true`. Losing the conditional would advertise MIP labelling ' +
        'on every boundary including the ones with no label set provisioned; losing the param ' +
        'pass-through would silently fall back to the module default on all of them.',
    },
  ],
]);

/**
 * GROW-ONLY floor for {@link TRIAGED_INERT_BINDINGS}. Raise it whenever an
 * entry is added. Lowering it is how an entry is legitimately retired, and it
 * must be a deliberate, reviewed line in the same diff — never a silent side
 * effect of deleting the entry.
 *
 * 1 -> 3 on 2026-09-07 (#3344): LOOM_IQ_MCP_ENABLED (#3319 + #3323) and
 * LOOM_MIP_ENABLED (#3320) were triaged out of the always-empty ratchet with
 * nothing pinning the bindings that triaged them.
 */
export const TRIAGED_BINDINGS_FLOOR = 3;

/**
 * PARAMS-FILE ENV BRIDGES — every boundary reads every spelling (#3446).
 *
 * WHY THIS IS SEPARATE FROM THE LOOM_* CHECKS ABOVE. It is the same defect
 * class — an env var name that NOTHING reads — measured on the operator's side
 * of the wire rather than the console's. Loom's own producers advertise three
 * different names for the Azure Maps BYO account, and until PR #3923 the
 * .bicepparam files read exactly one of them, so an operator who set either of
 * the other two got silence.
 *
 * WHY IT IS NOT IN check-adoption-catalog-sync.mjs. That script's A10 check
 * compares the catalog's legacyEnv names against commercial-full.bicepparam
 * ONLY. Review demonstrated the consequence: reverting the bridge in
 * il5.bicepparam ALONE left check-adoption-catalog-sync at RC=0, check-env-sync
 * at RC=0 and `az bicep build-params` at 0 errors. A sovereign boundary could
 * lose the bridge with a fully green board — a cloud-parity.md exposure, since
 * the boundary that loses it is exactly the one whose operators cannot fall
 * back to a Commercial-only path.
 *
 * The population is DERIVED (every *.bicepparam under params/ that declares
 * `param adopt =`), never a hard-coded list, so a new boundary file is covered
 * the day it lands rather than the day someone remembers to add it here.
 *
 * WHAT THIS REGISTRY DOES **NOT** COVER, stated so its silence is not read as a
 * clean bill of health. Maps is one member of a family. Re-measured on this
 * tree on 2026-08-23 (extractor carried a positive control — the params files
 * DO read EXISTING_AZURE_MAPS_ACCOUNT — so the zeros below are real zeros and
 * not a fail-open regex):
 *
 *   params files READ 48 distinct EXISTING_* names via readEnvironmentVariable
 *   lib/setup/scan-services.ts        36 advertised,  0 unread  (this PR closed it)
 *   lib/deploy/adoption-catalog.ts    40 advertised,  0 unread
 *   app/api/setup/discover-services/route.ts
 *                                     48 advertised, 12 unread
 *   scripts/csa-loom/scan-and-deploy.sh
 *                                     43 advertised,  9 unread
 *
 * The 12/9 are EXISTING_{STORAGE,POSTGRES,KEYVAULT[,FIREWALL]} × {name,_RG,_SUB}.
 * Two different situations inside that list, and the distinction matters:
 *   * keyvault / firewall are `allowExisting: false` in the catalog, so those
 *     names are DEAD, not mis-wired — a lint issue, not a brownfield defect.
 *   * storage and postgres are the real siblings of Maps.
 *     discover-services/route.ts:108-109 promises the operator "reuse an
 *     existing HNS account if you have one" and "Reuse an existing flexible
 *     server to skip provisioning" and emits EXISTING_STORAGE / EXISTING_POSTGRES,
 *     which NO params file reads. adoption-catalog.ts explicitly contradicts it
 *     for postgres (`cls: 'create-only'`, "no Console binding env exists… so it
 *     is locked rather than silently ignored"), and the discover route offers
 *     the choice anyway — where it IS silently ignored. That is a
 *     deploy-integrity.md R5 / auto-bind-by-default defect.
 *
 * They are NOT added to PARAMS_ENV_BRIDGES because doing so would turn this
 * guard red for a defect that lives in files this change does not own
 * (app/api/setup/**, scripts/csa-loom/**) — a gate whose only effect is to
 * block unrelated work is not a fix. The route is: either the params files gain
 * a storage/postgres bridge, or the promise text is corrected to match
 * adoption-catalog.ts. Whichever lands, add the entry HERE in the same diff.
 *
 * @type {{id: string, issue: string, adoptKey: string, consoleParam?: string,
 *         roles: Record<'name'|'rg'|'sub', string[]>}[]}
 */
export const PARAMS_ENV_BRIDGES = [
  {
    id: 'maps',
    issue: '#3446 (PR #3923)',
    adoptKey: 'maps',
    // The param that binds an adopted account into the Console env. Only some
    // params files declare it; where it IS declared it must read the bridge.
    consoleParam: 'loomAzureMapsAccount',
    // #3956 N-3 — the `if (p)` that used to wrap the consoleParam assertion made
    // it STRUCTURALLY DEAD on 5 of 7 boundaries: measured, `adopt=true` on 7 and
    // `param loomAzureMapsAccount =` present on 2, so deleting the line from
    // gcc.bicepparam exited 0. This set makes the 2 a PINNED population instead
    // of an accident of which files happen to declare it: a file listed here and
    // missing the declaration is RED, and a file NOT listed here that grows one
    // is also RED (add it here in the same diff, so the assertion is never
    // silently unclaimed).
    consoleParamFiles: ['commercial.bicepparam', 'gcc.bicepparam'],
    // …and the REAL binding, which has a population of 7 rather than 2. The
    // Console env value comes from the adopt MAP, not the param:
    // platform/fiab/bicep/main.bicep passes this expression to `module adminPlane`
    // and the `maps` adopt entry is present in 7 of 7 params files, so every
    // boundary is bound whether or not it declares the param. Pinned by VALUE for
    // the same reason TRIAGED_INERT_BINDINGS T3 is: `loomAzureMapsAccount:
    // loomAzureMapsAccount` would drop the adopt path entirely while every
    // name-presence check stayed green.
    orchestratorArg: "!empty(adoptName(adopt, 'maps')) ? adoptName(adopt, 'maps') : loomAzureMapsAccount",
    roles: {
      // lib/deploy/adoption-catalog.ts (canonical) | lib/setup/scan-services.ts
      // | app/api/setup/discover-services/route.ts + scripts/csa-loom/scan-and-deploy.sh
      name: ['EXISTING_AZURE_MAPS_ACCOUNT', 'EXISTING_AZURE_MAPS', 'EXISTING_MAPS'],
      // The third spelling diverges on rg/sub too, which is why bridging only
      // the account name would still bind an adopted account to the wrong RG.
      rg: ['EXISTING_AZURE_MAPS_RG', 'EXISTING_MAPS_RG'],
      sub: ['EXISTING_AZURE_MAPS_SUB', 'EXISTING_MAPS_SUB'],
    },
  },
];

/**
 * Vars delivered to the console whose value is always empty and which are not
 * already ratcheted in {@link KNOWN_INERT}.
 */
export function computeInert() {
  const exprs = collectConsoleEnvExpressions();
  const adminSrc = fs.readFileSync(CONSOLE_APP_FILE, 'utf8');
  const emptyDefaults = collectEmptyDefaultParams(adminSrc);
  // PRECISE ALIVENESS ORACLE (PR #3923 review). The old oracle was
  // collectPassedParamNames(CONSOLE_APP_FILE) — a 1,274-name bag of every
  // `key:` in every other .bicep file. It answered "does this spelling occur
  // anywhere", which is not the question. The question is what the ONE caller
  // supplies, and whether that value can ever be non-empty: an argument passed
  // as '' is exactly as dead as an argument never passed, and the old oracle
  // called it alive.
  //
  // BLAST RADIUS, MEASURED before the swap so this is a hardening and not a
  // mass break: 435 console env expressions, 125 empty-default params, old
  // oracle 1,274 names, new oracle 137. Vars flagged, old oracle vs new:
  // 45 vs 45 before the allowlist; 34 vs 34 after the allowlist and before
  // the ratchets; 0 vs 0 after both. NEWLY flagged by the new oracle = 0 at
  // EVERY stage — that is the load-bearing fact: the swap changes WHICH
  // question is asked, not the answer this tree gives today.
  //
  // R7 — an earlier revision of this comment cited "11 with the old oracle,
  // 11 with the new" for the pre-allowlist stage. That figure reproduces at
  // no stage. 11 is the ALLOWLIST DELTA (45 - 34), not a flagged count; it
  // is named here so it is not re-derived and "corrected" back. Re-measure
  // by running the loop below with the isAllowlisted() and ratchet skips
  // disabled, once per oracle — never from memory.
  const args = collectAdminPlaneArgs();
  const passed = new Set([...args].filter(([, v]) => !isAlwaysEmptyLiteral(v)).map(([k]) => k));
  // FAIL CLOSED. If the argument-list parser drifts, `passed` collapses and
  // every empty-default param looks dead — a loud false failure is acceptable,
  // a silent one is not, so assert the population and two arguments that are
  // structurally guaranteed to be there (the module cannot deploy without them).
  if (args.size < 100 || !passed.has('location') || !passed.has('boundary')) {
    throw new Error(
      `check-env-sync: parsed only ${args.size} arguments to \`module adminPlane\` ` +
        `(location=${passed.has('location')}, boundary=${passed.has('boundary')}). ` +
        'parseModuleParamExprs() has drifted off the params block; fix it rather than ' +
        'letting the always-empty layer classify against an empty oracle.',
    );
  }

  const inert = [];
  for (const [name, expr] of [...exprs].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (expr === null) continue; // secretRef — delivered from Key Vault
    // The SAME taxonomy layers 1 and 2 use. A var in those categories — a
    // tuning knob with a code default, a backend selector that means
    // "Azure-native default" when unset, a KV-injected secret, a cloud-derived
    // scope/suffix — is SUPPOSED to be empty on a default deploy. Reusing the
    // reviewed categories here instead of hand-writing a fresh reason per var
    // keeps one taxonomy in the file, and keeps this layer aimed at what it is
    // for: a value the PLATFORM could have produced and did not.
    if (isAllowlisted(name)) continue;
    let why = null;
    if (isAlwaysEmptyLiteral(expr)) {
      why = `hard-coded empty value (${expr})`;
    } else if (isBareIdentifier(expr) && emptyDefaults.has(expr) && !passed.has(expr)) {
      // R7 — say only what was established. These are two DIFFERENT facts and
      // the message used to assert the first for both: an argument passed as ''
      // is dead, but "no caller ever passes" would be false about it, and a
      // false cause is what sends the next reader to the wrong file.
      why = args.has(expr)
        ? `bound to param '${expr}', which defaults to '' and whose only caller ` +
          `(platform/fiab/bicep/main.bicep \`module adminPlane\`) passes it as ${args.get(expr)} ` +
          '— an argument that can only ever be empty, which is as dead as passing nothing'
        : `bound to param '${expr}', which defaults to '' and which the only caller ` +
          '(platform/fiab/bicep/main.bicep `module adminPlane`) does not pass at all';
    }
    if (!why) continue;
    if (KNOWN_INERT.has(name)) continue;
    if (UNTRIAGED_INERT.has(name)) continue;
    inert.push({ name, why });
  }
  return { total: exprs.size, inert, exprs, emptyDefaults, passed };
}

/**
 * EMBEDDED CONTROL. Runs the real classifier over synthetic input with KNOWN
 * answers, so the layer cannot report a pass because its parser broke or
 * because the repo happens to be clean. Every case here is a shape that was
 * actually live in the tree (or is the correct-code shape that must NOT be
 * flagged).
 *
 * @returns {string[]} failure descriptions; empty means the control held
 */
export function runInertControl() {
  const failures = [];
  const FIXTURE = `[
    { name: 'LOOM_CONTROL_DEAD_LITERAL', value: '' }
    { name: 'LOOM_CONTROL_DEAD_TERNARY', value: someFlag ? '' : '' }
    { name: 'LOOM_CONTROL_DEAD_PARAM', value: controlNeverPassed }
    { name: 'LOOM_CONTROL_LIVE_CONDITIONAL', value: someFlag ? 'https://\${x.outputs.fqdn}' : '' }
    { name: 'LOOM_CONTROL_LIVE_LITERAL', value: 'entra' }
    { name: 'LOOM_CONTROL_LIVE_PARAM', value: controlIsPassed }
    { name: 'LOOM_CONTROL_SECRETREF', secretRef: 'some-kv-secret' }
  ]`;
  const entries = parseEnvEntries(FIXTURE);

  // The parser must see every entry — a silent parse miss is how this class of
  // guard historically "passed".
  if (entries.size !== 7) {
    failures.push(`parseEnvEntries found ${entries.size} entries in the control fixture, expected 7`);
  }
  if (entries.get('LOOM_CONTROL_SECRETREF') !== null) {
    failures.push('secretRef entry was not recognised as having no inline value');
  }

  const emptyDefaults = new Set(['controlNeverPassed', 'controlIsPassed']);
  const passed = new Set(['controlIsPassed']);
  const verdict = (name) => {
    const expr = entries.get(name);
    if (expr === null || expr === undefined) return false;
    if (isAlwaysEmptyLiteral(expr)) return true;
    return isBareIdentifier(expr) && emptyDefaults.has(expr) && !passed.has(expr);
  };

  const MUST_FLAG = ['LOOM_CONTROL_DEAD_LITERAL', 'LOOM_CONTROL_DEAD_TERNARY', 'LOOM_CONTROL_DEAD_PARAM'];
  const MUST_NOT_FLAG = [
    'LOOM_CONTROL_LIVE_CONDITIONAL',
    'LOOM_CONTROL_LIVE_LITERAL',
    'LOOM_CONTROL_LIVE_PARAM',
    'LOOM_CONTROL_SECRETREF',
  ];
  for (const n of MUST_FLAG) if (!verdict(n)) failures.push(`classifier FAILED to flag ${n}`);
  for (const n of MUST_NOT_FLAG) if (verdict(n)) failures.push(`classifier WRONGLY flagged ${n}`);
  return failures;
}

// ── LAYER 4: the triaged binding must still carry its VALUE ─────────────────

/**
 * T1..T4 for every entry in {@link TRIAGED_INERT_BINDINGS}.
 *
 * @returns {{failures: string[], checked: number, args: Map<string,string>}}
 */
/**
 * The `@allowed([…])` members declared on `param <name>` in bicep source, or null
 * when the parameter has no such decorator.
 *
 * Exported and pure so the control can prove it distinguishes "constrained" from
 * "unconstrained" — the whole point of T5 is that a MISSING decorator is the
 * thing being detected, and a matcher that returns null for both shapes would be
 * green on exactly the mutation it exists to catch.
 *
 * @param {string} src bicep source
 * @param {string} paramName e.g. 'boundary'
 * @returns {string[]|null}
 */
export function readAllowedValues(src, paramName) {
  const clean = stripBicepDocs(src);
  const decl = new RegExp(String.raw`^param\s+${paramName}\s`, 'm').exec(clean);
  if (!decl) return null;
  // Walk back over the decorator lines immediately above the declaration.
  const before = clean.slice(0, decl.index);
  const lines = before.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].trim();
    if (ln === '') continue;
    if (!ln.startsWith('@')) break; // hit non-decorator source: no @allowed
    const m = /^@(?:sys\.)?allowed\(\s*\[(.*)\]\s*\)\s*$/.exec(ln);
    if (m) return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  }
  return null;
}

export function computeTriagedBindings() {
  const failures = [];
  const exprs = collectConsoleEnvExpressions();
  const args = collectAdminPlaneArgs();
  const compiledText = fs.readFileSync(COMPILED_TEMPLATE, 'utf8');
  const rootSrc = fs.readFileSync(ROOT_ORCHESTRATOR, 'utf8');
  const consoleSrc = fs.readFileSync(CONSOLE_APP_FILE, 'utf8');

  for (const [envName, spec] of TRIAGED_INERT_BINDINGS) {
    const tag = `${envName} (${spec.issue})`;

    // T1 — genuinely triaged out of both ratchets.
    if (KNOWN_INERT.has(envName)) {
      failures.push(`${tag}: re-added to KNOWN_INERT. A triaged binding is not inert debt.`);
    }
    if (UNTRIAGED_INERT.has(envName)) {
      failures.push(
        `${tag}: re-added to UNTRIAGED_INERT, which makes computeInert() SKIP it. ` +
          'Remove the entry or remove this binding; both cannot be true.',
      );
    }

    // T2 — the console is still fed from that param.
    //
    // #3344 — `emitted` names the EXACT expression when it is not the bare
    // param. Bicep cannot put a `bool` in an env `value:`, so a bool-backed
    // binding is emitted as `string(<param>)`; requiring the bare param would
    // have made every bool flag unpinnable and left them all outside this
    // registry, which is how LOOM_IQ_MCP_ENABLED and LOOM_MIP_ENABLED came to
    // have no binding assertion at all. Defaulting to `spec.param` keeps the
    // existing entries exact.
    const wantEmitted = spec.emitted ?? spec.param;
    const emitted = exprs.get(envName);
    if (emitted === undefined) {
      failures.push(
        `${tag}: no \`{ name: '${envName}', … }\` entry on the loom-console app any more. ` +
          'The env var stopped being delivered; the binding below cannot reach the console.',
      );
    } else if (emitted === null) {
      failures.push(`${tag}: now delivered via secretRef, not \`value: ${wantEmitted}\`.`);
    } else if (emitted !== wantEmitted) {
      failures.push(
        `${tag}: admin-plane emits it as \`${emitted}\`, expected \`${wantEmitted}\`. ` +
          'Re-pointing the emission bypasses the value assertion below.',
      );
    }

    // T2b — the PARAM STILL DECIDES (#3344). When the emission is a literal, T2
    // above pins a constant and says nothing about the param at all: the whole
    // binding lives in the `<param> ? [ … ] : []` arm that decides whether the
    // entry is emitted. Deleting that conditional — making the var
    // unconditionally present — or re-pointing it at a different param leaves
    // every other tooth green, because the literal never moved.
    failures.push(...checkConditionalEmission(tag, spec, envName, consoleSrc));

    // T3 — the caller's argument is the EXPRESSION the fix installed.
    const actual = args.get(spec.param);
    if (actual === undefined) {
      failures.push(
        `${tag}: platform/fiab/bicep/main.bicep no longer passes \`${spec.param}\` to ` +
          '`module adminPlane`. That is the original defect: the param falls back to its ' +
          "`= ''` default on every boundary.",
      );
    } else if (actual !== spec.rootExpr) {
      failures.push(
        `${tag}: main.bicep passes \`${spec.param}: ${actual}\`, expected exactly ` +
          `\`${spec.param}: ${spec.rootExpr}\`. ${spec.why}`,
      );
    }

    // T4 — the artifact that actually deploys carries the same value.
    let refs;
    try {
      refs = compiledNestedParamRefs(compiledText, spec.param);
    } catch (e) {
      failures.push(`${tag}: could not parse ${path.relative(REPO_ROOT, COMPILED_TEMPLATE)}: ${e.message}`);
      continue;
    }
    if (refs.length !== 1) {
      failures.push(
        `${tag}: the compiled ARM template supplies \`${spec.param}\` to ${refs.length} nested ` +
          'deployments, expected exactly 1 (the admin-plane deployment). Regenerate ' +
          'apps/fiab-console/deploy-templates/main.json from platform/fiab/bicep/main.bicep.',
      );
      continue;
    }
    const got = refs[0].value;
    const want = { value: spec.compiledValue };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures.push(
        `${tag}: the COMPILED ARM template that actually deploys supplies ` +
          `\`${spec.param}\` as ${JSON.stringify(got)}, expected ${JSON.stringify(want)}. ` +
          'check-deploy-template-sync byte-compares this artifact against a fresh compile, ' +
          'so regenerating it after a source regression keeps THAT guard green — this is ' +
          'the check that does not.',
      );
    }

    // T5 — the INVARIANT the spec's rationale rests on (#3956). Pinning the
    // expression is not enough when the expression is only safe because ARM
    // constrains the parameter it references.
    failures.push(...checkAllowedInvariant(tag, spec, rootSrc));
  }
  return { failures, checked: TRIAGED_INERT_BINDINGS.size, args };
}

/**
 * T2b — the CONDITIONAL that decides whether a literal-valued binding is
 * emitted at all (#3344).
 *
 * WHY THIS IS NOT COVERED BY T2. `LOOM_MIP_ENABLED` is emitted as
 * `{ name: 'LOOM_MIP_ENABLED', value: 'true' }` inside a
 * `loomMipEnabled ? [ … ] : []` arm. T2 compares the VALUE expression, so for a
 * binding like this it compares `'true'` against `'true'` — a constant against
 * itself, forever true and blind to the only thing that varies. Delete the
 * conditional and the var is emitted unconditionally on every boundary; point
 * it at a different param and it follows an unrelated flag. Both leave T1..T5
 * green, because the literal never moves.
 *
 * So a spec whose `emitted` is a literal declares `conditionalOn` and this
 * tooth asserts the `<param> ?` arm is still the thing that gates it. The
 * search is BACKWARD from the emission and bounded, because the arms in
 * admin-plane/main.bicep are short and a wide window would let a neighbouring
 * conditional satisfy it — the same "found A test, assumed it was THE test"
 * error the presence-from-value layer exists for.
 *
 * Pure and exported for the reason every classifier in this file is: a tooth
 * that can only be exercised by mutating the real tree is a tooth nobody
 * re-measures.
 *
 * @param {string} tag display prefix
 * @param {{param: string, emitted?: string, conditionalOn?: string}} spec
 * @param {string} envName
 * @param {string} consoleSrc source of admin-plane/main.bicep
 * @returns {string[]}
 */
export function checkConditionalEmission(tag, spec, envName, consoleSrc) {
  if (!spec.conditionalOn) return [];
  const needle = `name: '${envName}'`;
  const at = consoleSrc.indexOf(needle);
  if (at === -1) {
    return [
      `${tag}: could not find \`${needle}\` in admin-plane/main.bicep, so the conditional ` +
        'that gates it could not be located either. T2 reports the emission separately; this ' +
        'tooth is reporting that it has no subject, which is not the same as a clean result.',
    ];
  }
  // Bounded backward window. 600 chars covers the arm's opening plus a comment
  // block; more would let an adjacent conditional stand in for this one.
  const win = consoleSrc.slice(Math.max(0, at - 600), at);
  const arm = new RegExp(`(?<![A-Za-z0-9_])${spec.conditionalOn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\?\\s*\\[`);
  if (!arm.test(win)) {
    return [
      `${tag}: \`${envName}\` is emitted with a LITERAL value, and the \`${spec.conditionalOn} ? [\` ` +
        'arm that decides whether it is emitted at all is no longer above it in ' +
        'admin-plane/main.bicep. Every other assertion for this binding compares a constant ' +
        'against itself and stays green, so this is the only one that can see it: either the ' +
        'var is now emitted unconditionally on every boundary, or a different flag gates it. ' +
        'Restore the conditional, or change this entry to describe what actually decides it.',
    ];
  }
  return [];
}

/**
 * T5 — the `@allowed` union a triaged binding's rationale DEPENDS on (#3956).
 *
 * Pure and exported, for the same reason every other classifier in this file is:
 * a check that can only be exercised by mutating the real tree is a check whose
 * teeth nobody re-measures. Deleting the body must make a named spec go red.
 *
 * @param {string} tag display prefix
 * @param {{param: string, dependsOnAllowed?: {param: string, values: string[]}}} spec
 * @param {string} rootSrc source of the orchestrator that declares the parameter
 * @returns {string[]}
 */
export function checkAllowedInvariant(tag, spec, rootSrc) {
  if (!spec.dependsOnAllowed) return [];
  const { param: guardedParam, values } = spec.dependsOnAllowed;
  const actualAllowed = readAllowedValues(rootSrc, guardedParam);
  if (actualAllowed === null) {
    return [
      `${tag}: platform/fiab/bicep/main.bicep no longer declares \`@allowed([…])\` on ` +
        `\`param ${guardedParam}\`. This binding's rationale is "ARM itself constrains the ` +
        'value", and without the decorator it does not — the template still COMPILES, which ' +
        `is why nothing else catches it. Restore the decorator, or change ${spec.param}'s ` +
        'entry here to a rationale that is actually true.',
    ];
  }
  if (JSON.stringify(actualAllowed) !== JSON.stringify(values)) {
    return [
      `${tag}: \`@allowed\` on \`param ${guardedParam}\` is ` +
        `${JSON.stringify(actualAllowed)}, expected ${JSON.stringify(values)}. Widening or ` +
        'reordering the boundary union changes what values can reach the compliance gate ' +
        'this binding feeds; update dependsOnAllowed in the same diff, with the reason.',
    ];
  }
  return [];
}

/**
 * EMBEDDED CONTROL for layer 4. Drives the real extractors over synthetic input
 * whose answers are known, including the three narrow reverts review actually
 * ran and the decoy-in-another-module shape. A guard whose population is one
 * entry must still be provably able to fail.
 *
 * @returns {string[]} failure descriptions; empty means the control held
 */
export function runTriagedBindingControl() {
  const failures = [];
  const mkSrc = (adminValue, decoy) => `param boundary string
module other 'modules/other.bicep' = {
  name: 'other'
  params: {
    ${decoy}
  }
}
module adminPlane 'modules/admin-plane/main.bicep' = if (deployAdminPlane) {
  name: 'admin-plane'
  params: {
    location: location
    boundary: boundary
    // a comment mentioning loomCloudTier: boundary must NOT count
    loomCloudTier: ${adminValue}
    byoExisting: {
      loomCloudTier: 'nested-decoy'
      swaResourceGroup: ''
    }
    lastKey: someVar
  }
}
`;

  const read = (adminValue, decoy = 'unrelated: 1') =>
    parseModuleParamExprs(sliceModuleParamsBlock(mkSrc(adminValue, decoy), 'adminPlane'));

  // The correct shape.
  const good = read('boundary');
  if (good.get('loomCloudTier') !== 'boundary') {
    failures.push(`extractor read loomCloudTier as ${JSON.stringify(good.get('loomCloudTier'))}, expected 'boundary'`);
  }
  if (good.get('lastKey') !== 'someVar') {
    failures.push('extractor lost the last key of the params block');
  }
  if (!good.has('byoExisting')) failures.push('extractor lost a nested-object argument');
  // location, boundary, loomCloudTier, byoExisting, lastKey — and NOT the
  // nested byoExisting.loomCloudTier / byoExisting.swaResourceGroup.
  if (good.size !== 5) {
    failures.push(`extractor returned ${good.size} top-level arguments in the fixture, expected 5`);
  }

  // The three narrow reverts review proved the deletion-only guard could not see.
  for (const [label, value] of [
    ["literal 'IL5'", "'IL5'"],
    ['empty literal', "''"],
    ['a different param', 'loomAzureCloud'],
  ]) {
    const got = read(value).get('loomCloudTier');
    if (got === 'boundary') failures.push(`extractor could not distinguish ${label} from the boundary reference`);
    if (got !== value) failures.push(`extractor read ${label} as ${JSON.stringify(got)}`);
  }

  // A decoy in a DIFFERENT module must not satisfy the assertion, and the
  // nested `byoExisting.loomCloudTier` must not surface as a top-level argument.
  const withDecoy = read("''", 'loomCloudTier: boundary');
  if (withDecoy.get('loomCloudTier') !== "''") {
    failures.push('a `loomCloudTier` argument in another module leaked into the adminPlane view');
  }

  // The slicer must FAIL CLOSED rather than return an empty set on a rename —
  // and it must fail with its OWN diagnostic. #3956: asserting only THAT it
  // threw let a bare TypeError substitute for the explicit `throw`, so the
  // property survived while the message that tells the next reader what broke
  // did not. Assert the diagnostic, not merely the exception.
  let thrownMessage = null;
  try {
    sliceModuleParamsBlock(mkSrc('boundary', 'unrelated: 1'), 'noSuchModule');
  } catch (e) {
    thrownMessage = e && e.message ? e.message : String(e);
  }
  if (thrownMessage === null) {
    failures.push('sliceModuleParamsBlock did not throw on a missing module declaration');
  } else if (
    !thrownMessage.includes('expected exactly ONE') ||
    !thrownMessage.includes('noSuchModule')
  ) {
    failures.push(
      'sliceModuleParamsBlock threw, but not its own diagnostic — a bare runtime error is ' +
        `substituting for the explicit fail-closed throw: ${thrownMessage}`,
    );
  }

  // The compiled-template reader must be structural, not textual.
  // #3956: this fixture used to contain ONLY `Microsoft.Resources/deployments`
  // nodes, so relaxing compiledNestedParamRefs' type filter passed both the
  // control and the real tree — the filter was unguarded by the thing that
  // exists to guard it. The decoy below is a NON-deployment resource carrying a
  // `properties.parameters.loomCloudTier`, which is the shape a relaxed filter
  // would wrongly collect.
  const FAKE_TEMPLATE = JSON.stringify({
    resources: [
      { type: 'Microsoft.Resources/deployments', name: 'unrelated', properties: { parameters: { other: { value: "[parameters('boundary')]" } } } },
      { type: 'Microsoft.App/containerApps', name: 'not-a-deployment', properties: { parameters: { loomCloudTier: { value: "[parameters('boundary')]" } } } },
      { type: 'Microsoft.Resources/deployments', name: 'admin-plane', properties: { parameters: { loomCloudTier: { value: "[parameters('boundary')]" } } } },
    ],
  });
  const hits = compiledNestedParamRefs(FAKE_TEMPLATE, 'loomCloudTier');
  if (hits.length !== 1 || hits[0].name !== 'admin-plane') {
    failures.push(`compiledNestedParamRefs found ${hits.length} hits in the control template, expected 1 named admin-plane`);
  }
  if (JSON.stringify(hits[0] && hits[0].value) !== JSON.stringify({ value: "[parameters('boundary')]" })) {
    failures.push('compiledNestedParamRefs did not return the value expression verbatim');
  }
  const REVERTED = JSON.stringify({
    resources: [
      { type: 'Microsoft.Resources/deployments', name: 'admin-plane', properties: { parameters: { loomCloudTier: { value: '' } } } },
    ],
  });
  const revertedHits = compiledNestedParamRefs(REVERTED, 'loomCloudTier');
  if (revertedHits.length !== 1) {
    failures.push(`compiledNestedParamRefs found ${revertedHits.length} hits in the reverted control template, expected 1`);
  }
  if (JSON.stringify(revertedHits[0] && revertedHits[0].value) === JSON.stringify({ value: "[parameters('boundary')]" })) {
    failures.push('compiledNestedParamRefs reported the boundary reference for a template that carries an empty string');
  }
  if (compiledNestedParamRefs(FAKE_TEMPLATE, 'noSuchParam').length !== 0) {
    failures.push('compiledNestedParamRefs matched a parameter the template does not supply');
  }

  // T5 (#3956) — the @allowed reader must tell CONSTRAINED from UNCONSTRAINED.
  // A matcher that returned null for both would be green on exactly the mutation
  // T5 exists to catch (removing the decorator, which still compiles).
  const CONSTRAINED = `@description('Cloud boundary')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string
`;
  const UNCONSTRAINED = `@description('Cloud boundary')
param boundary string
`;
  const got = readAllowedValues(CONSTRAINED, 'boundary');
  if (JSON.stringify(got) !== JSON.stringify(['Commercial', 'GCC', 'GCC-High', 'IL5'])) {
    failures.push(`readAllowedValues read the constrained fixture as ${JSON.stringify(got)}`);
  }
  if (readAllowedValues(UNCONSTRAINED, 'boundary') !== null) {
    failures.push(
      'readAllowedValues reported an @allowed union for a param that has NO decorator — T5 ' +
        'would then be green on the exact mutation it exists to catch',
    );
  }
  if (readAllowedValues(CONSTRAINED, 'noSuchParam') !== null) {
    failures.push('readAllowedValues returned a union for a param the source does not declare');
  }
  // The decorator must belong to THIS param, not to one further up the file.
  const NEIGHBOUR = `@allowed(['a', 'b'])
param somethingElse string

param boundary string
`;
  if (readAllowedValues(NEIGHBOUR, 'boundary') !== null) {
    failures.push(
      "readAllowedValues attributed a NEIGHBOURING param's @allowed decorator to an " +
        'unconstrained param — the union would then read as present when it is not',
    );
  }
  return failures;
}

// ── LAYER 5: every boundary's params file reads every BYO spelling ──────────

/** Every `*.bicepparam` under params/, whether or not it declares `param adopt =`. */
export function collectAllParamsFiles() {
  const dir = path.join(BICEP_ROOT, 'params');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.bicepparam'))
    .sort();
}

/** The .bicepparam files that declare `param adopt =` — the derived population. */
export function collectAdoptParamsFiles() {
  const dir = path.join(BICEP_ROOT, 'params');
  return collectAdoptParamsFilesFrom(
    collectAllParamsFiles().map((f) => ({
      file: f,
      src: stripBicepDocs(fs.readFileSync(path.join(dir, f), 'utf8')),
    })),
  );
}

/**
 * The population filter, split from the file read so a test can drive it with
 * synthetic sources. The filter IS the thing #3956 N-1 attacks, so it has to be
 * exercisable without touching the tree.
 */
export function collectAdoptParamsFilesFrom(candidates) {
  return candidates.filter(({ src }) => /^param\s+adopt\s*=/m.test(src));
}

/**
 * GROW-ONLY FLOOR for layer 5's DERIVED population (#3956 N-1).
 *
 * THE DEFECT THIS CLOSES, measured at 5f1ee0d1. `collectAdoptParamsFiles()`
 * filters on `/^param\s+adopt\s*=/m`. Indenting that declaration by ONE SPACE in
 * platform/fiab/bicep/params/il5.bicepparam took the population from 7 to 6 and
 * the guard exited **RC=0** — IL5 left the examined set entirely and the only
 * trace was a printed number nothing asserted. `main()` checked `bridgeFiles === 0`
 * and nothing else, so 7 -> 1 also passed silently.
 *
 * That is this repository's dominant evasion class — falling OUT of a population
 * rather than failing a rule — and here it lands on a sovereign boundary, which
 * makes it a cloud-parity.md exposure: the boundary that loses the BYO bridge is
 * exactly the one whose operators have no Commercial path to fall back to.
 *
 * The docstring on PARAMS_ENV_BRIDGES defends the population being DERIVED, and
 * that defence is still correct — it protects against ADDITION, so a new boundary
 * file is covered the day it lands. Nothing protected against REMOVAL. This set
 * is only the floor; derivation still governs the ceiling.
 *
 * A file listed here that stops matching the filter is RED and NAMED. Deleting a
 * boundary for real means deleting it here too, in the same diff — a reviewable
 * line, never a silent side effect.
 */
export const EXPECTED_ADOPT_PARAMS_FILES = Object.freeze([
  'commercial-full.bicepparam',
  'commercial.bicepparam',
  'dlz-attach.bicepparam',
  'dod.bicepparam',
  'gcc-high.bicepparam',
  'gcc.bicepparam',
  'il5.bicepparam',
  'tenant-dmlz.bicepparam',
]);

/**
 * Pure population assertion, exported so a test can drive it with synthetic file
 * lists rather than by mutating the tree. Pins BOTH ends: the floor (a declared
 * boundary that stopped matching or vanished) and the ceiling (a params file on
 * disk that is in neither the matched population nor the floor).
 *
 * @param {string[]} observed filenames that MATCHED the `param adopt =` filter
 * @param {string[]} onDisk every `*.bicepparam` present under params/
 * @param {readonly string[]} expected the grow-only floor
 * @returns {string[]} failure descriptions; empty means the population held
 */
export function checkAdoptPopulation(observed, onDisk, expected = EXPECTED_ADOPT_PARAMS_FILES) {
  const failures = [];
  const seen = new Set(observed);
  const present = new Set(onDisk);
  for (const f of expected) {
    if (seen.has(f)) continue;
    if (present.has(f)) {
      failures.push(
        `params/${f} still exists but NO LONGER matches \`^param adopt =\`, so this boundary ` +
          'silently left the BYO-bridge population and every assertion below stopped running ' +
          'against it. Indentation, a rename of the `adopt` param, or a deleted declaration all ' +
          'produce this. Restore the declaration — do not remove the file from ' +
          'EXPECTED_ADOPT_PARAMS_FILES to make the guard quiet. (#3956 N-1)',
      );
    } else {
      failures.push(
        `params/${f} is gone from platform/fiab/bicep/params/ entirely. If that boundary was ` +
          'genuinely retired, remove it from EXPECTED_ADOPT_PARAMS_FILES in the SAME diff and ' +
          'say why; the floor is grow-only precisely so this is a reviewed line. (#3956 N-1)',
      );
    }
  }
  // …and the CEILING. The floor above catches a boundary that LEFT the
  // population; nothing caught one that never joined it. `onDisk` was already
  // computed and printed (`7 of 7 on disk`) but compared against nothing —
  // which is verbatim what N-1's own docstring condemns, so it was the same
  // defect one layer up. A new `params/il6-dod.bicepparam` that forgets its
  // `adopt` declaration used to produce ZERO failures: no N-2 reachability
  // assertion and no N-3 consoleParam assertion would ever run against it, the
  // guard would exit 0, and the only trace would be the printed line quietly
  // changing from `7 of 7` to `7 of 8`.
  for (const f of present) {
    if (seen.has(f) || expected.includes(f)) continue;
    failures.push(
      `params/${f} exists under platform/fiab/bicep/params/ but matches neither \`^param adopt =\` ` +
        'nor EXPECTED_ADOPT_PARAMS_FILES, so it is in NEITHER the examined population NOR the ' +
        'declared floor — every BYO-bridge assertion below silently skips it. If it is a real ' +
        'boundary, give it the `adopt` declaration and add it to EXPECTED_ADOPT_PARAMS_FILES; if ' +
        'it is deliberately outside this contract, say so in the same diff. A params file that no ' +
        'assertion runs against is the shrunken-population defect this check exists to stop. ' +
        '(#3956 N-1)',
    );
  }
  return failures;
}

/**
 * The text of a `var <id> = …` declaration, from its own line to the next
 * top-level declaration. Bicep has no terminator, so the boundary is the next
 * line that STARTS a declaration.
 *
 * @returns {string|null} null when the identifier is not declared in `src`
 */
export function sliceVarDeclaration(src, id) {
  const start = new RegExp(String.raw`^var\s+${id}\s*=`, 'm').exec(src);
  if (!start) return null;
  const rest = src.slice(start.index + start[0].length);
  const next = /^(?:var|param|using|import|func|metadata|type|output|@)\b/m.exec(rest);
  return rest.slice(0, next ? next.index : rest.length);
}

/**
 * Every accepted BYO spelling is READ, in every boundary's params file, and the
 * adopt entry is actually FED BY the bridge rather than by one spelling direct.
 *
 * @returns {{failures: string[], files: number, bridges: number}}
 */
export function computeParamsEnvBridges() {
  const files = collectAdoptParamsFiles();
  const onDisk = collectAllParamsFiles();
  const failures = [...checkAdoptPopulation(files.map((f) => f.file), onDisk)];
  for (const { file, src } of files) {
    for (const bridge of PARAMS_ENV_BRIDGES) {
      failures.push(...checkOneBridge(file, src, bridge));
    }
  }
  // The REAL Console binding, asserted ONCE and covering all 7 boundaries
  // (#3956 N-3). See PARAMS_ENV_BRIDGES.orchestratorArg.
  failures.push(...checkBridgeOrchestratorArgs(collectAdminPlaneArgs()));
  return { failures, files: files.length, bridges: PARAMS_ENV_BRIDGES.length, onDisk: onDisk.length };
}

/**
 * The adopt-map → Console binding in the ROOT orchestrator, pinned by value.
 *
 * Population 1 (there is one `module adminPlane`), but coverage 7: the expression
 * is boundary-independent, so this is the assertion that actually protects every
 * params file — unlike `consoleParam`, which only 2 of them declare.
 *
 * @param {Map<string,string>} args the parsed `module adminPlane` argument list
 * @returns {string[]}
 */
export function checkBridgeOrchestratorArgs(args) {
  const out = [];
  for (const bridge of PARAMS_ENV_BRIDGES) {
    if (!bridge.orchestratorArg || !bridge.consoleParam) continue;
    const actual = args.get(bridge.consoleParam);
    if (actual === undefined) {
      out.push(
        `[${bridge.id}]: platform/fiab/bicep/main.bicep no longer passes \`${bridge.consoleParam}\` ` +
          'to `module adminPlane`, so the adopted resource never reaches the Console env on ANY ' +
          `boundary. ${bridge.issue}`,
      );
    } else if (actual !== bridge.orchestratorArg) {
      out.push(
        `[${bridge.id}]: main.bicep passes \`${bridge.consoleParam}: ${actual}\`, expected exactly ` +
          `\`${bridge.consoleParam}: ${bridge.orchestratorArg}\`. Dropping the \`adoptName(adopt, ` +
          `'${bridge.adoptKey}')\` preference binds the Console to the raw param and silently ` +
          `ignores an adopted account on all 7 boundaries. ${bridge.issue}`,
      );
    }
  }
  return out;
}

/**
 * The ORDERED preference chain of a bridge variable's declaration (#3956 N-2).
 *
 * WHY ORDER AND PAIRING, NOT PRESENCE. The role assertion used to be
 * `decl.includes("readEnvironmentVariable('<SPELLING>'")` — a SUBSTRING test.
 * Measured at 5f1ee0d1: transposing the two branches of il5.bicepparam's
 * `mapsAdoptSub` ternary, so it reads
 *
 *     !empty(rEV('EXISTING_AZURE_MAPS_SUB')) ? rEV('EXISTING_MAPS_SUB') : rEV('EXISTING_AZURE_MAPS_SUB')
 *
 * keeps BOTH spellings present as substrings and exits **RC=0** — while an IL5
 * operator who sets only EXISTING_MAPS_SUB is silently ignored, because the guard
 * that decides whether to use it tests the OTHER variable. That is #3446's defect
 * verbatim, restored on the boundary layer 5 exists to protect.
 *
 * presence != REACHABILITY. What makes a spelling reachable is that the `!empty()`
 * test which selects it tests THAT SAME spelling, and that the last spelling sits
 * in the terminal `else`. Those are the two properties asserted.
 *
 * @param {string} decl the text of one `var <id> = …` declaration
 * @returns {{reads: string[], pairs: {guard: string, selects: string}[], guardCount: number}}
 */
export function parsePreferenceChain(decl) {
  const reads = [...decl.matchAll(/readEnvironmentVariable\(\s*'([A-Za-z_][A-Za-z0-9_]*)'/g)].map(
    (m) => m[1],
  );
  const pairs = [
    ...decl.matchAll(
      /!\s*empty\(\s*readEnvironmentVariable\(\s*'([A-Za-z_][A-Za-z0-9_]*)'[^)]*\)\s*\)\s*\?\s*\(?\s*readEnvironmentVariable\(\s*'([A-Za-z_][A-Za-z0-9_]*)'/g,
    ),
  ].map((m) => ({ guard: m[1], selects: m[2] }));
  const guardCount = (decl.match(/!\s*empty\(\s*readEnvironmentVariable\(/g) || []).length;
  return { reads, pairs, guardCount };
}

/**
 * Assert that `decl` is a fallback chain over `accepted`, in order, with every
 * spelling REACHABLE. Split out so a test can drive it directly.
 *
 * The pinned shape is the one all 7 params files carry today:
 *
 *     !empty(rEV('<A>', '')) ? rEV('<A>', '') : (!empty(rEV('<B>', '')) ? rEV('<B>', '') : rEV('<C>', ''))
 *
 * An equivalent-but-differently-spelled chain (`empty(x) ? y : x`) is REJECTED on
 * purpose. Seven sovereign boundary files are written identically today, and the
 * value of pinning the shape — that a one-token edit to any of them is loud — is
 * worth more than tolerating a rewrite nobody has asked for. Reshaping them
 * deliberately means updating this function in the same diff.
 *
 * @param {string} tag display prefix
 * @param {string} role 'name' | 'rg' | 'sub'
 * @param {string} id the bridge variable's identifier
 * @param {string} decl the declaration text
 * @param {string[]} accepted the accepted spellings, canonical FIRST, legacy LAST
 * @param {string} issue issue reference for the remediation text
 * @returns {string[]}
 */
export function checkPreferenceChain(tag, role, id, decl, accepted, issue) {
  const out = [];
  const { reads, pairs, guardCount } = parsePreferenceChain(decl);

  // (1) PRESENCE — every accepted spelling is read at all. The pre-existing rule,
  // kept because it is the one that catches an outright deletion.
  for (const spelling of accepted) {
    if (!decl.includes(`readEnvironmentVariable('${spelling}'`)) {
      out.push(
        `${tag}: \`${id}\` (target.${role}) never reads \`${spelling}\`. An operator who sets ` +
          "that spelling — which one of Loom's own producers advertises — is silently ignored " +
          `on this boundary. ${issue}`,
      );
    }
  }

  // (2) FAIL CLOSED — the chain must parse completely. If a `!empty(rEV(` guard
  // exists that the pair matcher could not read, every reachability assertion
  // below would be checking fewer branches than the file actually has.
  if (pairs.length !== guardCount) {
    out.push(
      `${tag}: \`${id}\` (target.${role}) has ${guardCount} \`!empty(readEnvironmentVariable(\` ` +
        `guard(s) but only ${pairs.length} parsed as \`!empty(rEV('X')) ? rEV('Y')\`. The ` +
        'preference chain is in a shape this checker cannot read, so its reachability verdict ' +
        `would be worthless. Restore the pinned shape or update checkPreferenceChain(). ${issue}`,
    );
    return out;
  }
  if (reads.length === 0) return out;

  // (3) REACHABILITY — the test that selects a spelling must test THAT spelling.
  // This is the #3956 N-2 tooth: a transposed ternary keeps both names present
  // and makes one of them unreachable-when-set.
  for (const { guard, selects } of pairs) {
    if (guard !== selects) {
      out.push(
        `${tag}: \`${id}\` (target.${role}) tests \`!empty(${guard})\` but then selects ` +
          `\`${selects}\`. Both names are still PRESENT in the file, so a substring check stays ` +
          `green — but \`${selects}\` is only ever read when \`${guard}\` is already set, and an ` +
          `operator who sets \`${selects}\` alone is silently ignored on this boundary. That is ` +
          `${issue} restored by transposition. Each branch must test and select the same name.`,
      );
    }
  }

  // (4) POSITION — canonical first, legacy in the terminal `else`.
  if (reads[0] !== accepted[0]) {
    out.push(
      `${tag}: \`${id}\` (target.${role}) reads \`${reads[0]}\` first, expected the canonical ` +
        `spelling \`${accepted[0]}\`. Preference order decides which value WINS when an operator ` +
        `sets more than one. ${issue}`,
    );
  }
  const tail = accepted[accepted.length - 1];
  if (reads[reads.length - 1] !== tail) {
    out.push(
      `${tag}: \`${id}\` (target.${role}) ends on \`${reads[reads.length - 1]}\`, expected the ` +
        `legacy spelling \`${tail}\` in the terminal \`else\` branch. A spelling that is not the ` +
        'tail and not its own guard is present-but-unreachable — the shape a name-presence check ' +
        `cannot see. ${issue}`,
    );
  }

  // (5) ARITY — an n-spelling chain needs exactly n-1 tests. Catches a spelling
  // bolted on where nothing can reach it.
  if (guardCount !== accepted.length - 1) {
    out.push(
      `${tag}: \`${id}\` (target.${role}) has ${guardCount} fallback test(s) for ` +
        `${accepted.length} accepted spellings, expected ${accepted.length - 1}. ${issue}`,
    );
  }
  return out;
}

/**
 * Pure checker, exported so the control can drive it with synthetic sources.
 *
 * @param {string} file display name
 * @param {string} src COMMENT-STRIPPED bicepparam source. Stripping is not
 *   cosmetic: every one of these files carries a prose block that names all
 *   three Maps spellings, so a presence test over raw source is fail-open.
 * @param {{id: string, adoptKey: string, consoleParam?: string, roles: Record<string,string[]>}} bridge
 * @returns {string[]}
 */
export function checkOneBridge(file, src, bridge) {
  const out = [];
  const tag = `${file} [${bridge.id}]`;

  // The adopt entry itself. `name`/`rg`/`sub` must be BARE IDENTIFIERS: if they
  // are readEnvironmentVariable() calls the bridge vars can sit fully intact
  // above and still be dead, which is a green board over the original defect.
  const entry = new RegExp(
    String.raw`empty\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\?\s*\{\s*\}\s*:\s*\{\s*` +
      String.raw`${bridge.adoptKey}\s*:\s*\{[^{}]*target\s*:\s*\{\s*` +
      String.raw`name\s*:\s*([^,]+?)\s*,\s*rg\s*:\s*([^,]+?)\s*,\s*sub\s*:\s*([^,}]+?)\s*\}`,
  ).exec(src);
  if (!entry) {
    out.push(
      `${tag}: no \`empty(<var>) ? {} : { ${bridge.adoptKey}: { … target: { name, rg, sub } } }\` ` +
        'adopt entry found. The BYO bridge is gone, malformed, or the adopt key was renamed.',
    );
    return out;
  }
  const [, guardId, nameExpr, rgExpr, subExpr] = entry;
  const byRole = { name: nameExpr, rg: rgExpr, sub: subExpr };
  if (guardId !== nameExpr.trim()) {
    out.push(`${tag}: guarded on \`empty(${guardId})\` but binds name from \`${nameExpr.trim()}\`.`);
  }
  for (const [role, expr] of Object.entries(byRole)) {
    const id = expr.trim();
    if (!isBareIdentifier(id)) {
      out.push(
        `${tag}: adopt target.${role} is \`${id}\`, not a bridge variable. Reading a single ` +
          'spelling inline is the pre-#3446 defect: the other spellings become inert while ' +
          'their declarations still sit in the file, so a name-presence check stays green.',
      );
      continue;
    }
    const decl = sliceVarDeclaration(src, id);
    if (decl === null) {
      out.push(`${tag}: adopt target.${role} references \`${id}\`, which this file does not declare.`);
      continue;
    }
    out.push(...checkPreferenceChain(tag, role, id, decl, bridge.roles[role], bridge.issue));
  }

  // Where the file also binds the adopted resource into a Console param, that
  // param must read the bridge too — otherwise the adopt map is bridged and the
  // env binding is not, on that one boundary.
  //
  // #3956 N-3 — this used to be `if (p) { … }`, i.e. the whole assertion was
  // skipped when the declaration was absent, which is 5 of the 7 boundaries.
  // Deleting `param loomAzureMapsAccount = mapsAdoptName` from gcc.bicepparam
  // therefore exited RC=0: the fix for the missing declaration was to delete the
  // declaration. The population is now PINNED by consoleParamFiles, so absence
  // and presence are both assertions rather than one being a silent skip.
  if (bridge.consoleParam) {
    const p = new RegExp(String.raw`^param\s+${bridge.consoleParam}\s*=\s*(.+)$`, 'm').exec(src);
    const expectedHere = (bridge.consoleParamFiles || []).includes(file);
    if (p) {
      if (!expectedHere) {
        out.push(
          `${tag}: declares \`param ${bridge.consoleParam} =\` but is not listed in this bridge's ` +
            '`consoleParamFiles`. Add it there in the same diff so the binding is asserted rather ' +
            'than merely present — an unclaimed declaration is one nothing would notice losing.',
        );
      }
      const rhs = p[1].trim();
      if (rhs !== nameExpr.trim()) {
        out.push(
          `${tag}: \`param ${bridge.consoleParam} = ${rhs}\`, expected the bridge variable ` +
            `\`${nameExpr.trim()}\` the adopt entry uses. Otherwise the adopt map honours every ` +
            'spelling while the Console env binding honours one.',
        );
      }
    } else if (expectedHere) {
      out.push(
        `${tag}: \`param ${bridge.consoleParam} =\` is GONE from this file, which ` +
          "`consoleParamFiles` says declares it. Until #3956 this assertion sat behind an " +
          '`if (declaration found)`, so deleting the line was indistinguishable from a boundary ' +
          `that never had it. ${bridge.issue}`,
      );
    }
  }
  return out;
}

/**
 * EMBEDDED CONTROL for layer 5. The bad arms are the exact shapes review
 * demonstrated or that a narrow revert would produce.
 *
 * @returns {string[]} failure descriptions; empty means the control held
 */
export function runParamsBridgeControl() {
  const failures = [];
  const REAL = PARAMS_ENV_BRIDGES.find((b) => b.id === 'maps');
  if (!REAL) return ['the maps bridge spec is missing from PARAMS_ENV_BRIDGES'];
  // Same spec, re-pointed at the synthetic filename so the consoleParamFiles
  // population assertion is exercised rather than tripped by the fixture.
  const BRIDGE = { ...REAL, consoleParamFiles: ['control.bicepparam'] };

  const good = `using '../main.bicep'
var mapsAdoptName = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_ACCOUNT', ''))
  ? readEnvironmentVariable('EXISTING_AZURE_MAPS_ACCOUNT', '')
  : (!empty(readEnvironmentVariable('EXISTING_AZURE_MAPS', ''))
      ? readEnvironmentVariable('EXISTING_AZURE_MAPS', '')
      : readEnvironmentVariable('EXISTING_MAPS', ''))
var mapsAdoptRg = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', ''))
  ? readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', '')
  : readEnvironmentVariable('EXISTING_MAPS_RG', '')
var mapsAdoptSub = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', ''))
  ? readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', '')
  : readEnvironmentVariable('EXISTING_MAPS_SUB', '')
var legacyAdoptFromEnv = union(
  empty(mapsAdoptName) ? {} : { maps: { mode: 'adopt', target: { name: mapsAdoptName, rg: mapsAdoptRg, sub: mapsAdoptSub } } }
)
param adopt = legacyAdoptFromEnv
param loomAzureMapsAccount = mapsAdoptName
`;

  const cases = [
    ['GOOD full bridge', good, 0],
    [
      'NARROW: one spelling dropped from the sub var only',
      good.replace(
        "  : readEnvironmentVariable('EXISTING_MAPS_SUB', '')",
        "  : readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', '')",
      ),
      1,
    ],
    [
      'NARROW: adopt entry reads one spelling inline while the vars stay intact',
      good.replace(
        'empty(mapsAdoptName) ? {} : { maps: { mode: \'adopt\', target: { name: mapsAdoptName, rg: mapsAdoptRg, sub: mapsAdoptSub } } }',
        "empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_ACCOUNT', '')) ? {} : { maps: { mode: 'adopt', target: { name: readEnvironmentVariable('EXISTING_AZURE_MAPS_ACCOUNT', ''), rg: readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', ''), sub: readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', '') } } }",
      ),
      1,
    ],
    [
      'NARROW: the Console param reverts while the adopt map stays bridged',
      good.replace(
        'param loomAzureMapsAccount = mapsAdoptName',
        "param loomAzureMapsAccount = readEnvironmentVariable('EXISTING_AZURE_MAPS_ACCOUNT', '')",
      ),
      1,
    ],
    ['BROAD: the whole adopt entry removed', good.replace(/empty\(mapsAdoptName\)[^\n]*\n/, ''), 1],
    // ── #3956 N-2: PRESENT BUT UNREACHABLE ────────────────────────────────────
    // The exact mutation review ran against il5.bicepparam. Both spellings stay
    // in the file; the branch that selects the legacy one tests the canonical
    // one, so setting the legacy one alone does nothing. RC=0 before this fix.
    [
      'N-2: the sub ternary is TRANSPOSED — both spellings present, one unreachable',
      good.replace(
        `var mapsAdoptSub = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', ''))
  ? readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', '')
  : readEnvironmentVariable('EXISTING_MAPS_SUB', '')`,
        `var mapsAdoptSub = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', ''))
  ? readEnvironmentVariable('EXISTING_MAPS_SUB', '')
  : readEnvironmentVariable('EXISTING_AZURE_MAPS_SUB', '')`,
      ),
      1,
    ],
    [
      'N-2: preference ORDER inverted — the legacy spelling wins over the canonical one',
      good.replace(
        `var mapsAdoptRg = !empty(readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', ''))
  ? readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', '')
  : readEnvironmentVariable('EXISTING_MAPS_RG', '')`,
        `var mapsAdoptRg = !empty(readEnvironmentVariable('EXISTING_MAPS_RG', ''))
  ? readEnvironmentVariable('EXISTING_MAPS_RG', '')
  : readEnvironmentVariable('EXISTING_AZURE_MAPS_RG', '')`,
      ),
      1,
    ],
    // ── #3956 N-3: the consoleParam assertion used to be behind `if (found)` ──
    [
      'N-3: the Console param DECLARATION is deleted from a file that must carry it',
      good.replace('param loomAzureMapsAccount = mapsAdoptName\n', ''),
      1,
    ],
  ];

  for (const [label, src, minFailures] of cases) {
    const got = checkOneBridge('control.bicepparam', src, BRIDGE);
    if (minFailures === 0 && got.length !== 0) {
      failures.push(`control "${label}" should be clean but reported: ${got.join(' | ')}`);
    }
    if (minFailures > 0 && got.length < minFailures) {
      failures.push(`control "${label}" should have been flagged and was not`);
    }
  }

  // sliceVarDeclaration must stop at the next declaration — otherwise every var
  // "contains" every spelling in the file and the role check is fail-open.
  const rgDecl = sliceVarDeclaration(good, 'mapsAdoptRg');
  if (rgDecl === null || rgDecl.includes('EXISTING_MAPS_SUB')) {
    failures.push('sliceVarDeclaration ran past the end of the declaration (role checks would be fail-open)');
  }
  if (sliceVarDeclaration(good, 'noSuchVar') !== null) {
    failures.push('sliceVarDeclaration returned a slice for a variable that is not declared');
  }

  // ── #3956 N-1: the DERIVED population must not be able to shrink silently ──
  // Drive the real filter and the real floor comparison over synthetic inputs.
  const EXPECT = ['a.bicepparam', 'b.bicepparam'];
  const withAdopt = "using '../main.bicep'\nparam adopt = {}\n";
  const indented = "using '../main.bicep'\n param adopt = {}\n"; // the ONE-SPACE evasion
  const full = collectAdoptParamsFilesFrom([
    { file: 'a.bicepparam', src: withAdopt },
    { file: 'b.bicepparam', src: withAdopt },
  ]).map((f) => f.file);
  if (full.length !== 2) {
    failures.push(`the adopt-population filter kept ${full.length} of 2 clean fixture files`);
  }
  if (checkAdoptPopulation(full, EXPECT, EXPECT).length !== 0) {
    failures.push('checkAdoptPopulation flagged a population that matches its floor exactly');
  }
  // b.bicepparam still EXISTS but its declaration is indented one space.
  const shrunk = collectAdoptParamsFilesFrom([
    { file: 'a.bicepparam', src: withAdopt },
    { file: 'b.bicepparam', src: indented },
  ]).map((f) => f.file);
  if (shrunk.length !== 1) {
    failures.push(
      `the one-space indent did not remove b.bicepparam from the derived population ` +
        `(kept ${shrunk.length}) — the N-1 control is not exercising the real evasion`,
    );
  }
  const shrunkFailures = checkAdoptPopulation(shrunk, EXPECT, EXPECT);
  if (shrunkFailures.length !== 1) {
    failures.push(
      `checkAdoptPopulation reported ${shrunkFailures.length} failures for a boundary that left ` +
        'the population while its file is still on disk, expected exactly 1',
    );
  } else if (!shrunkFailures[0].includes('still exists but NO LONGER matches')) {
    failures.push(
      'checkAdoptPopulation reported the wrong CAUSE for a file that is present but unmatched ' +
        `(deploy-integrity R7): ${shrunkFailures[0]}`,
    );
  }
  // …and a genuinely deleted file must give the OTHER diagnosis, not this one.
  const deletedFailures = checkAdoptPopulation(['a.bicepparam'], ['a.bicepparam'], EXPECT);
  if (deletedFailures.length !== 1 || !deletedFailures[0].includes('is gone from')) {
    failures.push(
      'checkAdoptPopulation did not distinguish a DELETED params file from one that merely ' +
        'stopped matching the filter — two different causes, and R7 forbids asserting either blind',
    );
  }

  // ── #3956 N-3: the orchestrator argument, population 7 rather than 2 ──
  const argOk = new Map([[REAL.consoleParam, REAL.orchestratorArg]]);
  if (checkBridgeOrchestratorArgs(argOk).length !== 0) {
    failures.push('checkBridgeOrchestratorArgs flagged the exact expression it pins');
  }
  if (checkBridgeOrchestratorArgs(new Map()).length !== 1) {
    failures.push('checkBridgeOrchestratorArgs did not flag a MISSING orchestrator argument');
  }
  const argReverted = new Map([[REAL.consoleParam, REAL.consoleParam]]);
  if (checkBridgeOrchestratorArgs(argReverted).length !== 1) {
    failures.push(
      'checkBridgeOrchestratorArgs did not flag the argument reverted to the bare param — the ' +
        'revert that drops the adopt-map preference on all 7 boundaries',
    );
  }
  return failures;
}

// ══════════════════════════════════════════════════════════════════════════════
// LAYER 6 (#3344 criterion 2) — A PRESENCE VERDICT READ OFF `.value` IS A LIE.
//
// #3344 measured a flag that had to be flipped in FOUR places before it reached
// the console, each layer swallowing it silently. Its second acceptance
// criterion is the measurement half of that finding, verbatim:
//
//     "Guard: list env NAMES, never just values, when asserting presence."
//
// WHY. `az containerapp show --query "…env[?name=='X'].value | [0]" -o tsv`
// prints the EMPTY STRING in two completely different situations:
//
//     the app has no `X` entry at all        -> [] -> null -> ""
//     the app has `X` and its value is ''    ->            -> ""
//
// and `cond ? value : ''` in bicep emits exactly the second shape — which is
// #3323, layer 4 of the original swallow. So a shell test of the form
// `if [ -z "$X" ]; then echo "the app carries no X"` asserts a cause it did not
// establish. That is deploy-integrity.md R7, and it is not hypothetical:
// .github/workflows/loom-brain-scan.yml prints
//
//     "az succeeded but <app> carries no LOOM_COSMOS_ENDPOINT env entry.
//      That is a mis-deployed console, not a missing setting"
//
// on an oracle that cannot tell those two apart. An operator sent to debug a
// "mis-deployed console" when the truth is "the deploy emitted it empty" is the
// R7 incident this repo already has on file.
//
// THE CORRECT SHAPE is to ask for the NAMES — `--query "…env[].name"`, or
// `env[?name=='X'].name` — which distinguishes absent from empty, and to read
// `.value` only once presence is settled.
//
// SCOPE, STATED. This layer polices the MEASUREMENT, not the wiring. A `.value`
// read whose result is compared against a specific expected value
// (`[ "$LIVE" = "$FUNC_URL" ]`) is NOT flagged: absent and empty both land in the
// "not what we set" branch, so the verdict is correct either way. Only an
// EMPTINESS test — `-z` / `-n` / `= ""` — is a presence verdict, and only that is
// reported.
// ══════════════════════════════════════════════════════════════════════════════

const WORKFLOWS_ROOT = path.join(REPO_ROOT, '.github', 'workflows');
const SHELL_SCRIPTS_ROOT = path.join(REPO_ROOT, 'scripts');

/** `env[?name=='NAME'].value` — the JMESPath shape that cannot see absence. */
const ENV_VALUE_QUERY_RE = /env\[\?name==\s*(?:'|")([A-Za-z_][A-Za-z0-9_]*)(?:'|")\s*\]\.value/g;
/** `env[].name` / `env[?name=='X'].name` — the shape that CAN. */
const ENV_NAME_QUERY_RE = /env\[([^\]]*)\]\.name\b/g;
/**
 * Does a NAME query in `win` actually settle the presence of `envName`?
 *
 * This predicate used to be `ENV_NAME_QUERY_RE.test(win)` — any name query at
 * all. That is not the same question. A `env[?name=='LOOM_OTHER'].name` sitting
 * two lines above a `LOOM_THIS` value read says nothing whatever about
 * LOOM_THIS, yet it credited LOOM_THIS to the NAME-guarded bucket and took it
 * out of the flagged one. Measured on 2026-09-06: stripping the companion name
 * query off gov-provision-trino's LOOM_MSAL_CLIENT_ID probe left the guard at
 * rc=0, because a neighbouring name query for a different variable stood in for
 * it. A third bucket credited by a regex that does not read WHICH variable is
 * the same "reads complete while a set goes unwatched" shape this layer exists
 * to refuse.
 *
 * A bare `env[]` (or `env[*]`) listing DOES settle any variable, because it
 * returns every name — the shell then greps for the one it cares about. Only
 * the filtered form has to match.
 *
 * @param {string} win shell text to search
 * @param {string|null} envName the env var whose presence is in question
 * @returns {boolean}
 */
export function settlesPresenceOf(win, envName) {
  for (const m of win.matchAll(ENV_NAME_QUERY_RE)) {
    const selector = m[1].trim();
    if (selector === '' || selector === '*') return true;
    const named = /^\?name==\s*(?:'|")([A-Za-z_][A-Za-z0-9_]*)(?:'|")$/.exec(selector);
    if (named && envName !== null && named[1] === envName) return true;
  }
  return false;
}
/**
 * The start of the next YAML step — where one read's window ends. Anchored at
 * the start of a LOGICAL line, so a step that follows a folded command is still
 * recognised as the boundary rather than being swallowed into the window.
 */
const YAML_STEP_BOUNDARY = /^\s{2,}-\s+(?:name|uses|id):/;
/**
 * The start of the next JOB — where a JOB-scoped variable's window ends.
 *
 * `$GITHUB_ENV` promotes to job scope, not file scope, so a widened window still
 * has to stop somewhere: a `[ -z "$LAKE" ]` in an unrelated job is a different
 * `LAKE`. Job keys sit at exactly two spaces under `jobs:`; a step key is at
 * four or more and a `run:` body deeper still, so once we are already inside a
 * job's steps an exact-two-space key is unambiguously the next job.
 */
const YAML_JOB_BOUNDARY = /^ {2}[A-Za-z_][A-Za-z0-9_-]*:\s*(?:#.*)?$/;
/** `>> "$GITHUB_ENV"` in every spelling — the promotion from STEP to JOB scope. */
const GITHUB_ENV_APPEND_RE = />>\s*"?\$\{?GITHUB_ENV\}?"?/;

/**
 * Does this window promote `name` out of STEP scope by appending it to
 * `$GITHUB_ENV`?
 *
 * THIS IS THE F1 DEFECT, and it is the defect this whole file exists to stop,
 * reproduced inside the fix for it. A read's window ended at the next YAML step,
 * which is correct for a variable that dies with its step — but `>> "$GITHUB_ENV"`
 * makes the variable live for EVERY LATER STEP IN THE JOB. So the set layer 6
 * EXAMINED was one step while the set it POLICED was the whole job, and the
 * examined set being smaller than the population is precisely N-1's shape.
 *
 * Two live sites classified CLEAN because of it, both Gov — which under
 * cloud-parity.md is not a Commercial-first tradeoff, it is an incomplete guard
 * blind exactly where the sovereign boundary needed it:
 *
 *   * gov-provision-trino.yml captures MSAL_CLIENT_ID at :175, exports it at
 *     :194, tests `[ -n "${MSAL_CLIENT_ID:-}" ]` at :389 — SIX STEPS later —
 *     and then prints "the live console has no LOOM_MSAL_CLIENT_ID, so
 *     loom-trino was deployed SEALED". That asserts a cause the oracle cannot
 *     establish (deploy-integrity R7) and it is a STRONGER instance than
 *     loom-brain-scan.yml:337, the example this layer was written for.
 *   * gov-provision-streaming-migrate.yml captures LAKE at :178, exports at
 *     :189, tests `[ -n "${LAKE:-}" ]` at :335, and silently skips the
 *     RisingWave sink's Storage Blob Data Contributor grant when the deploy
 *     emitted the account name as ''.
 *
 * Three spellings, all live in this tree:
 *
 *   echo "VAR=$X" >> "$GITHUB_ENV"                    — the redirect line itself
 *   { echo "A=$a"; echo "VAR=$X"; } >> "$GITHUB_ENV"  — a brace block ABOVE it
 *   cat >> "$GITHUB_ENV" <<EOF … VAR=… … EOF          — a heredoc BELOW it
 *
 * PRIOR ART CHECKED, and this is deliberately not an adoption gap. The shared
 * `_github-env-producers.mjs` table exists for a DIFFERENT question: NODE
 * scripts that append to `$GITHUB_ENV` via `appendFileSync`, which no shell-text
 * scanner can see. Its own docstring records that each consuming guard detects
 * the LITERAL shell form itself, and both siblings do
 * (check-bicepparam-env-reaches-deploy.mjs works line by line). This matcher
 * follows that convention and additionally spans the brace-block and heredoc
 * forms, which a per-line test cannot.
 *
 * RESIDUAL, stated rather than left to be rediscovered: a capture exported by a
 * NODE producer instead of by shell text would still read as step-scoped. No
 * such site exists in the census today — all 23 are shell captures from
 * `az containerapp show` — but if one lands, this is where it would hide, and
 * the fix is to consult GITHUB_ENV_PRODUCERS here.
 *
 * @param {string[]} lines logical lines of the step-scoped window
 * @param {string} name the tracked shell variable
 * @returns {boolean}
 */
function exportsToJobScope(lines, name) {
  const v = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `VAR=` as EMITTED TEXT, never as its own capture. Without the lookahead,
  // `MSAL_CLIENT_ID=$(az …)` sitting within a few lines of ANY `>> "$GITHUB_ENV"`
  // would read as its own export, every such variable would widen, and a guard
  // that cries wolf on correct sites is spent.
  const emits = new RegExp(`(?:^|[\\s"'{;(])${v}=(?!\\s*"?\\$\\()`);
  for (let i = 0; i < lines.length; i++) {
    if (!GITHUB_ENV_APPEND_RE.test(lines[i])) continue;
    let from = i;
    let to = i + 1;
    // A brace block puts the emission ABOVE the redirect: walk back, bounded,
    // to the line that opens it.
    if (/\}\s*>>/.test(lines[i])) {
      for (let j = i; j >= Math.max(0, i - 20); j--) {
        if (/(?:^|[\s;])\{(?:\s|$)/.test(lines[j])) {
          from = j;
          break;
        }
      }
    }
    // A heredoc puts it BELOW: the body runs to the terminator.
    const here = /<<-?\s*'?"?([A-Za-z_][A-Za-z0-9_]*)'?"?/.exec(lines[i]);
    if (here) {
      const end = new RegExp(`^\\s*${here[1]}\\s*$`);
      while (to < lines.length && to < i + 41 && !end.test(lines[to])) to++;
    }
    if (emits.test(lines.slice(from, to).join('\n'))) return true;
  }
  return false;
}

/**
 * Classify ONE `.value` query site. Pure, exported so the control and the tests
 * can drive it with synthetic shell text whose answers are known.
 *
 * @param {string} src full file text
 * @param {number} at index of the `env[?name==…].value` match
 * @returns {{variable: string|null, presenceTest: string|null, hasNameQuery: boolean,
 *            exportedToJobScope: boolean}}
 */
export function classifyEnvQuerySite(src, at) {
  // The captured shell variable: the nearest `VAR=$(` / `VAR="$(` at or before
  // the match. A `--query` can sit several lines below its assignment, so this
  // walks back rather than reading the current line.
  //
  // The `"?` is not cosmetic. Without it this matcher missed
  // scripts/csa-loom/openlineage-pool-setup.sh:126 — `EXISTING="$(az containerapp
  // show …)"` — and returned variable=null, which made the site unclassifiable
  // and therefore SILENTLY UNFLAGGED. That site happens to be a value-use, so the
  // verdict was right by luck; a `VAR="$(…)"` followed by `[ -z "$VAR" ]` would
  // have been a presence assertion this layer could never see. An examined set
  // smaller than the population is the defect this whole file exists to stop, so
  // an unresolvable variable is now reported (below) rather than dropped.
  //
  // CODEQL, do not "fix" this: `\$` here is inside a REGEX LITERAL, where
  // escaping the dollar is the correct way to match a literal `$` before `$(`.
  // The rule that flags it reads the pattern as a template literal. Verified
  // behaviourally rather than by argument — runEnvQueryControl() resolves
  // `ACCT`, `EXISTING` and `raw` from real fixtures and returns 0 failures.
  const assign = /([A-Za-z_][A-Za-z0-9_]*)=\s*"?\$\(/g;
  let variable = null;
  let m;
  while ((m = assign.exec(src)) !== null) {
    if (m.index > at) break;
    variable = m[1];
  }

  // The window in which a use of that variable still belongs to this read: up to
  // the next YAML step boundary, capped at 45 lines so a `.sh` file (which has no
  // step boundaries) cannot reach across an unrelated function.
  //
  // LOGICAL lines, not physical (#3420). This layer's corpus is
  // `.github/workflows/**` and `scripts/**/*.sh`, where an `az` invocation folds
  // across a trailing `\` as a matter of house style — and BOTH judgements below
  // need a SECOND token after the one that anchors them:
  //
  //   * the emptiness matcher keys on `-[zn]` and then requires `"$VAR"`, and
  //     `\s` does not match a backslash, so `[ -z \` + newline + `"$X" ]` reads
  //     as no presence test at all;
  //   * the alias walk is `^…=(.+)$`-anchored, so a physical reading truncates a
  //     folded right-hand side at the seam and the second hop never sees the
  //     variable the site actually tests.
  //
  // Both failures are SILENT — they subtract from the flagged count and the
  // census still prints a confident number. That is #3417's exact shape (eleven
  // live `|| echo` sites read as zero, every one on a continuation), which is
  // why `_logical-lines.mjs` exists and why check-guard-logical-lines.mjs makes
  // reading it the default for anything in this directory that judges shell.
  const after = readLogicalLines(src.slice(at)).map((l) => l.text);
  const capped = after.slice(0, 45).join('\n');
  // Index 0 is the tail of the line the `.value` match itself sits on; the
  // physical predicate this replaces required a preceding `\n` and so could not
  // match there either.
  let stepAt = -1;
  for (let i = 1; i < after.length; i++) {
    if (YAML_STEP_BOUNDARY.test(after[i])) {
      stepAt = i;
      break;
    }
  }
  const win = stepAt >= 0 && stepAt < 45 ? after.slice(0, stepAt).join('\n') : capped;
  const stepLines = stepAt >= 0 && stepAt < 45 ? after.slice(0, stepAt) : after.slice(0, 45);

  // The JOB-scoped window, used instead of the step-scoped one for any variable
  // that `>> "$GITHUB_ENV"` promoted out of its step (see exportsToJobScope).
  // Bounded at the next job key rather than end-of-file, because a `$GITHUB_ENV`
  // export does not cross jobs. A `.sh` file has no job key and so runs to the
  // end — correct, since a script a step invokes shares that step's job.
  let jobAt = -1;
  for (let i = 1; i < after.length; i++) {
    if (YAML_JOB_BOUNDARY.test(after[i])) {
      jobAt = i;
      break;
    }
  }
  const jobWin = (jobAt >= 0 ? after.slice(0, jobAt) : after).join('\n');

  // TRACKED VARIABLES: the capture, plus anything trivially derived from it
  // within the window. Two hops, because the real tree needs exactly that:
  // scripts/csa-loom/resolve-msal-client-id.sh captures into `raw`, launders it
  // with `CID="$(printf '%s' "$raw" | tr -d '\r')"`, and tests `[ -n "${CID:-}" ]`.
  // Testing only the capture would have called that site clean — a false
  // negative produced by looking at a smaller set than the code actually uses.
  const tracked = new Set(variable ? [variable] : []);
  for (let hop = 0; hop < 2; hop++) {
    const alias = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.+)$/gm;
    let a;
    while ((a = alias.exec(win)) !== null) {
      if (tracked.has(a[1])) continue;
      for (const t of tracked) {
        if (new RegExp(`\\$\\{?${t}(?![A-Za-z0-9_])`).test(a[2])) {
          tracked.add(a[1]);
          break;
        }
      }
    }
  }

  // Where this site's presence test may legitimately live. A capture that never
  // leaves its step is fully described by the step window; one appended to
  // `$GITHUB_ENV` is job-scoped and must be searched at job scope, or the guard
  // examines a smaller set than it polices. Alias derivation deliberately stays
  // step-scoped: widening it too would let an unrelated later assignment that
  // merely mentions `$VAR` drag a foreign emptiness test into this verdict.
  const exportedToJobScope = [...tracked].some((t) => exportsToJobScope(stepLines, t));
  const searchWin = exportedToJobScope ? jobWin : win;

  let presenceTest = null;
  for (const t of tracked) {
    const v = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // `(?![A-Za-z0-9_])` is load-bearing: without it `-z "$EXISTING"` matched
    // `[ -n "$EXISTING_CONF" ]` 23 lines away in
    // scripts/csa-loom/openlineage-pool-setup.sh and flagged a value-use site as
    // a presence verdict. A guard that cries wolf on a correct site is spent.
    const hit = new RegExp(
      `-[zn]\\s+"?\\$\\{${v}(?::-[^}]*)?\\}"?` +
        `|-[zn]\\s+"?\\$${v}(?![A-Za-z0-9_])"?` +
        `|"\\$\\{?${v}(?::-[^}]*)?\\}?"\\s*[=!]=?\\s*(?:""|'')` +
        `|(?:""|'')\\s*[=!]=?\\s*"\\$\\{?${v}(?::-[^}]*)?\\}?"`,
    ).exec(searchWin);
    if (hit) {
      presenceTest = hit[0];
      break;
    }
  }

  // The companion NAME query may sit on EITHER side of the `.value` read — the
  // natural way to write it is to settle presence first and read the value
  // second, which puts it BEFORE. Looking only forward would have called the
  // documented remedy a violation, so the backward window is not optional.
  // Folded for the same reason as the forward one: `env[].name` is itself part
  // of a `--query` argument that regularly lands on a continuation.
  const backFrom = Math.max(0, src.lastIndexOf('\n', at) - 1600);
  const beforeLines = readLogicalLines(src.slice(backFrom, at)).map((l) => l.text);
  let backAt = 0;
  for (let i = 1; i < beforeLines.length; i++) {
    if (YAML_STEP_BOUNDARY.test(beforeLines[i])) backAt = i;
  }
  const backWin = beforeLines.slice(backAt).join('\n');
  // Which variable this site is asking about — the NAME query that excuses it
  // has to be about the SAME one.
  const siteEnv = /^env\[\?name==\s*(?:'|")([A-Za-z_][A-Za-z0-9_]*)(?:'|")\s*\]\.value/.exec(
    src.slice(at),
  );
  const envName = siteEnv ? siteEnv[1] : null;
  return {
    variable,
    presenceTest,
    // Searched over the SAME window the presence test was: if this variable's
    // scope is the job, then so is the scope of the remedy that would excuse it.
    hasNameQuery: settlesPresenceOf(searchWin, envName) || settlesPresenceOf(backWin, envName),
    exportedToJobScope,
  };
}

/**
 * Every `env[?name=='…'].value` read across the workflows and shell scripts,
 * classified. The POPULATION is the whole census — including the sites that are
 * fine — because #3344 exists precisely because nothing could see these at all.
 *
 * @returns {{key: string, file: string, line: number, env: string, variable: string|null,
 *            presenceTest: string|null, hasNameQuery: boolean}[]}
 */
export function collectEnvValueQuerySites() {
  const files = [
    ...walk(WORKFLOWS_ROOT, ['.yml', '.yaml']),
    ...walk(SHELL_SCRIPTS_ROOT, ['.sh']),
  ].sort();
  const out = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(REPO_ROOT, f).split(path.sep).join('/');
    ENV_VALUE_QUERY_RE.lastIndex = 0;
    let m;
    while ((m = ENV_VALUE_QUERY_RE.exec(src)) !== null) {
      const line = src.slice(0, m.index).split('\n').length;
      out.push({
        key: `${rel}::${m[1]}`,
        file: rel,
        line,
        env: m[1],
        ...classifyEnvQuerySite(src, m.index),
      });
    }
  }
  return out;
}

/**
 * PRE-EXISTING PRESENCE-FROM-VALUE SITES — a shrinking ratchet, keyed
 * `<path>::<ENV_NAME>` (stable under line shifts) with the COUNT of sites, so a
 * second one in the same file for the same var is still caught.
 *
 * **IT IS NOW EMPTY, AND THAT IS THE POINT (#3344, 2026-09-07).** The 17 sites
 * enumerated here were converted: each asks `env[?name=='X'].name` BEFORE any
 * `-z`/`-n` test and the message that follows now names which of the three
 * states it observed — the binding is absent, the binding is present and empty,
 * or the query could not be answered. `.value` alone returns the same empty
 * string for all three, and a dozen of these sites asserted the first of them
 * as established fact (deploy-integrity R7). Two were load-bearing rather than
 * cosmetic: an empty LOOM_ADLS_ACCOUNT silently skipped the RisingWave sink's
 * Storage Blob Data Contributor grant with the explanation stranded in an inner
 * `else`, and an empty LOOM_MSAL_CLIENT_ID printed "the live console has no
 * LOOM_MSAL_CLIENT_ID" on the path that leaves loom-trino accepting no caller.
 *
 * The count was 15 until the window was corrected to job scope, and it was
 * never 15 in the tree — two Gov sites were being MISSED. That history is kept
 * because it is the argument for measuring the population before freezing a
 * number about it: the `stale` check below can never surface a site that was
 * never counted.
 *
 * KEEP IT EMPTY. An entry here is not a fix and never was; it is a record that
 * a site was left unfixed. The fix is to query `env[].name` for presence and
 * read `.value` only afterwards. If a genuinely un-fixable site ever appears,
 * it belongs in KNOWN_VALUE_ONLY_VALUE_USES with a written reason, not here.
 */
export const KNOWN_VALUE_ONLY_PRESENCE_TESTS = new Map([]);

/**
 * DECLARED VALUE-ONLY USES — the CEILING on the other half of the census.
 *
 * A site whose variable resolved but where no presence test was found used to
 * render CLEAN. That is absence of evidence reported as evidence of absence: the
 * classifier had not established that the value is only ever USED, it had merely
 * failed to find a test. Every one of these six was opened and read, and the
 * reason each is a genuine value-use is recorded per entry. A seventh lands RED
 * until someone reads it and declares it here, which is the difference between a
 * reviewed exemption and a silent pass.
 *
 * Together with KNOWN_VALUE_ONLY_PRESENCE_TESTS this accounts for the WHOLE
 * population. At 2026-09-07: 23 census sites = 6 declared value-uses here + 17
 * that now settle presence with a NAME query, and 0 left deriving presence from
 * a value. No site in this layer is silently clean any more.
 */
export const KNOWN_VALUE_ONLY_VALUE_USES = new Map([
  // `$CURRENT` is compared against `$CID`, a specific value — not emptiness.
  ['.github/workflows/csa-loom-post-deploy-bootstrap.yml::LOOM_UNITY_ENTRA_CLIENT_ID', 1],
  // `$LIVE_URL` is compared against `$FUNC_URL`.
  ['.github/workflows/csa-loom-post-deploy-bootstrap.yml::LOOM_POSTURE_FUNCTION_URL', 1],
  // `$CURRENT` is compared against the computed FQDN.
  ['.github/workflows/deploy-loom-sharing.yml::LOOM_SHARING_URL', 1],
  // `$AI_CONN` is forwarded as a value into the deployment; never tested.
  ['.github/workflows/gov-provision-dbt.yml::APPLICATIONINSIGHTS_CONNECTION_STRING', 1],
  ['.github/workflows/gov-provision-maps.yml::APPLICATIONINSIGHTS_CONNECTION_STRING', 1],
  // `$EXISTING` is dispatched on by `case`, not tested for emptiness.
  ['scripts/csa-loom/openlineage-pool-setup.sh::LOOM_OPENLINEAGE_POOL_PRINCIPALS', 1],
]);

/**
 * GROW-ONLY floor for the layer-6 CENSUS. Not the failure count — the size of
 * the population the layer examines. A refactor that moves every `az containerapp
 * show --query env[…]` behind a helper this scanner cannot see would take the
 * census to 0 and the layer would report a clean tree it never looked at.
 *
 * Pinned at the MEASURED census, not below it. At 20 against a live 23 there
 * were three sites of silent slack, and "a helper swallowed three of them" is
 * exactly the scenario this constant exists to catch.
 */
export const ENV_QUERY_CENSUS_FLOOR = 23;

/**
 * @returns {{failures: string[], census: number, flagged: number, valueUses: number,
 *            nameGuarded: number, stale: string[]}}
 */
export function computeEnvQueryPresence() {
  const sites = collectEnvValueQuerySites();
  const { failures, counted, countedValueUses } = classifyPresenceSites(sites);
  // BOTH ratchets must stay attached to reality: a key that no longer
  // corresponds to a site it describes is describing a tree that no longer
  // exists, and leaving it is how a stale ratchet turns into silent coverage.
  // The value-use ceiling needs this every bit as much as the presence one —
  // more so, since an entry there is an assertion that a site was READ.
  const stale = [
    ...[...KNOWN_VALUE_ONLY_PRESENCE_TESTS.keys()].filter((k) => !counted.has(k)),
    ...[...KNOWN_VALUE_ONLY_VALUE_USES.keys()].filter((k) => !countedValueUses.has(k)),
  ].sort();
  return {
    failures,
    census: sites.length,
    flagged: [...counted.values()].reduce((a, b) => a + b, 0),
    valueUses: [...countedValueUses.values()].reduce((a, b) => a + b, 0),
    // #3344 — THE THIRD BUCKET, and the one this layer exists to grow. A site
    // that settles presence with a NAME query is neither flagged nor a declared
    // value-use, so while the ratchet was full the accounting identity
    // `flagged + valueUses === census` happened to hold with this term at zero.
    // It is 17 now. Reporting it keeps "every site is in exactly one bucket" a
    // MEASUREMENT rather than a coincidence of the old population.
    nameGuarded: sites.filter((s) => s.hasNameQuery).length,
    stale,
  };
}

/**
 * The classification + ratchet comparison, split from the file scan so a test
 * can drive it with synthetic sites. The UNRESOLVED-capture branch in particular
 * has no live population once the assignment matcher is correct, and a branch
 * with no population and no test is a branch nobody can prove still works.
 *
 * @param {{key: string, file: string, line: number, env: string, variable: string|null,
 *          presenceTest: string|null, hasNameQuery: boolean,
 *          exportedToJobScope?: boolean}[]} sites
 * @param {Map<string, number>} ratchet presence-from-value allowance
 * @param {Map<string, number>} valueUses declared value-only allowance
 * @returns {{failures: string[], counted: Map<string, number>,
 *            countedValueUses: Map<string, number>}}
 */
export function classifyPresenceSites(
  sites,
  ratchet = KNOWN_VALUE_ONLY_PRESENCE_TESTS,
  valueUses = KNOWN_VALUE_ONLY_VALUE_USES,
) {
  const failures = [];
  const counted = new Map();
  const countedValueUses = new Map();
  for (const s of sites) {
    // FAIL CLOSED on a site whose captured variable could not be resolved: the
    // classifier cannot say whether it is a presence verdict, and "cannot say"
    // must never render as "clean" (deploy-integrity R7).
    if (s.variable === null) {
      failures.push(
        `${s.file}:${s.line} reads \`env[?name=='${s.env}'].value\` but classifyEnvQuerySite() ` +
          'could not resolve which shell variable captures it, so it cannot tell whether the ' +
          'result drives a presence verdict. That is an UNCLASSIFIED site, not a clean one. ' +
          'Widen the assignment matcher in classifyEnvQuerySite(). (#3344)',
      );
      continue;
    }
    // A companion NAME query in the same window settles presence properly, so
    // reading `.value` afterwards is fine.
    if (s.hasNameQuery) continue;
    if (s.presenceTest) {
      counted.set(s.key, (counted.get(s.key) || 0) + 1);
      continue;
    }
    // RESOLVED BUT NEVER TESTED. The classifier did not establish that this
    // value is only ever USED — it merely failed to find a test, which is a
    // different statement and used to render as CLEAN. That is the same
    // absence-of-evidence-as-evidence-of-absence that this layer condemns, so
    // the state is now COUNTED against a declared ceiling instead of skipped.
    countedValueUses.set(s.key, (countedValueUses.get(s.key) || 0) + 1);
  }
  for (const [key, n] of [...counted].sort()) {
    const allowed = ratchet.get(key) || 0;
    if (n <= allowed) continue;
    const s = sites.find((x) => x.key === key);
    failures.push(
      `${key} — ${n} site(s) derive a PRESENCE verdict from \`env[?name=='${s.env}'].value\` ` +
        `(the test is \`${s.presenceTest}\` on \`$${s.variable}\`, ${s.file}:${s.line}` +
        `${s.exportedToJobScope ? ', JOB-scoped via `>> "$GITHUB_ENV"`' : ''}), but the ` +
        `ratchet allows ${allowed}. That query returns the empty string BOTH when the app has no ` +
        `\`${s.env}\` entry AND when the deploy emitted it as '' — which is exactly what ` +
        "`cond ? value : ''` produces — so any message this branch prints asserts a cause it did " +
        'not establish (deploy-integrity R7). Fix: ask for the NAMES first ' +
        `(\`--query "properties.template.containers[0].env[].name"\` or \`env[?name=='${s.env}'].name\`), ` +
        'then read `.value`. Adding a key to KNOWN_VALUE_ONLY_PRESENCE_TESTS is NOT a fix. (#3344)',
    );
  }
  for (const [key, n] of [...countedValueUses].sort()) {
    const allowed = valueUses.get(key) || 0;
    if (n <= allowed) continue;
    const s = sites.find((x) => x.key === key);
    failures.push(
      `${key} — ${n} site(s) read \`env[?name=='${s.env}'].value\` into \`$${s.variable}\` ` +
        `(${s.file}:${s.line}` +
        `${s.exportedToJobScope ? ', JOB-scoped via `>> "$GITHUB_ENV"`' : ''}) and NO presence ` +
        `test was found anywhere in that variable's scope, but the declared ceiling is ` +
        `${allowed}. This is NOT a clean verdict — it is an unproven one. Either the value is ` +
        'genuinely only USED (compared against a specific value, dispatched on, forwarded into a ' +
        'deployment), in which case read it and declare it in KNOWN_VALUE_ONLY_VALUE_USES with ' +
        'the reason; or it IS tested somewhere classifyEnvQuerySite() cannot see, in which case ' +
        'the window is too narrow and THAT is the bug — the job-scope widening exists because ' +
        'exactly this shape hid two live Gov sites behind a step boundary. (#3344)',
    );
  }
  return { failures, counted, countedValueUses };
}

/**
 * EMBEDDED CONTROL for layer 6. Drives the real classifier over synthetic shell
 * text with known answers, so the layer cannot report a clean tree because its
 * matcher broke.
 *
 * THE `\${…}` ESCAPES BELOW ARE LOAD-BEARING — DO NOT REMOVE THEM.
 *
 * Every fixture in this function is a TEMPLATE LITERAL holding literal shell
 * text. `\${ACCT:-}` must reach the classifier as the six characters `${ACCT:-}`,
 * so the backslash suppresses JS interpolation. CodeQL flags these as
 * "unnecessary escapes"; deleting them is not a no-op and not a style fix — it
 * is a SyntaxError, because `${ACCT:-}` is not a valid JS expression. The same
 * applies to the fixtures in scripts/ci/__tests__/env-sync-population.test.mjs.
 * If the finding is noisy, dismiss it with this reason; do not edit the code.
 *
 * @returns {string[]}
 */
export function runEnvQueryControl() {
  const failures = [];
  const at = (src) => {
    ENV_VALUE_QUERY_RE.lastIndex = 0;
    const m = ENV_VALUE_QUERY_RE.exec(src);
    return m ? m.index : -1;
  };

  const BAD = `          ACCT=$(az containerapp show -n "$APP" -g "$RG" \\
            --query "properties.template.containers[0].env[?name=='LOOM_ADLS_ACCOUNT'].value | [0]" -o tsv)
          if [ -z "\${ACCT:-}" ]; then echo "the app carries no LOOM_ADLS_ACCOUNT"; exit 0; fi
`;
  const bad = classifyEnvQuerySite(BAD, at(BAD));
  if (bad.variable !== 'ACCT') failures.push(`control: read the variable as ${JSON.stringify(bad.variable)}, expected ACCT`);
  if (!bad.presenceTest) failures.push('control: an `-z` emptiness test on the captured variable was NOT recognised as a presence verdict');
  if (bad.hasNameQuery) failures.push('control: reported a companion NAME query where there is none');

  // Comparing against a SPECIFIC expected value is correct and must NOT flag.
  const OK_COMPARE = `          LIVE=$(az containerapp show -g "$RG" -n loom-console \\
            --query "properties.template.containers[0].env[?name=='LOOM_POSTURE_FUNCTION_URL'].value | [0]" -o tsv)
          if [ "$LIVE" = "$FUNC_URL" ]; then echo ok; else echo "::warning::read-back was '$LIVE'"; fi
`;
  const okc = classifyEnvQuerySite(OK_COMPARE, at(OK_COMPARE));
  if (okc.presenceTest) {
    failures.push(`control: a comparison against a specific expected value was WRONGLY read as a presence verdict (${okc.presenceTest})`);
  }

  // Settling presence off the NAMES first is the documented remedy and must clear.
  const OK_NAMES = `          NAMES=$(az containerapp show -n "$APP" -g "$RG" --query "properties.template.containers[0].env[].name" -o tsv)
          VAL=$(az containerapp show -n "$APP" -g "$RG" \\
            --query "properties.template.containers[0].env[?name=='LOOM_ADLS_ACCOUNT'].value | [0]" -o tsv)
          if [ -z "$VAL" ]; then echo "emitted empty (it IS present: $NAMES)"; fi
`;
  const okn = classifyEnvQuerySite(OK_NAMES, at(OK_NAMES));
  if (!okn.presenceTest) failures.push('control: lost the emptiness test in the has-NAME-query fixture');
  if (!okn.hasNameQuery) failures.push('control: did NOT see the companion `env[].name` query that makes a `.value` read sound');

  // A name query for a DIFFERENT variable settles nothing about this one. This
  // control exists because the predicate originally asked "is there a name query
  // nearby", and a neighbour's probe silently excused a real presence-from-value
  // site (measured against gov-provision-trino, 2026-09-06).
  const FOREIGN_NAME = `          OTHER=$(az containerapp show -n "$APP" -g "$RG" \\
            --query "properties.template.containers[0].env[?name=='LOOM_UAMI_CLIENT_ID'].name | [0]" -o tsv)
          ACCT=$(az containerapp show -n "$APP" -g "$RG" \\
            --query "properties.template.containers[0].env[?name=='LOOM_ADLS_ACCOUNT'].value | [0]" -o tsv)
          if [ -z "$ACCT" ]; then echo "the app carries no LOOM_ADLS_ACCOUNT"; exit 1; fi
`;
  const foreign = classifyEnvQuerySite(FOREIGN_NAME, at(FOREIGN_NAME));
  if (!foreign.presenceTest) failures.push('control: lost the emptiness test in the foreign-NAME-query fixture');
  if (foreign.hasNameQuery) {
    failures.push(
      'control: a NAME query for a DIFFERENT variable was accepted as settling this one — the third bucket is being credited by a regex that does not read which variable it matched',
    );
  }
  if (!settlesPresenceOf("env[?name=='LOOM_ADLS_ACCOUNT'].name", 'LOOM_ADLS_ACCOUNT')) {
    failures.push('control: the matching NAME query was not accepted');
  }
  if (settlesPresenceOf("env[?name=='LOOM_ADLS_ACCOUNT'].name", 'LOOM_OTHER')) {
    failures.push('control: settlesPresenceOf ignored the variable it was asked about');
  }
  if (!settlesPresenceOf('env[].name', 'LOOM_ANYTHING')) {
    failures.push('control: a bare `env[].name` listing must settle any variable — it returns every name');
  }

  // The QUOTED assignment form. Missing it returned variable=null, which made a
  // site unclassifiable and therefore silently unflagged.
  const QUOTED = `  EXISTING="$(az containerapp show --name "$APP" \\
    --query "properties.template.containers[0].env[?name=='LOOM_OPENLINEAGE_POOL_PRINCIPALS'].value | [0]" -o tsv)"
  if [ -z "$EXISTING" ]; then echo "absent"; fi
`;
  const q = classifyEnvQuerySite(QUOTED, at(QUOTED));
  if (q.variable !== 'EXISTING') {
    failures.push(`control: a \`VAR="$(…)"\` assignment resolved to ${JSON.stringify(q.variable)}, expected EXISTING`);
  }
  if (!q.presenceTest) failures.push('control: a presence verdict on a QUOTED-assignment capture was not flagged');

  // A LAUNDERED capture: the test is on a variable DERIVED from the capture.
  // scripts/csa-loom/resolve-msal-client-id.sh does exactly this, and testing
  // only the capture called it clean.
  const ALIASED = `raw="$(az containerapp show -n "$APP" -g "$RG" \\
  --query "properties.template.containers[0].env[?name=='LOOM_MSAL_CLIENT_ID'].value | [0]" -o tsv)"
CID="$(printf '%s' "$raw" | tr -d '\\r')"
if [ -n "\${CID:-}" ]; then echo "resolved"; fi
`;
  if (!classifyEnvQuerySite(ALIASED, at(ALIASED)).presenceTest) {
    failures.push(
      'control: a presence verdict tested on a variable DERIVED from the capture was not seen — ' +
        'the classifier is looking at a smaller set of variables than the code uses',
    );
  }

  // WORD BOUNDARY. `-n "$EXISTING_CONF"` must NOT satisfy a test for `$EXISTING`;
  // without the anchor it did, and flagged a correct value-use site.
  const PREFIX = `  EXISTING="$(az containerapp show \\
    --query "properties.template.containers[0].env[?name=='LOOM_OPENLINEAGE_POOL_PRINCIPALS'].value | [0]" -o tsv)"
  case ",\${EXISTING}," in *) MERGED="\${EXISTING:+\${EXISTING},}x" ;; esac
  EXISTING_CONF="$(az synapse spark pool show --query x -o tsv)"
  [ -n "$EXISTING_CONF" ] && printf '%s' "$EXISTING_CONF"
`;
  const pfx = classifyEnvQuerySite(PREFIX, at(PREFIX));
  if (pfx.presenceTest) {
    failures.push(
      `control: \`-n "$EXISTING_CONF"\` was matched as a presence test for \`$EXISTING\` ` +
        `(${pfx.presenceTest}) — the variable name is not anchored, so unrelated longer names ` +
        'produce false positives',
    );
  }

  // `-n` and `= ""` are the same verdict in different spellings.
  for (const [label, test] of [
    ['-n', 'if [ -n "$CID" ]; then echo yes; fi'],
    ['= ""', 'if [ "$CID" = "" ]; then echo no; fi'],
    ['!= ""', 'if [ "$CID" != "" ]; then echo yes; fi'],
  ]) {
    const SRC = `          CID=$(az containerapp show --query "env[?name=='LOOM_MSAL_CLIENT_ID'].value | [0]" -o tsv)\n          ${test}\n`;
    if (!classifyEnvQuerySite(SRC, at(SRC)).presenceTest) {
      failures.push(`control: the \`${label}\` spelling of a presence verdict was not recognised`);
    }
  }

  // ── JOB SCOPE (F1) ──────────────────────────────────────────────────────────
  // `>> "$GITHUB_ENV"` promotes a capture out of its step. A step-scoped window
  // classified gov-provision-trino.yml::LOOM_MSAL_CLIENT_ID CLEAN while the
  // workflow tested it six steps later and printed a cause it had not
  // established. All three export spellings are exercised, and — just as
  // importantly — the three shapes that must NOT widen, because a window that
  // grows unconditionally would flag correct sites and a guard that cries wolf
  // is spent.
  const jobScoped = (exportLines) => `      - name: capture
        run: |
          MSAL=$(az containerapp show -n "$APP" -g "$RG" \\
            --query "properties.template.containers[0].env[?name=='LOOM_MSAL_CLIENT_ID'].value | [0]" -o tsv)
${exportLines}
      - name: an unrelated step
        run: echo hello

      - name: six steps later
        run: |
          if [ -n "\${MSAL:-}" ]; then echo pinned; else echo "the live console has no LOOM_MSAL_CLIENT_ID"; fi
`;
  for (const [label, exportLines] of [
    ['brace-block', '          { echo "OTHER=1"; echo "MSAL=\${MSAL:-}"; } >> "$GITHUB_ENV"\n'],
    ['same-line echo', '          echo "MSAL=$MSAL" >> "$GITHUB_ENV"\n'],
    ['heredoc', '          cat >> "$GITHUB_ENV" <<EOF\n          MSAL=$MSAL\n          EOF\n'],
  ]) {
    const SRC = jobScoped(exportLines);
    const r = classifyEnvQuerySite(SRC, at(SRC));
    if (!r.exportedToJobScope) {
      failures.push(
        `control: the ${label} form of \`>> "$GITHUB_ENV"\` was not recognised as promoting the ` +
          'capture to JOB scope, so its window still ends at the next step',
      );
    }
    if (!r.presenceTest) {
      failures.push(
        `control: a presence verdict on a JOB-scoped variable (${label} export) tested SIX STEPS ` +
          'after the capture was not seen — the examined window is smaller than the scope it ' +
          'polices, which is the #3956 N-1 defect reproduced inside layer 6',
      );
    }
  }

  // NOT exported: the identical text minus the redirect. The later-step test
  // must stay invisible, proving the widening is keyed to the EXPORT and is not
  // merely a bigger window applied to everything.
  const NOEXPORT = jobScoped('          echo "MSAL is local to this step"\n');
  const nx = classifyEnvQuerySite(NOEXPORT, at(NOEXPORT));
  if (nx.exportedToJobScope || nx.presenceTest) {
    failures.push(
      `control: a capture that never reaches \`$GITHUB_ENV\` was widened anyway ` +
        `(exported=${nx.exportedToJobScope}, test=${JSON.stringify(nx.presenceTest)}) — the ` +
        'window grew unconditionally instead of following the variable',
    );
  }

  // Exported, but the test is in the NEXT JOB. `$GITHUB_ENV` does not cross
  // jobs, so that `$MSAL` is a different variable and must not be attributed.
  const NEXTJOB = `      - name: capture
        run: |
          MSAL=$(az containerapp show \\
            --query "properties.template.containers[0].env[?name=='LOOM_MSAL_CLIENT_ID'].value | [0]" -o tsv)
          echo "MSAL=$MSAL" >> "$GITHUB_ENV"

  second-job:
    runs-on: ubuntu-latest
    steps:
      - name: unrelated job
        run: |
          if [ -z "\${MSAL:-}" ]; then echo "not this one"; fi
`;
  const nj = classifyEnvQuerySite(NEXTJOB, at(NEXTJOB));
  if (nj.presenceTest) {
    failures.push(
      `control: a test in the NEXT JOB was attributed to a \`$GITHUB_ENV\` export from this one ` +
        `(${nj.presenceTest}) — the widened window does not stop at the job boundary`,
    );
  }

  // A capture sitting next to an export of a DIFFERENT variable must not widen:
  // without the `(?!\\s*"?\\$\\()` lookahead, `AI_CONN=$(az …)` reads as its own
  // export and every capture near any redirect would widen.
  const OTHERVAR = `      - name: capture
        run: |
          AI_CONN=$(az containerapp show \\
            --query "properties.template.containers[0].env[?name=='APPLICATIONINSIGHTS_CONNECTION_STRING'].value | [0]" -o tsv)
          echo "SOMETHING_ELSE=1" >> "$GITHUB_ENV"

      - name: later
        run: |
          if [ -z "\${AI_CONN:-}" ]; then echo "not visible from the capture's step"; fi
`;
  const ov = classifyEnvQuerySite(OTHERVAR, at(OTHERVAR));
  if (ov.exportedToJobScope || ov.presenceTest) {
    failures.push(
      `control: a capture adjacent to an export of a DIFFERENT variable was treated as exported ` +
        `(exported=${ov.exportedToJobScope}, test=${JSON.stringify(ov.presenceTest)})`,
    );
  }

  // ── VALUE-USE CEILING (F1, fail closed) ─────────────────────────────────────
  // A resolved variable with no presence test anywhere in its scope is an
  // UNPROVEN verdict, not a clean one. It must be counted against a declared
  // ceiling; rendering it clean is absence of evidence reported as evidence of
  // absence.
  const site = (over) => ({
    key: 'wf.yml::LOOM_X',
    file: 'wf.yml',
    line: 1,
    env: 'LOOM_X',
    variable: 'X',
    presenceTest: null,
    hasNameQuery: false,
    exportedToJobScope: false,
    ...over,
  });
  const undeclared = classifyPresenceSites([site({})], new Map(), new Map());
  if (undeclared.failures.length !== 1) {
    failures.push(
      `control: a resolved-but-never-tested site produced ${undeclared.failures.length} failures ` +
        'against an empty ceiling, expected 1 — "cannot say" is rendering as "clean"',
    );
  }
  const declared = classifyPresenceSites([site({})], new Map(), new Map([['wf.yml::LOOM_X', 1]]));
  if (declared.failures.length !== 0) {
    failures.push('control: a DECLARED value-only use was flagged despite its ceiling entry');
  }
  const twice = classifyPresenceSites(
    [site({}), site({})],
    new Map(),
    new Map([['wf.yml::LOOM_X', 1]]),
  );
  if (twice.failures.length !== 1) {
    failures.push(
      'control: a SECOND value-only site under a ceiling of 1 was not flagged — the ceiling ' +
        'counts keys rather than sites',
    );
  }
  return failures;
}

function main() {
  const { reads, emitted, missing } = computeMissing();
  console.log(`[env-sync] LOOM_* read by console:   ${reads.size}`);
  console.log(`[env-sync] LOOM_* emitted by bicep:   ${emitted.size}`);
  console.log(`[env-sync] read-but-not-emitted (unallowlisted): ${missing.length}`);

  // #3012 — PER-APP DELIVERY. `emitted` above only proves the NAME appears in
  // bicep somewhere; this proves the CONSOLE APP receives it.
  const { delivered, undelivered } = computeUndelivered();
  console.log(`[env-sync] LOOM_* delivered to loom-console: ${delivered.size}`);
  // SELF-CHECK: the console app carries hundreds of env entries. A tiny set means
  // the extraction broke (renamed app, restructured env) and this check is
  // measuring nothing — the failure mode every guard in this repo has had.
  if (delivered.size < 100) {
    console.error(
      `::error::check-env-sync resolved only ${delivered.size} env vars on the ` +
        'loom-console app. That is far too few — the apps[] entry or its env block ' +
        'has been restructured and collectConsoleDelivered() is no longer reading it. ' +
        'Fix the extraction; do not let this check pass on nothing.',
    );
    process.exit(1);
  }
  if (missing.length) {
    console.error('\n[env-sync] FAIL — these LOOM_* vars are read by the console but neither');
    console.error('emitted by platform/fiab/bicep nor allowlisted in scripts/ci/check-env-sync.mjs:');
    for (const n of missing) console.error(`  - ${n}`);
    console.error('\nFix: add the var to the console app env array in');
    console.error('platform/fiab/bicep/modules/admin-plane/main.bicep (or the owning module),');
    console.error('OR, if it is genuinely runtime-only/derived/opt-in, add it to the');
    console.error('ALLOWLIST in scripts/ci/check-env-sync.mjs with a one-line reason.');
    process.exit(1);
  }
  if (undelivered.length) {
    console.error('\n[env-sync] FAIL — these LOOM_* vars are READ by the console but the');
    console.error('deploy never sets them ON THE loom-console APP. They may be referenced in');
    console.error('bicep (so the older name-anywhere check passes) while being delivered to a');
    console.error('DIFFERENT container app — which leaves them UNSET in the console process:');
    for (const n of undelivered) console.error(`  - ${n}`);
    console.error('\nFix: add the var to the loom-console `env` array in');
    console.error('platform/fiab/bicep/modules/admin-plane/main.bicep (or to the shared env in');
    console.error('app-deployments.bicep if every app needs it). Adding it to KNOWN_UNDELIVERED');
    console.error('is NOT a fix — that set is a shrinking ratchet of pre-existing debt.');
    process.exit(1);
  }

  // #3370/#3371/#3372 — LAYER 3: delivered, but the value is always ''.
  // The control runs FIRST and unconditionally: if the classifier is broken,
  // a clean report from it means nothing and must not be printed as a pass.
  const controlFailures = runInertControl();
  if (controlFailures.length) {
    console.error(
      '\n::error::check-env-sync LAYER-3 CONTROL FAILED — the always-empty classifier no ' +
        'longer behaves on inputs with known answers, so its verdict on the real tree is ' +
        'worthless. Fix the classifier; do not let this check pass on a broken matcher.',
    );
    for (const f of controlFailures) console.error(`  - ${f}`);
    process.exit(1);
  }

  const {
    total: envEntryCount,
    inert,
    exprs: consoleEnvExprs,
    emptyDefaults: emptyDefaultParams,
    passed: passedParamNames,
  } = computeInert();
  console.log(`[env-sync] LOOM_* env entries parsed on loom-console: ${envEntryCount}`);
  console.log(`[env-sync] always-empty (unratcheted): ${inert.length}`);
  // SELF-CHECK: same reasoning as the delivered<100 check above. If the entry
  // parser suddenly resolves a handful of entries, it has drifted off the env
  // block and this layer is measuring nothing.
  if (envEntryCount < 100) {
    console.error(
      `::error::check-env-sync parsed only ${envEntryCount} console env entries for the ` +
        'always-empty check. That is far too few — parseEnvEntries() has drifted off the ' +
        'env block. Fix the extraction; do not let this check pass on nothing.',
    );
    process.exit(1);
  }
  // SELF-CHECK: the ratchet must stay attached to reality. If a name in
  // KNOWN_INERT / UNTRIAGED_INERT is no longer even present in the console env
  // block, the set is describing a tree that no longer exists — which is how a
  // stale ratchet turns into silent coverage. Fixing a var means DELETING its
  // entry here.
  const presentNames = new Set(consoleEnvExprs.keys());
  const ratcheted = [...KNOWN_INERT.keys(), ...UNTRIAGED_INERT];
  const staleRatchet = ratcheted.filter((n) => !presentNames.has(n));
  if (staleRatchet.length) {
    console.error(
      '\n::error::check-env-sync ratcheted names that are no longer emitted on the console ' +
        'app at all. Either they were fixed (delete the entry — the ratchet must shrink) or ' +
        'the emission moved and this set is now describing nothing:',
    );
    for (const n of staleRatchet) console.error(`  - ${n}`);
    process.exit(1);
  }
  // SELF-CHECK: the ratchet must also still be DOING something. Every ratcheted
  // name is there because the classifier flags it; if the classifier stopped
  // flagging ALL of them while they are still emitted, it has gone blind and
  // the `inert.length === 0` result below would be a false pass — the exact
  // "gate that measures nothing" failure this repo keeps re-finding.
  const stillFlagged = ratcheted.filter((n) => {
    const expr = consoleEnvExprs.get(n);
    if (expr === null || expr === undefined) return false;
    if (isAllowlisted(n)) return false;
    if (isAlwaysEmptyLiteral(expr)) return true;
    return isBareIdentifier(expr) && emptyDefaultParams.has(expr) && !passedParamNames.has(expr);
  });
  if (ratcheted.length > 0 && stillFlagged.length === 0) {
    console.error(
      '\n::error::check-env-sync LAYER 3 flags NONE of its own ratcheted names, all of which ' +
        'are still emitted. The classifier has gone blind and a clean result here means ' +
        'nothing. Fix it; do not let this check pass on a matcher that detects nothing.',
    );
    process.exit(1);
  }
  if (inert.length) {
    console.error('\n[env-sync] FAIL — these LOOM_* vars ARE delivered to the loom-console app,');
    console.error('but their value can only ever be the empty string, on every boundary and');
    console.error('every topology. The console receives the entry and reads nothing, so the');
    console.error('terminal state is an operator setting the value by hand — the violation');
    console.error('auto-bind-by-default.md §5 names exactly ("the value must be produced by');
    console.error('the deploy"):');
    for (const { name, why } of inert) console.error(`  - ${name}: ${why}`);
    console.error('\nFix: make the deploy produce the value — invoke the module that owns the');
    console.error('resource and emit the var from its output (see the loomDirectLake /');
    console.error('weavePg wiring in admin-plane/main.bicep for the two worked examples).');
    console.error('Adding a name to KNOWN_INERT is NOT a fix; that set is a shrinking ratchet.');
    process.exit(1);
  }

  // #3433/#3446 — LAYERS 4 AND 5. Layer 3 asks whether a delivered var can only
  // ever be ''. These two ask whether the fixes that ANSWERED that question are
  // still in force with their values intact. Both controls run FIRST and
  // unconditionally, for the same reason the layer-3 control does.
  const bindingControl = runTriagedBindingControl();
  const bridgeControl = runParamsBridgeControl();
  if (bindingControl.length || bridgeControl.length) {
    console.error(
      '\n::error::check-env-sync LAYER-4/5 CONTROL FAILED — the binding extractors no longer ' +
        'behave on inputs with known answers, so their verdict on the real tree is worthless. ' +
        'Fix them; do not let this check pass on a broken matcher.',
    );
    for (const f of [...bindingControl, ...bridgeControl]) console.error(`  - ${f}`);
    process.exit(1);
  }

  const { failures: bindingFailures, checked: bindingCount, args: adminPlaneArgs } =
    computeTriagedBindings();
  console.log(`[env-sync] arguments passed to \`module adminPlane\`: ${adminPlaneArgs.size}`);
  console.log(`[env-sync] triaged bindings asserted (value, not presence): ${bindingCount}`);
  // SELF-CHECK / GROW-ONLY RATCHET. Emptying or shrinking the registry is the
  // one move that defeats every assertion below at once, so it fails here
  // rather than passing quietly on nothing.
  if (bindingCount < TRIAGED_BINDINGS_FLOOR) {
    console.error(
      `::error::check-env-sync TRIAGED_INERT_BINDINGS holds ${bindingCount} entries but the ` +
        `grow-only floor is ${TRIAGED_BINDINGS_FLOOR}. An entry was removed. If that is ` +
        'genuinely intended, lower TRIAGED_BINDINGS_FLOOR in the same diff and say why; ' +
        'do not let the value assertions pass on an empty registry.',
    );
    process.exit(1);
  }
  if (bindingFailures.length) {
    console.error('\n[env-sync] FAIL — a var that was TRIAGED OUT of the always-empty ratchet no');
    console.error('longer carries the binding that triaged it. Deleting the ratchet entry proves');
    console.error('only that the name is passed; these assertions pin the VALUE, in the source');
    console.error('AND in the compiled ARM artifact that actually deploys:');
    for (const f of bindingFailures) console.error(`  - ${f}`);
    console.error('\nFix: restore the binding. If the value genuinely has to change, change it in');
    console.error('TRIAGED_INERT_BINDINGS in the same diff, with the reason — never silently.');
    process.exit(1);
  }

  const { failures: bridgeFailures, files: bridgeFiles, bridges, onDisk: paramsOnDisk } =
    computeParamsEnvBridges();
  console.log(
    `[env-sync] params files carrying \`param adopt =\`: ${bridgeFiles} of ${paramsOnDisk} on disk ` +
      `(floor ${EXPECTED_ADOPT_PARAMS_FILES.length})`,
  );
  console.log(`[env-sync] BYO env bridges asserted per file: ${bridges}`);
  // SELF-CHECK: same fail-closed reasoning as the two above. A derived
  // population that collapses to zero is a guard that passes on nothing.
  //
  // `bridgeFiles === 0` was the ONLY floor until #3956, and it is the weakest one
  // available: 7 -> 1 passed. checkAdoptPopulation() (folded into bridgeFailures
  // above) is the real floor — it names the boundary that left. This stays as the
  // catastrophic case, because a zero population would also make that comparison
  // report seven separate failures with no headline.
  if (bridgeFiles === 0 || bridges === 0) {
    console.error(
      `::error::check-env-sync resolved ${bridgeFiles} params files and ${bridges} bridges. ` +
        'The BYO-bridge layer is measuring nothing — either params/ moved or ' +
        'PARAMS_ENV_BRIDGES was emptied. Fix it; do not let this check pass on an empty set.',
    );
    process.exit(1);
  }
  if (bridgeFiles < EXPECTED_ADOPT_PARAMS_FILES.length) {
    console.error(
      `::error::check-env-sync's BYO-bridge population is ${bridgeFiles}, below the grow-only ` +
        `floor of ${EXPECTED_ADOPT_PARAMS_FILES.length}. A boundary left the examined set. The ` +
        'per-file failures below name which one (#3956 N-1).',
    );
  }
  if (bridgeFailures.length) {
    console.error('\n[env-sync] FAIL — a boundary\'s params file does not read every BYO env-var');
    console.error('spelling Loom\'s own producers advertise, or its adopt entry bypasses the');
    console.error('bridge. An operator on that boundary sets the variable and is silently');
    console.error('ignored — and because check-adoption-catalog-sync compares only against');
    console.error('commercial-full.bicepparam, nothing else in CI can see it:');
    for (const f of bridgeFailures) console.error(`  - ${f}`);
    console.error('\nFix: restore the bridge in the named file. cloud-parity.md — the same');
    console.error('capability on every boundary — makes a per-boundary revert a defect, not');
    console.error('a Commercial-first tradeoff.');
    process.exit(1);
  }

  // #3344 criterion 2 — LAYER 6. The control runs FIRST and unconditionally, for
  // the same reason the layer-3/4/5 controls do.
  const envQueryControl = runEnvQueryControl();
  if (envQueryControl.length) {
    console.error(
      '\n::error::check-env-sync LAYER-6 CONTROL FAILED — the presence-verdict classifier no ' +
        'longer behaves on shell fixtures with known answers, so its census of the real tree is ' +
        'worthless. Fix it; do not let this check pass on a broken matcher.',
    );
    for (const f of envQueryControl) console.error(`  - ${f}`);
    process.exit(1);
  }

  const {
    failures: envQueryFailures,
    census: envQueryCensus,
    flagged: envQueryFlagged,
    valueUses: envQueryValueUses,
    nameGuarded: envQueryNameGuarded,
    stale: envQueryStale,
  } = computeEnvQueryPresence();
  const envQuerySum = envQueryFlagged + envQueryValueUses;
  console.log(`[env-sync] \`env[?name==…].value\` sites scanned: ${envQueryCensus}`);
  console.log(
    `[env-sync] of those, deriving PRESENCE from a value: ${envQueryFlagged} ` +
      `(ratcheted ${[...KNOWN_VALUE_ONLY_PRESENCE_TESTS.values()].reduce((a, b) => a + b, 0)})`,
  );
  // The accounting is printed WHOLE, because a partial one reads as complete.
  // `deriving PRESENCE: 15` looked like the finished sum while the true figure
  // was 17 and two Gov sites were in neither column — so every site is now in
  // exactly one bucket and the residual is named rather than left implicit.
  console.log(
    `[env-sync] declared VALUE-ONLY uses: ${envQueryValueUses} ` +
      `(ceiling ${[...KNOWN_VALUE_ONLY_VALUE_USES.values()].reduce((a, b) => a + b, 0)}); ` +
      `settled by a companion NAME query: ${envQueryNameGuarded}`,
  );
  // …and the three buckets are ASSERTED to sum, not printed and hoped over
  // (#3344). While the presence ratchet was full this identity held with the
  // NAME-query term at zero, so it proved nothing about the term that has since
  // grown to hold most of the census. A site in no bucket is a site nobody is
  // looking at, which is the state the whole layer exists to refuse.
  if (envQueryFlagged + envQueryValueUses + envQueryNameGuarded !== envQueryCensus) {
    console.error(
      `\n::error::check-env-sync's layer-6 accounting does not add up: ${envQueryCensus} census ` +
        `site(s), but ${envQueryFlagged} presence-from-value + ${envQueryValueUses} declared ` +
        `value-only + ${envQueryNameGuarded} NAME-guarded = ` +
        `${envQueryFlagged + envQueryValueUses + envQueryNameGuarded}. The residual is the set ` +
        'nobody is looking at, and a printed accounting that does not sum reads as complete ' +
        'exactly the way the 15-of-17 one did.',
    );
    process.exit(1);
  }
  // SELF-CHECK: a census that collapses is a layer reporting on a tree it never
  // read — the same failure shape as `delivered.size < 100` above.
  if (envQueryCensus < ENV_QUERY_CENSUS_FLOOR) {
    console.error(
      `::error::check-env-sync scanned only ${envQueryCensus} \`env[?name==…].value\` sites, ` +
        `below the floor of ${ENV_QUERY_CENSUS_FLOOR}. Either the workflows genuinely stopped ` +
        'reading container-app env this way — in which case lower the floor in the same diff — ' +
        'or collectEnvValueQuerySites() has drifted off them and layer 6 is measuring nothing.',
    );
    process.exit(1);
  }
  if (envQueryStale.length) {
    console.error(
      '\n::error::check-env-sync has ratchet entries — presence-from-value or declared ' +
        'value-only — that no longer correspond to any site they describe. Either they were ' +
        'FIXED (delete the entry — both ratchets must shrink) or the classifier stopped seeing ' +
        'them and this set is now describing nothing:',
    );
    for (const k of envQueryStale) console.error(`  - ${k}`);
    process.exit(1);
  }
  if (envQueryFailures.length) {
    console.error('\n[env-sync] FAIL — a workflow or script decides whether an env var is SET by');
    console.error("reading its VALUE. `env[?name=='X'].value` returns '' both when the app has no");
    console.error("X entry and when the deploy emitted X=''  — and `cond ? value : ''` in bicep");
    console.error('produces exactly the second shape (#3344 layer 4). So the branch below that');
    console.error('test states a cause it did not establish (deploy-integrity R7):');
    for (const f of envQueryFailures) console.error(`  - ${f}`);
    console.error('\nFix: query the env NAMES to settle presence, then read the value.');
    process.exit(1);
  }

  console.log('[env-sync] OK — every read LOOM_* var is emitted or allowlisted.');
  process.exit(0);
}

// Run main() only when invoked directly (not when imported by check-bicep-sync.mjs).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
