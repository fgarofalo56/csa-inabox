# Why Azure over Snowflake for Federal Data Platforms

!!! info "Comparative positioning note"
    This document is written from the
    perspective of Microsoft Azure, Cloud Scale Analytics, and CSA Loom. Any
    description of third-party or competing products, services, pricing, or
    capabilities is derived from **publicly available documentation and sources**
    believed accurate at the time of writing, and is provided for **general
    comparison only**. We do not claim expertise in, or authority over, any
    non-Microsoft product or service; the respective vendor's official
    documentation is the authoritative source for their offerings, which may
    change over time. Nothing here is intended to disparage any vendor — where a
    competing product has genuine advantages, we aim to note them honestly.
    Verify all third-party details against the vendor's current official
    documentation before making decisions.


**Status:** Authored 2026-04-30
**Audience:** CIO, CDO, Chief Data Architect, CISO, and acquisition leadership evaluating platform direction
**Tone:** Professional, evidence-based, honest about Snowflake strengths

---

## Executive summary

Snowflake is a good product. For many commercial enterprises, it is the right choice. Snowflake runs in US government regions and is authorized at FedRAMP High. For federal agencies that must stay on Azure at DoD IL4 or IL5, need clean rooms in Government, or need AI inference to stay inside Azure Government, it has gaps that Azure does not. This paper documents the comparison honestly -- including where Snowflake wins today.

---

## 1. Authorization by region

An earlier version of this paper said Snowflake Government held FedRAMP Moderate only. That was wrong. Snowflake's own region list says:

| Region | Cloud | Snowflake's stated authorizations |
| --- | --- | --- |
| US Gov Virginia (FedRAMP High Plus) | Azure Government | FedRAMP High, ITAR, TX-RAMP Level 2. No DoD impact level is listed |
| US Gov Virginia (older deployment) | Azure Government | End of life. Snowflake will decommission it at the beginning of 2027 |
| US Gov East 1 (FedRAMP High Plus) | AWS GovCloud | FedRAMP High, DoD IL4, ITAR |
| US Gov West 1 (FedRAMP High Plus) | AWS GovCloud | FedRAMP High, DoD IL4, ITAR |
| US Gov West 1 (DoW) | AWS GovCloud | DoD IL5, ITAR |

The four differences that hold for a federal customer:

1. **IL4 and IL5 on Azure.** Snowflake's IL4 and IL5 regions are on AWS GovCloud. It lists no DoD impact level on Azure Government.
2. **Data Clean Rooms.** Not available in Snowflake government deployments.
3. **Cortex on Azure Government.** Inference from that region runs on AWS and crosses the public internet over mutual TLS 1.3. Azure OpenAI is in audit scope in Azure Government at FedRAMP High, IL4 and IL5.
4. **A governed catalog on Azure Government.** Databricks Unity Catalog is not available in the existing Azure Government regions either. CSA Loom ships its own catalog, Loom Unity, for those customers.

FedRAMP High alone does not force a move: Snowflake's High Plus regions meet it. The [Federal Migration Guide](federal-migration-guide.md) covers the ATO consequences.

csa-inabox documents control-level mappings in `csa_platform/csa_platform/governance/compliance/nist-800-53-rev5.yaml`.

Sources, fetched 2026-12-30: [Snowflake regions](https://docs.snowflake.com/en/user-guide/intro-regions), [Snowflake Data Clean Rooms](https://docs.snowflake.com/en/user-guide/cleanrooms/introduction), [Cortex cross-region inference](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cross-region-inference), [Cortex AI function availability](https://docs.snowflake.com/en/user-guide/snowflake-cortex/aisql-regional-availability), [Azure Government audit scope](https://learn.microsoft.com/en-us/azure/azure-government/compliance/azure-services-in-fedramp-auditscope).

### Control mapping depth

csa-inabox provides:

- **NIST 800-53 Rev 5** -- full control family mappings with evidence trails
- **CMMC 2.0 Level 2** -- practice-level mappings for DIB primes
- **HIPAA Security Rule** -- safeguard-to-control mappings for HHS/IHS/tribal health
- **Tamper-evident audit chain** (CSA-0016) -- shows whether audit records were changed after they were written

Snowflake provides compliance documentation but leaves the control-to-capability mapping as a customer exercise. For agencies that have been through an ATO, the difference between "controls are available" and "controls are mapped and evidenced in code" is weeks of assessment effort.

---

## 2. Open storage vs proprietary format

### Snowflake: micro-partitions (proprietary)

Snowflake stores data in a proprietary micro-partition format. You cannot:

- Read Snowflake data directly from object storage without the Snowflake engine
- Export data without running queries through Snowflake compute (which consumes credits)
- Use non-Snowflake tools to process data in place
- Avoid the export-transform-reload cycle when changing platforms

The practical exit cost from a large Snowflake tenant is measured in **months to years** and is compute-intensive (you pay credits to leave).

### Azure: Delta Lake on Parquet (open)

csa-inabox stores all data in Delta Lake format on Parquet files, accessible via:

- **OneLake** (Microsoft Fabric's unified storage)
- **ADLS Gen2** (Azure Data Lake Storage)
- Any engine that reads Parquet: Spark, DuckDB, Polars, pandas, Trino

The exit cost from csa-inabox is measured in **weeks**. Copy the Parquet files. The data is yours.

### Why this matters for federal agencies

- **Vendor negotiation leverage** -- open formats prevent lock-in pricing escalation
- **Multi-engine flexibility** -- different teams can use different tools on the same data
- **Audit and forensics** -- data can be examined with standard tools, not vendor-specific ones
- **Long-term archival** -- Parquet files are self-describing and readable decades from now
- **Interoperability** -- partner agencies can consume data without licensing your platform

---

## 3. Unified platform vs add-on services

### Snowflake's expansion model

Snowflake started as a SQL warehouse and has been bolting on capabilities:

| Capability       | Snowflake product           | Status                                        |
| ---------------- | --------------------------- | --------------------------------------------- |
| AI/ML            | Cortex                      | Commercial: GA. Azure Gov: `AI_COMPLETE` only, run on AWS |
| Search           | Cortex Search               | Commercial: GA. Gov: confirm with Snowflake   |
| Containers       | Snowpark Container Services | Commercial: GA. Gov: confirm with Snowflake   |
| Streaming        | Snowpipe Streaming          | Commercial: GA. Gov: confirm with Snowflake   |
| Notebooks        | Snowflake Notebooks         | Commercial: GA. Gov: confirm with Snowflake   |
| Governance       | Horizon                     | Included, but Snowflake-scoped only           |
| BI               | Snowsight dashboards        | Basic; most customers add Tableau/Power BI    |
| Data Marketplace | Marketplace                 | Available                                     |

Each add-on extends Snowflake's surface area but remains tightly coupled to the Snowflake engine. Governance stops at Snowflake's boundary. AI is limited to models Snowflake has chosen to host.

### Azure's integrated platform

Azure provides each capability as a first-class service that predates and exceeds the Snowflake equivalent:

| Capability       | Azure service                                    | Maturity  |
| ---------------- | ------------------------------------------------ | --------- |
| AI/ML            | Azure OpenAI (full GPT-4o, GPT-4.1) + AI Foundry | GA in Gov |
| Search           | Azure AI Search (hybrid vector + keyword)        | GA in Gov |
| Containers       | Azure Container Apps, AKS                        | GA in Gov; AKS only at IL4 and IL5 |
| Streaming        | Event Hubs, Azure Data Explorer                  | GA in Gov |
| Notebooks        | Fabric notebooks, Databricks notebooks           | Databricks in Gov; Fabric is not in Gov audit scope |
| Governance       | Microsoft Purview (cross-platform)               | GA in Gov, through IL4 |
| BI               | Power BI (market leader) + Copilot               | GA in Gov |
| Data Marketplace | Fabric Data Marketplace + Purview data products  | GA        |

The key difference: Azure services govern, catalog, and secure data **across** the platform, not just within a single engine.

---

## 4. Power BI and Copilot: native vs bolt-on

### Snowflake + BI

Snowflake customers typically use one of:

- **Snowsight dashboards** -- limited visualization, no enterprise BI features
- **Tableau** (Salesforce) -- requires separate licensing, separate governance, separate semantic model
- **Power BI** via Snowflake connector -- works, but adds latency and requires import or DirectQuery with Snowflake compute

In every case, the BI layer is a separate product bolted onto Snowflake.

### Azure + Power BI

Power BI is native to the Azure data platform:

- **Direct Lake** mode reads Delta Lake files directly -- no import, no query pushdown, no intermediate copy
- **Semantic models** are first-class citizens in Fabric, governed by Purview
- **Copilot** for Power BI provides natural-language analytics over your semantic model
- **Row-level security** inherits from Unity Catalog / Purview classifications
- **Cost model** -- Power BI Premium or Fabric capacity covers all consumers; no per-seat add-on for Snowflake connectors

For agencies where "data democratization" means giving analysts self-service access to governed data, the Azure stack does this natively. The Snowflake stack requires stitching.

---

## 5. Azure Government IL4/IL5 coverage vs Snowflake Gov gaps

### What Snowflake documents for its government regions

Snowflake has government regions on Azure Government and on AWS GovCloud (section 1). It documents Data Clean Rooms as unavailable there, and Cortex from Azure Government as running on AWS. It says other features may be missing or different without listing them all, so confirm the ones you use for your own region.

### What runs in Azure Government today

Azure Government is a physically separate cloud with its own identity system. For the services this platform uses:

- Azure OpenAI, Azure AI Search, Event Hubs, Azure Data Explorer, Synapse Analytics and AKS are in audit scope at FedRAMP High, IL4 and IL5.
- Purview is in scope through IL4.
- Container Apps is in scope at FedRAMP High and IL2.
- Databricks is in scope through IL5, without Databricks SQL or Unity Catalog. A new Databricks environment that adds features is in Beta, and Microsoft does not allow production or CUI workloads in it.
- Microsoft Fabric is not in the Azure Government audit scope.

[Azure services by compliance boundary](../../fiab/boundary-service-matrix.md) has the full table and its sources.

---

## 6. Consumption pricing comparison

### Snowflake credit model

Snowflake pricing is based on **credits**:

- Credits are purchased in advance or consumed on-demand
- Each warehouse size consumes a fixed number of credits per hour (1 credit for XS, up to 512 for 6XL)
- Minimum 60-second billing granularity (1-minute floor)
- Cortex, Snowpipe, and other services consume additional credits at varying rates
- Reader accounts for data sharing consumers incur credit costs
- Storage is billed separately per TB/month

**Hidden cost drivers:**

- Warehouse idle time (auto-suspend helps, but 60s minimum means short queries still burn a full minute)
- Credit commit contracts that lock in spend regardless of usage
- Cortex inference charges that are difficult to predict
- Reader account compute for data sharing partners

### Azure consumption model

Azure pricing is per-service, per-consumption:

- **Databricks SQL Warehouses** -- DBU/hour with auto-stop (1-minute on classic, 10-minute on serverless)
- **Fabric capacity** -- CU/hour, pausable, shared across all Fabric workloads
- **Azure OpenAI** -- per-token pricing, predictable and transparent
- **Storage** -- per GB/month on ADLS Gen2 or OneLake
- **Event Hubs** -- per throughput unit
- **No per-seat BI licensing** when using Fabric capacity

**Cost advantages:**

- Scale-to-zero capability for dev/test/workshop environments
- Reserved capacity discounts (25-40% on Databricks and Fabric)
- No credit-commit contracts required
- `scripts/deploy/teardown-platform.sh` provides a hard kill-switch for workshop spend
- Consumption tracks workload, not headcount -- critical for agencies with seasonal usage (reporting quarters, grants cycles, IG investigations)

See [TCO Analysis](tco-analysis.md) for detailed 5-year projections.

---

## 7. AI capabilities: Cortex vs Azure OpenAI + AI Foundry

### Snowflake Cortex (as of December 2026)

Cortex provides AI functions you call from SQL. Snowflake's availability table lists these for its FedRAMP High Plus region on Azure Government, through cross-region inference:

| Function | Azure Government |
| --- | --- |
| `AI_COMPLETE` | Available, processed on AWS in the United States |
| `SUMMARIZE`, `TRANSLATE`, `EXTRACT_ANSWER`, `SENTIMENT` | Not listed |
| `AI_EMBED`, `AI_CLASSIFY`, `AI_EXTRACT`, `AI_REDACT` | Not listed |

Cortex Search, Cortex Analyst, Cortex Guard and fine-tuning are not in that table. Confirm them with Snowflake for your region.

### Azure OpenAI + AI Foundry + AI Search

| Capability                                 | Azure service            | Gov availability |
| ------------------------------------------ | ------------------------ | ---------------- |
| Text generation (GPT-4o, GPT-4.1, o3-mini) | Azure OpenAI             | **GA in Gov**    |
| Embeddings (text-embedding-3-large)        | Azure OpenAI             | **GA in Gov**    |
| Fine-tuning                                | Azure OpenAI fine-tuning | **GA in Gov**    |
| Hybrid vector + keyword search             | Azure AI Search          | **GA in Gov**    |
| Content safety                             | Azure AI Content Safety  | **GA in Gov**; audit scope is FedRAMP High and IL2 |
| RAG pipeline                               | AI Foundry + AI Search   | **GA in Gov**    |
| Model catalog (1000+ models)               | AI Foundry model catalog | **GA**           |
| Agent orchestration                        | AI Foundry agent service | **GA**           |
| Natural-language BI                        | Power BI Copilot         | **GA**           |

For an Azure Government customer the difference is where the prompt goes. Azure OpenAI processes it inside Azure Government. Cortex sends it to AWS.

For the detailed migration path, see [Cortex Migration](cortex-migration.md) and [Tutorial: Cortex to Azure AI](tutorial-cortex-to-azure-ai.md).

---

## 8. Honest acknowledgment: where Snowflake is still stronger

This paper would not be credible if it did not acknowledge Snowflake's genuine advantages.

### Account model elegance

Snowflake's `account > database > schema` hierarchy is clean, well-understood, and consistent. The Azure equivalent (Entra tenant > subscription > resource group > workspace > catalog > schema) has more layers and more cognitive overhead. Teams with deep Snowflake experience will feel this friction during migration.

### Secure Data Sharing (turnkey)

Snowflake Secure Data Sharing is genuinely turnkey for intra-Snowflake sharing. Create a share, grant access, done. The Azure equivalent (Delta Sharing + OneLake shortcuts + Purview data products) achieves the same result but requires more configuration. See [Data Sharing Migration](data-sharing-migration.md) for the full comparison.

### Snowpark simplicity on day one

Snowpark's single-vendor experience -- write Python, deploy to Snowflake, done -- is simpler on day one than the Azure path of choosing between Fabric notebooks, Databricks notebooks, Azure Functions, and Container Apps. The Azure path is more flexible once past day one, but the initial decision surface is larger.

### Data Clean Rooms

Snowflake's purpose-built clean-room product is more integrated than the Azure stitch of Delta Sharing + Purview + Confidential Computing. Snowflake does not offer it in government deployments, so this advantage applies to commercial workloads only.

### SQL-first developer experience

SnowSQL + Snowsight provide a tight, fast SQL development loop. The Databricks SQL editor is catching up but is not yet at parity for interactive exploration.

---

## 9. Decision framework

### Migrate to Azure when

- DoD IL4 or IL5 is required and the workload must stay on Azure
- AI inference must stay inside Azure Government
- Azure-first mandate exists (many federal agencies have ELAs)
- Open-standards or open-data policy is in effect
- AI workloads require GPT-4o, fine-tuning, or RAG pipelines
- Consumption pricing is preferred over credit commits
- Streaming and real-time analytics are significant workloads
- Cross-platform governance (beyond Snowflake) is needed
- Budget compression requires cost reduction (typical 40-50% savings)
- Exit strategy / vendor diversification is a priority

### Stay on Snowflake when

- A Snowflake FedRAMP Moderate or High Plus region meets your ATO and nothing else forces a move
- Workload is dbt-only SQL with minimal streaming or AI
- Day-one simplicity is valued over long-run flexibility
- Data Clean Rooms are the primary workload and the account is commercial
- Team has deep Snowflake expertise and no retraining budget
- All data sharing partners are also on Snowflake
- No Azure ELA or Azure skills exist in the organization

### The forcing-function test

If any of the following are true, you have to move off your current Snowflake deployment:

1. Your account is on the older US Gov Virginia deployment, which Snowflake decommissions at the beginning of 2027. Moving to the FedRAMP High Plus region also solves this one
2. Your system processes IL4 or IL5 data and must run on Azure
3. Your agency has an open-standards mandate and your data is in Snowflake's proprietary format
4. Your policy does not allow Cortex prompts to leave Azure Government for AWS

---

## 10. Next steps

| Step                        | Document                                                       |
| --------------------------- | -------------------------------------------------------------- |
| Build the cost case         | [TCO Analysis](tco-analysis.md)                                |
| Map all Snowflake features  | [Feature Mapping (50+ features)](feature-mapping-complete.md)  |
| Understand the federal path | [Federal Migration Guide](federal-migration-guide.md)          |
| Start with a pilot          | [Tutorial: dbt Migration](tutorial-dbt-snowflake-to-fabric.md) |
| Review the master playbook  | [docs/migrations/snowflake.md](../snowflake.md)                |

---

## References

- Snowflake region and authorization list: [docs.snowflake.com](https://docs.snowflake.com/en/user-guide/intro-regions)
- Azure Government compliance: [docs.microsoft.com/azure/compliance](https://docs.microsoft.com/azure/compliance)
- csa-inabox compliance automation: `csa_platform/csa_platform/governance/compliance/`
- Delta Lake specification: [delta.io](https://delta.io)
- Azure OpenAI Government availability: Azure Gov service matrix

---

**Last updated:** 2026-12-30
**Maintainers:** CSA-in-a-Box core team
