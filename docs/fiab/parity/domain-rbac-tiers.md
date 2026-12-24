# domain-rbac-tiers — parity with Microsoft Fabric Domains role model (D2)

Source UI: https://learn.microsoft.com/fabric/governance/domains (Domains tab,
Domain settings → Domain admins / Domain contributors; Fabric admin vs domain
admin vs domain contributor role rules).

This surface implements the D2 identity hierarchy on top of Loom's existing
Azure-native RBAC (Cosmos + Entra/Graph + ARM — NO Fabric dependency).

## Fabric feature inventory (grounded in Learn)

| Fabric capability | Loom coverage |
|---|---|
| Fabric admin = all domains, tenant settings, create/delete domains | ✅ Tenant admin (LOOM_TENANT_ADMIN_OID / LOOM_TENANT_ADMIN_GROUP_ID), `isTenantAdminTier` |
| Domain admin = sees/edits only domains they admin; edit description/image/contributors/delegated settings; associate workspaces | ✅ Domain admin via the domain's Entra `adminGroupId` (+ legacy `admins[]`); PATCH /api/admin/domains, assign-workspaces, member management, DLZ panes |
| Domain admin CANNOT rename, delete, or change the admin list, no tenant settings | ✅ field-level tenant-admin gating in PATCH (`name`/`admins`/`adminGroupId`/`contributorGroupId`/`parentId` tenant-admin-only) |
| Domain contributor = workspace admins authorized to assign THEIR workspaces; no Domains-tab admin | ✅ Domain contributor via `contributorGroupId` (+ legacy `contributors.scope`); assign-workspaces requires workspace Admin per `resolveEffectiveRole` |
| Two Entra groups per domain (admins, contributors) | ✅ `adminGroupId` / `contributorGroupId` (Entra SECURITY groups); auto-provision via `provisionDomainGroups` (Group.ReadWrite.All) or bind existing |
| Workspace roles (Admin/Member/Contributor/Viewer) beneath domain tier | ✅ unchanged — `workspace-roles-client` |
| Domains tab "Domain admins / Domain contributors" people-pickers | ✅ /admin/permissions → Domain access tab (tier badge per domain + group binding via IdentityPicker) |
| Domain pickers scoped to administered domains | ✅ /workspaces Create dialog filters by `callerTier` |

## Backend per control

- Tier resolution: `lib/auth/domain-role.ts` `resolveDomainTier` — cached on the
  session `groups` claim, Microsoft Graph `transitiveMembers` fallback only for
  the Entra >200-group claim-overage case.
- Group provisioning: `lib/azure/domain-groups.ts` → Graph `POST /groups`
  (securityEnabled). Honest 503 gate when Group.ReadWrite.All not consented.
- Enforcement: `assign-workspaces`, `PATCH /api/admin/domains`,
  `/api/admin/capacity/{cost,utilization,viz-config}` (DLZ cost + monitor panes)
  and `/api/admin/scaling/*` (DLZ **scale** pane — adx, ai-search, aks, apim,
  capacity, compute, container-apps, cosmos, databricks-cluster,
  databricks-warehouse, foundry-compute, synapse-dwu — GET+POST+PUT) — all
  tenant/domain-admin only via the shared `lib/auth/dlz-gate.ts`
  `denyIfNoDlzAccess` helper; `/api/workspaces/[id]/role-assignments`
  (owning-domain admin).

### DLZ-pane gate granularity (deliberate)

The DLZ **scale / cost / monitor** panes read & mutate the SHARED data
landing-zone infrastructure (Fabric/PBI capacity, ADX, AKS, APIM, Cosmos,
Synapse, Databricks, AML compute, SHIR VMSS) that the whole tenant's domains
sit on — these are not per-domain *workspace* resources, and there is no
resource→domain map to scope a SKU resize or a cost query against. The panes
are therefore gated at **"tenant-admin OR domain-admin of ≥1 domain"**
granularity (`canAccessDlzPanes`), NOT per-resource per-domain. Per-domain
authority that DOES have a domain target — rename/admins/move, member
management, workspace assignment — is enforced per-domain in PATCH
`/api/admin/domains`, `assign-workspaces`, and `role-assignments`. "Scoped to
their domain's workspaces" in the role model thus applies to those
domain-targeted surfaces; the shared-infra DLZ panes are admin-tier-gated.
- Bicep: `loomDomainGroupProvisioningEnabled` (main.bicep → admin-plane →
  `LOOM_DOMAIN_GROUP_PROVISIONING` env + Group.ReadWrite.All AppRole in
  identity-graph-rbac.bicep). Bootstrap: `grant-identity-graph-approles.sh`.

## Shared Azure services

The Console calls these services with its own identity, so each route decides who
may use them. "Scale role" is the DLZ pane rule above (tenant admin or domain admin).

| Action | Who |
|---|---|
| Read the deployment's Data Factory (`/api/adf/*`, `/api/items/adf-*` lists and definitions) | any signed-in user |
| Save, start, stop or delete a Data Factory object; preview change data; data flow debug | edit access to the pipeline or data integration item open in the editor |
| Integration runtime keys, managed private endpoints, global parameters, new factory | tenant admin |
| Use or mount a different Data Factory | tenant admin, who connects the item to it once; after that the item's own access applies |
| Use the default AI Foundry account, or another one in the deployment inventory | any signed-in user |
| Use any other AI Foundry account | tenant admin |
| Run a Data Factory pipeline from a schedule or a Copilot tool | edit access to an item bound to that pipeline, or tenant admin |
| Delete a Data Factory object with a Copilot tool | edit access to the item named in the request; managed private endpoints need a tenant admin |
| AI Foundry keys, network access, connections, model deployments, fine-tuning jobs, content filter policies, deleting an evaluation | tenant admin |
| Cancel the fine-tuning job Loom recorded on an item | edit access to that item |
| Upload, create, run or cancel AI Foundry batch jobs; upload, create or run evaluations | Scale role |
| Apply a self-audit fix (`/admin` or the `loom_heal` Copilot tool) | tenant admin |
| Operations copilot: pool and ADX size | Scale role |
| Operations copilot: workspace network access | tenant admin |
| Start a Defender for Cloud policy remediation | tenant admin, on this subscription or a resource in the inventory |
| Change an API Management policy (service, API, product or operation scope) | tenant admin |
| Change diagnostic settings; create, change or test action groups on `/api/monitor/*` | tenant admin |
| Create an Event Hubs namespace, or add to one outside the deployment | tenant admin |
| Change a Spark pool; create, delete or restore a dedicated pool restore point; resize a capacity | Scale role |
| Metrics, utilization, diagnostics and capacity size | only resources in the deployment inventory |

An item connected to a different factory before this rule applied opens again
after a tenant admin selects the factory and binds it, or mounts it again.

## Honest gates (⚠, never ❌)

- Group provisioning disabled / un-consented → 503 with the exact remediation
  (LOOM_DOMAIN_GROUP_PROVISIONING + Group.ReadWrite.All + admin consent).
- DLZ panes for non-admins → 403 naming the /admin/permissions Domain access
  path (scale `/api/admin/scaling/*`, cost + monitor `/api/admin/capacity/*`).
- Domains always work via the legacy `admins[]` / `contributors` model when no
  Entra groups are bound — no Fabric dependency, Azure-native default.
