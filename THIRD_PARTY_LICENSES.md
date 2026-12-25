# Third-Party Licenses & NOTICE (LIC0)

This file is the distribution NOTICE manifest for the OSS that CSA Loom **ships**
(bundled into a container image, a wasm asset, or a deployed sidecar service).
It is enforced by `scripts/ci/check-license-inventory.mjs`, which fails CI if any
shipped OSS package carries a **BSL / SSPL / AGPL / GPL** license, or if a new
Python embed appears in a `requirements.txt` without a reviewed entry here.

> **Policy (loom-next-level LIC0, operator-decided 2026-07-22):** the Apache/MIT/
> BSD core set is ACCEPTED. **No BSL, SSPL, AGPL, or GPL in the distributed set.**
> The single opt-in carve-out is **Trino (N7e, Apache-2.0)**. The MinIO S3 gateway
> is **DROPPED** (AGPL-v3). The Univer spreadsheet lab is **gated on a module-level
> license review** before it may ship. Neither MinIO nor Univer is present in any
> shipped dependency list (verified).

The npm production dependency tree of `apps/fiab-console` is separately gated by
`scripts/ci/check-licenses.mjs` (allowlist of permissive SPDX ids; hard-block on
`/A?GPL-/`). This file additionally covers the **non-npm** shipped OSS the npm
checker cannot see: the Python sidecar services, the wasm asset, and the
container-baked engines/extensions.

## Node / npm — shipped in the console image

Full tree gated by `check-licenses.mjs`. Notable distributed OSS embed added by
Phase-4 openness:

| Package | Version | License | Ships as |
|---|---|---|---|
| `@duckdb/duckdb-wasm` | ^1.29.0 | MIT | self-hosted wasm asset under `public/duckdb` (N2a) |

## Python sidecar — `apps/loom-duckdb` (N2b/N3 serving tier)

| Package | Version | License | SPDX |
|---|---|---|---|
| fastapi | 0.115.5 | MIT | MIT |
| uvicorn[standard] | 0.32.1 | BSD-3-Clause | BSD-3-Clause |
| pydantic | 2.10.3 | MIT | MIT |
| duckdb | 1.1.3 | MIT | MIT |
| pyarrow | 18.1.0 | Apache-2.0 | Apache-2.0 |
| azure-identity | 1.19.0 | MIT | MIT |

## Python sidecar — `apps/loom-migrate` (M1 estate-assessment reader)

Source REST calls use the Python standard library (`urllib`) — no third-party
HTTP client — so every embed here is license-reviewed and permissive.

| Package | Version | License | SPDX |
|---|---|---|---|
| fastapi | 0.115.5 | MIT | MIT |
| uvicorn[standard] | 0.32.1 | BSD-3-Clause | BSD-3-Clause |
| pydantic | 2.10.3 | MIT | MIT |
| azure-identity | 1.19.0 | MIT | MIT |

## Python sidecar — `apps/loom-transform-runner` (N4 SQLMesh + dbt)

| Package | Version | License | SPDX |
|---|---|---|---|
| fastapi | 0.115.5 | MIT | MIT |
| uvicorn[standard] | 0.32.1 | BSD-3-Clause | BSD-3-Clause |
| pydantic | 2.10.3 | MIT | MIT |
| dbt-core | 1.8.9 | Apache-2.0 | Apache-2.0 |
| dbt-synapse | 1.8.2 | Apache-2.0 | Apache-2.0 |
| dbt-databricks | 1.8.7 | Apache-2.0 | Apache-2.0 |
| dbt-duckdb | 1.8.4 | Apache-2.0 | Apache-2.0 |
| dbt-fabric | 1.8.7 | Apache-2.0 | Apache-2.0 |
| sqlmesh | 0.132.1 | Apache-2.0 | Apache-2.0 |
| azure-identity | 1.19.0 | MIT | MIT |

## Python sidecar — `apps/fiab-dbt-runner` (dbt runner)

| Package | Version | License |
|---|---|---|
| fastapi | 0.115.5 | MIT |
| uvicorn[standard] | 0.32.1 | BSD-3-Clause |
| pydantic | 2.10.3 | MIT |
| dbt-core | 1.8.9 | Apache-2.0 |
| dbt-synapse | 1.8.2 | Apache-2.0 |
| dbt-fabric | 1.8.7 | Apache-2.0 |
| azure-identity | 1.19.0 | MIT |

## Python sidecar — `apps/fiab-wrangler-host` (data-wrangler host)

| Package | Version | License |
|---|---|---|
| fastapi | 0.115.5 | MIT |
| uvicorn[standard] | 0.32.1 | BSD-3-Clause |
| pydantic | 2.10.3 | MIT |
| pandas | 2.2.3 | BSD-3-Clause |
| numpy | 2.1.3 | BSD-3-Clause |

## Python sidecar — `apps/fiab-prpt-renderer` (document/report renderer)

| Package | Version | License |
|---|---|---|
| flask | >=3.0 | BSD-3-Clause |
| gunicorn | >=22.0 | MIT |
| reportlab | >=4.2.0 | BSD-3-Clause |
| openpyxl | >=3.1.5 | MIT |
| python-docx | >=1.1.2 | MIT |

## Container-baked engines & extensions (not a package manifest — deployed images)

Every row whose "Image" column is populated is enforced by
`check-license-inventory.mjs`: the `FROM` line of an `apps/*/Dockerfile` must resolve to a
repository listed in `REVIEWED_IMAGES` **and** appear here, or CI fails. Language/OS base
images (`node`, `python`, `debian`, `golang`, `rust`, `amazoncorretto`, `mcr.microsoft.com/*`,
`gcr.io/distroless/*`) are the runtime rather than a shipped OSS product and are governed by
the base-image CVE gate instead.

| Component | Image | License | Deployed by | Notes |
|---|---|---|---|---|
| Unity Catalog OSS ("Loom Unity" metastore + Iceberg REST catalog, N1/LU-1) | `unitycatalog/unitycatalog` | Apache-2.0 | `loom-unity-app.bicep`, `iceberg-catalog-aca.bicep` | bridges Delta+Iceberg; the Gov default UC backend |
| **Delta Sharing reference server ("loom-sharing", LU-9)** | `deltaio/delta-sharing-server` | Apache-2.0 | `loom-sharing-app.bicep` | open Delta Sharing protocol over the SAME ADLS Gen2 Delta tables the lakehouse writes. Image published by the upstream build itself (`build.sbt` `dockerUsername := "deltaio"`), so it is the same Apache-2.0 codebase — not a third-party redistribution. INTERNAL ingress only: the server has a single global bearer and cannot scope a caller to a subset of shares, so per-recipient authorization is enforced in the Console BFF (`/api/delta-sharing/*`). |
| **Trino (Federated SQL engine, N7e)** | `trinodb/trino` | Apache-2.0 | `data-plane/loom-trino-aca.bicep` (DEFAULT-ON, scale-to-zero single node), `data-plane/loom-trino-aks.bicep` (opt-in multi-node scale-out) | ANSI-SQL federation across the Loom Iceberg REST catalog + external connectors, so one statement can join a Loom Iceberg table with an external source. Image published by the Trino project itself (`github.com/trinodb/trino`), pulled UNMODIFIED on top of our own thin config layer — a NOTICE row, not a redistribution. Runs in-boundary/air-gap-safe (no SaaS query federation; SaaS-only connectors stay honestly gated). |
| **HAPI FHIR JPA server (LHDS FHIR engine, W2-1)** | `hapiproject/hapi` | Apache-2.0 | `apps/loom-health-fhir` (bicep wiring lands in W2-6) | Project-published image of the HAPI FHIR JPA starter, pinned by digest to 9.0.0. License read from https://github.com/hapifhir/hapi-fhir-jpaserver-starter/blob/master/LICENSE (also `hapifhir/hapi-fhir` and `hapifhir/org.hl7.fhir.core`, both Apache-2.0 per the GitHub license API), retrieved 2026-11-14. The image also bundles a Temurin JDK (GPLv2 + Classpath Exception) and a Debian base: those are base layers governed by the base-image CVE gate, not reviewed as a product here. |
| **Apache Maven (build stage of `apps/loom-health-fhir`)** | `maven` | Apache-2.0 | `apps/loom-health-fhir` build stage only | Docker official image maintained at https://github.com/carlossg/docker-maven (Apache-2.0 LICENSE), packaging Apache Maven (https://github.com/apache/maven/blob/master/LICENSE, Apache-2.0), retrieved 2026-11-14. Compiles the Loom plugin jar; NOT copied into the shipped runtime image. |
| **dcm4chee-arc-light (LHDS DICOM engine, W3-1)** | `dcm4che/dcm4chee-arc-psql` | MPL-1.1 (elected; the project is tri-licensed MPL-1.1 / GPL-2.0+ / LGPL-2.1+) | `apps/loom-health-dicom` (bicep wiring lands in W3-2) | Project-published image pinned by digest to 5.35.2, used UNMODIFIED under the MPL apart from a jar-patch layer (netty-handler, bcprov, kafka-clients replaced with fixed releases). License read from https://github.com/dcm4che/dcm4chee-arc-light/blob/master/LICENSE.txt, retrieved 2026-11-15. ADR-002 records the posture "MPL/LGPL yes, AGPL no". MPL-1.1 is file-level weak copyleft: changes to MPL-covered files would have to be published; Loom changes none. Bundled WildFly/JDK layers are base layers governed by the base-image CVE gate. |
| **OpenLDAP via dcm4che (config store for the DICOM engine, W3-1)** | `dcm4che/slapd-dcm4chee` | OLDAP-2.8 (OpenLDAP) + MPL-1.1 (dcm4che schema/config) | `apps/loom-health-dicom/ldap` | dcm4che-published slapd image pinned by digest (2.6.15-35.2) plus Loom's `harden.sh`. OpenLDAP Public License 2.8 is permissive (https://www.openldap.org/software/release/license.html, retrieved 2026-11-15). Run as an unmodified network service; Loom adds only a shell script. |
| RisingWave (streaming-SQL tier, N7a) | `risingwavelabs/risingwave` | Apache-2.0 | `loom-risingwave-aca.bicep` | single-node stateful streaming engine; consumes Event Hubs (Kafka endpoint), sinks Delta/Iceberg; runs in-boundary/air-gap-safe |
| Debezium Connect (CDC runtime) | `quay.io/debezium/connect` | Apache-2.0 | `apps/fiab-mirroring-engine` | source-database change capture into the bronze layer |
| tileserver-gl (sovereign OSS maps tier) | `maptiler/tileserver-gl` | BSD-2-Clause | `loom-maps-app.bicep` | self-hosted vector tiles; replaces Azure Maps where unavailable |
| DuckDB embedded binary (N2b) | — | MIT | `duckdb-aca.bicep` | single embedded engine |
| DuckDB `azure` / `httpfs` / `delta` / `iceberg` / `postgres` / `ducklake` extensions | — | MIT | baked into `apps/loom-duckdb` image | in-boundary/air-gap-safe (no extension repo at runtime). `postgres` + `ducklake` back the N8 DuckLake catalog `ATTACH`. |
| Apache XTable / delta-rs (dual-metadata emit path, N1) | — | Apache-2.0 | Synapse Spark job (N1) | Delta↔Iceberg metadata |
| PostgreSQL JDBC driver (`org.postgresql:postgresql`, LU-1) | — | BSD-2-Clause | baked into `apps/loom-unity` image | Entra-only Postgres persistence for Loom Unity; pinned + SHA256-verified at build |
| **Apache Airflow — upstream image `apache/airflow`** | `apache/airflow` | Apache-2.0 | `admin-plane/airflow.bicep` | ASF-published Docker Hub image of the `github.com/apache/airflow` tree (Apache License 2.0). Backs the OSS Airflow host (`LOOM_AIRFLOW_ENDPOINT`) — the Azure-native alternative to a Fabric/ADF WOM environment. Pulled UNMODIFIED, so this is a NOTICE row, not a redistribution. **Supply chain (#2682):** the `airflowImage` value is the MIRROR SOURCE-OF-TRUTH and the licence record, not the effective pull — the module composes `${acrLoginServer}/apache/airflow:<tag>`, so the running host always pulls from the estate's own ACR. The upstream coordinate is digest-pinned in `platform/fiab/images/upstream-images.json` and imported by `scripts/ci/mirror-upstream-images.sh` in both clouds. Enforced by `scripts/ci/check-license-inventory.mjs` (LIC0 — licence) and `scripts/ci/check-upstream-image-mirror.mjs` (MIR0 — mirror + digest pinning). |
| **curl — upstream image `curlimages/curl`** | `curlimages/curl` | curl (MIT/X derivative) | `compute/loom-memory-consolidate-job.bicep` | HTTP client for the memory-consolidation scheduled job; license at curl.se/docs/copyright.html — permissive, no copyleft obligation. Pulled UNMODIFIED (NOTICE row). Same ACR-mirror posture as Airflow above: digest-pinned in `platform/fiab/images/upstream-images.json`, mirrored by `scripts/ci/mirror-upstream-images.sh`, effective pull `${acrLoginServer}/curlimages/curl:<tag>`. |
| **Valkey — upstream image `valkey/valkey`** | `valkey/valkey` | BSD-3-Clause | `shared/redis-oss-aca.bicep` | Project-published Docker Hub image of the `github.com/valkey-io/valkey` tree (BSD 3-Clause, `COPYING`). Valkey is the Linux Foundation fork of Redis 7.2.4 and backs the **sovereign** shared Redis substrate (`LOOM_RESULT_CACHE_REDIS`) — Azure Managed Redis is Azure Public cloud only, so GCC-High / IL5 get this today — and GCC when its apps lane lands (#3078), since `redisOssActive` also requires `deployAppsEnabled` — instead of riding the retiring `Microsoft.Cache/redis` to its 2028-10-01 turn-off (#2642). **The `redis` image is deliberately NOT used** — Redis relicensed to RSALv2/SSPL in 2024 and to AGPLv3 in Redis 8, and both are on the LIC0 forbidden list. Pulled UNMODIFIED (NOTICE row). Same ACR-mirror posture as Airflow above: `acrLoginServer` is required with no public-registry branch, so the effective pull is always `${acrLoginServer}/valkey/valkey:<tag>`; digest-pinned in `platform/fiab/images/upstream-images.json` and imported by `scripts/ci/mirror-upstream-images.sh` in both clouds. Enforced by `scripts/ci/check-license-inventory.mjs` (LIC0) and `scripts/ci/check-upstream-image-mirror.mjs` (MIR0). |
| **s3proxy — upstream image `andrewgaul/s3proxy`** | `s3proxy` (ACR mirror of `andrewgaul/s3proxy`) | Apache-2.0 | `data-plane/s3-gateway-aca.bicep` | Author-published Docker Hub image of the `github.com/gaul/s3proxy` tree (Apache License 2.0). Backs the S3-compatible ADLS gateway (`LOOM_S3_GATEWAY_URL`) so s3://-exclusive OSS clients can address the governed lake. **The AGPL-v3 MinIO gateway is deliberately NOT used** — it is on the LIC0 forbidden list. Pulled UNMODIFIED (NOTICE row). Supply chain (#2682): the module REQUIRES an `acrLoginServer` and has no public-registry branch, so the effective pull is always `${acrLoginServer}/s3proxy:<tag>`; the upstream coordinate is digest-pinned in `platform/fiab/images/upstream-images.json`. Enforced by `scripts/ci/check-upstream-image-mirror.mjs` (MIR0). |

## Client SDKs — `sdk/` (B-N19b; NOT baked into any deployed image)

Both first-party SDKs are **developer artifacts built from source**. Neither is baked into a
Loom container image, a wasm asset, or a deployed sidecar, and this repository publishes
neither (no PyPI push, no Terraform Registry push). They are recorded here anyway so the
distribution posture of everything under version control is visible in one place.

### `sdk/python/csa-loom` — the `csa-loom` Python SDK

**Zero runtime dependencies.** The transport is `urllib` from the Python standard library, so
there is nothing to license-review and nothing to resolve on an air-gapped install.

| Package | Version | License | Role |
|---|---|---|---|
| _(none)_ | — | — | runtime dependency list is empty by design |

Dev-only tooling (`pip install -e ".[dev]"`, never distributed): `ruff` (MIT), `mypy` (MIT),
`pytest` (MIT), `hatchling` (MIT).

### `sdk/terraform-provider-loom` — the Go Terraform provider

Terraform's plugin protocol can only be spoken through HashiCorp's own SDKs; there is no
MIT/Apache-licensed alternative. All four are **MPL-2.0** — a file-level weak copyleft that is
outside the forbidden set (no AGPL/GPL/BSL/SSPL) and is the universal license for every
provider in the ecosystem. The provider binary is not distributed by this repository.

| Module | Version | License | Role |
|---|---|---|---|
| `github.com/hashicorp/terraform-plugin-framework` | v1.13.0 | MPL-2.0 | provider/resource/data-source implementation |
| `github.com/hashicorp/terraform-plugin-go` | v0.25.0 | MPL-2.0 | protocol v6 types (`tfprotov6`) |
| `github.com/hashicorp/terraform-plugin-log` | v0.9.0 | MPL-2.0 | structured provider logging |
| `github.com/hashicorp/terraform-plugin-testing` | v1.11.0 | MPL-2.0 | acceptance-test harness (test-only) |

The Loom API client inside the provider is standard-library only (`net/http`,
`encoding/json`) — the `sdk-contract` CI lane fails the build if any direct dependency
outside `github.com/hashicorp/terraform-plugin-*` appears in `go.mod`.

**CLI note:** the acceptance harness shells out to a Terraform-compatible CLI at test time.
The HashiCorp `terraform` binary is **BUSL-1.1** from 1.6 onward, so the documented and
recommended choice is **OpenTofu (MPL-2.0)** via `TF_ACC_TERRAFORM_PATH=$(command -v tofu)`.
No Terraform CLI is required to build, vet or unit-test the provider.

## Deliberately NOT shipped (license posture)

| Component | License | Disposition |
|---|---|---|
| MinIO S3 gateway | AGPL-v3 | **DROPPED** — the N8 S3-compat lab proceeds only via a permissively-licensed path (e.g. `s3proxy` Apache-2.0) or is cut. Not present in any requirements. |
| Univer spreadsheet | (module review) | **GATED** on a module-level license review before it may ship. Not present in any requirements. |
| Trino / Starburst (N7e) | Apache-2.0 | opt-in carve-out (heavy AKS tier); permissive, allowed. |
| HashiCorp `terraform` CLI (≥ 1.6) | BUSL-1.1 | **NOT bundled and NOT required.** Acceptance tests document OpenTofu (MPL-2.0) instead. |

---
_Regenerate the inventory tables from source with `node scripts/ci/check-license-inventory.mjs --list`; the guard
fails CI on any shipped package with a copyleft (A?GPL / BSL / SSPL) license or any un-reviewed new Python embed._
