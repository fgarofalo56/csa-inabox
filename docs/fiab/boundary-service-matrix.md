# Azure services by compliance boundary

This page records which Azure services Loom depends on are inside Microsoft's audit scope at each US
government level. Use it when a design or a customer document says a service "works in Gov".

Audit scope and regional availability are different questions. A service can run in a US Gov region
and still be outside the IL4 or IL5 authorization. This page answers only the audit-scope question.

It also says nothing about whether Loom has been deployed at a level. Loom runs in GCC-High today. IL5 is
supported in code and has never been deployed.

## US Gov regions (Arizona, Texas, Virginia) and Azure Government Secret

Every cell comes from source [1], fetched 2026-12-30. "Yes" means the service has a check mark in that column.
"Not listed" means the cell is empty in Microsoft's table.

| Service | FedRAMP High | IL2 | IL4 | IL5WI | IL6 | Source |
|---|---|---|---|---|---|---|
| Azure Container Apps | Yes | Yes | **Not listed** | **Not listed** | Not listed | [1], 2026-12-30 |
| Azure Kubernetes Service | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Microsoft Purview | Yes | Yes | Yes | **Not listed** | Not listed | [1], 2026-12-30 |
| Azure Managed Grafana | Yes | Yes | Yes | **Not listed** | Not listed | [1], 2026-12-30 |
| Azure Data Explorer | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Azure OpenAI | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Azure AI Search | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Azure Front Door | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Azure Database for PostgreSQL | Yes | Yes | Yes | Yes | Yes | [1], 2026-12-30 |
| Cost Management and Billing | Yes | Yes | Yes | Yes | Not listed | [1], 2026-12-30 |

The PostgreSQL row in Microsoft's table does not separate Flexible Server from other deployment options.

IL5WI is IL5 through workload isolation. Some services need extra configuration to meet it; see source [3].

## US DoD regions (Central, East)

These two regions have their own IL5 authorization with 60 services, against 150 in the US Gov regions [2].

| Service | In the US DoD regions IL5 list | Source |
|---|---|---|
| Azure Container Apps | No | [2], 2026-12-30 |
| Azure Kubernetes Service | No | [2], 2026-12-30 |
| Microsoft Purview | No | [2], 2026-12-30 |
| Azure Managed Grafana | No | [2], 2026-12-30 |
| Azure Data Explorer | No | [2], 2026-12-30 |
| Azure OpenAI | No | [2], 2026-12-30 |
| Azure AI Search | No | [2], 2026-12-30 |
| Azure Front Door | Yes | [2], 2026-12-30 |
| Azure Database for PostgreSQL | Yes | [2], 2026-12-30 |
| Cost Management and Billing | No | [2], 2026-12-30 |

Loom has no parameter file for the US DoD regions. Microsoft recommends the US Gov regions for new IL5 workloads [2].

## What this means for Loom

- Loom's IL5 parameters choose AKS (`platform/fiab/bicep/params/il5.bicepparam`), because Container Apps is not
  listed at IL4 or IL5WI. That is decision D5 in `PRPs/backlog/snowflake-parity/W0-DECISIONS.md`, ratified on
  2026-12-30. Loom has no AKS deployment for its apps yet, so an IL5 deploy would create the platform without the
  Console or any other Loom app. IL5 has never been deployed.
- Purview stops at IL4. The IL5 parameters already use Apache Atlas on AKS in its place.
- Front Door is listed at IL5WI. Loom still leaves it off at IL5, because its Front Door module only fronts a
  Container Apps environment.
- Azure Databricks is listed through IL5WI in source [1], but that covers the service as a whole. Databricks SQL and Unity
  Catalog are not available in the existing Azure Government environment [4]. A new environment is in Beta, and
  Microsoft does not allow production or CUI workloads in it [5].

## Sources

All fetched 2026-12-30.

1. [Azure Government services by audit scope](https://learn.microsoft.com/en-us/azure/azure-government/compliance/azure-services-in-fedramp-auditscope#azure-government-services-by-audit-scope), table last updated February 2026.
2. [Department of Defense in Azure Government](https://learn.microsoft.com/en-us/azure/azure-government/documentation-government-overview-dod), including the US DoD regions IL5 audit scope.
3. [Isolation guidelines for Impact Level 5 workloads](https://learn.microsoft.com/en-us/azure/azure-government/documentation-government-impact-level-5). Linked from [1]; not itself reviewed for this page.
4. [Databricks features with limited regional availability](https://learn.microsoft.com/en-us/azure/databricks/resources/feature-region-support).
5. [Azure Databricks on Microsoft Azure Government](https://learn.microsoft.com/en-us/azure/databricks/security/privacy/gov-cloud).
