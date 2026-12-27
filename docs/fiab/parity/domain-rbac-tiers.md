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
| Create a Data Factory object: pipeline, dataset, linked service, data flow, trigger, change data capture or integration runtime | edit access to the pipeline or data integration item open in the editor, under a name that is free. The object then belongs to that item. Names that start with `loom-`, `loom_`, `LS_Loom_` or `DS_Loom_` are for the objects that Loom makes itself |
| Overwrite, start, stop or delete a Data Factory object, also with a Copilot tool | edit access to the open item and to the item that the object belongs to, or the Scale role. When such a person saves an object without a record, it belongs to the open item from then on. A Synapse object without a record needs a tenant admin instead |
| Preview change data; data flow debug | edit access to the pipeline or data integration item open in the editor |
| What such a Data Factory object may consist of when it is saved, started or run, also from a trigger, a task flow, a schedule, a Copilot tool or the content of a new item | the activities, settings, datasets and linked services that Loom understands, on lake folders of a lakehouse you can open, or edit for a target. Everything else needs the Scale role: Web, webhook, Azure Function, Databricks, script, stored procedure and custom activities, tables of the dedicated SQL pool, key vault, HTTP and identity connections, custom event triggers. A copy that deletes its source files writes to that folder. A stored object is used by its name. Saves, runs and starts take turns in a factory or workspace, and one that lost its turn writes nothing. A schedule that finds the factory busy is tried once more |
| Set up a linked service of Data Factory or Synapse | a database with exactly one complete login that its type can use (for Azure SQL: user and password, or a full service principal), or lake storage: only known settings, all in plain text. The connection string shows who signs in. The password or key is part of it; the forms of Loom ask for it in a masked field, add it when they send, and do not show it again. A connection string that is a secret as a whole counts only for PostgreSQL, MySQL, Oracle and Snowflake, which have no sign-in with an identity. Half a login, two logins, a login of another type, an expression, an unknown setting or a sign-in with an identity: the Scale role |
| Change a dataset, linked service, data flow, pipeline or trigger of Data Factory or Synapse that a running schedule uses, also through another pipeline | the access above, and every schedule that uses it must still consist of parts that you may start; otherwise stop the schedule first, or the Scale role. The same goes for a linked service that a running change data capture uses |
| Give a trigger of a data pipeline a parameter from the key vault or App Configuration | Scale role |
| Create the ingestion pipeline or data flow of a SQL database (Get data), or the refresh pipeline of a materialized lake view | Scale role, because they sign in with the identity of the factory. The copy tool of Data Factory opens for everyone who can edit the database item |
| Save, preview or start a change data capture | the same rule: its sources in lakehouses you can open, its targets in lakehouses you can edit |
| Run a Dataflow or load a semantic model with a Power Query script; run a copy job | edit access to the item, a script that only computes on its own values, and a target in a lakehouse you can edit, or in the dataflow's own folder. A script that reads from a connector or an address needs the Scale role: in a dataflow, of the person who last saved its script and destination (one without that record is saved once by someone who has it); in a semantic model or a copy job, of the person who starts it |
| Integration runtime keys, managed private endpoints, global parameters, new factory | tenant admin |
| Use or mount a different Data Factory | tenant admin, who connects the item to it once; after that the item's own access applies |
| Use the default AI Foundry account, or another one in the deployment inventory | any signed-in user |
| Use any other AI Foundry account | tenant admin |
| Run a Data Factory pipeline from a schedule or a Copilot tool | edit access to an item bound to that pipeline, or tenant admin |
| Schedule Spark code or an ADX command | edit access to the schedule's item (for ADX: on a database of that item), or tenant admin; checked on save, on enable and on each run, for the person who last saved it. An ADX command runs with the access of the person who last saved it |
| Delete a Data Factory object with a Copilot tool | the rule for deleting it, above; managed private endpoints need a tenant admin |
| AI Foundry keys, network access, connections, model deployments, fine-tuning jobs, content filter policies, deleting an evaluation | tenant admin |
| Cancel the fine-tuning job, or run the safety check of the deployment, that Loom recorded on an item | edit access to that item |
| Upload, create, run or cancel AI Foundry batch jobs; upload, create or run evaluations | Scale role |
| Apply a self-audit fix (`/admin` or the `loom_heal` Copilot tool) | tenant admin |
| Operations copilot: pool and ADX size | Scale role |
| Operations copilot: workspace network access | tenant admin |
| Start a Defender for Cloud policy remediation | tenant admin, on this subscription or a resource in the inventory |
| Change an API Management policy (service, API, product or operation scope) | tenant admin |
| Change diagnostic settings; create, change or test action groups on `/api/monitor/*` | tenant admin |
| Create, change or test the action group of a health check | edit access to the health check, for a new group, which it then owns, or one it owns; the Scale role or a tenant admin for any other group of the deployment |
| Create an Event Hubs namespace, or add to one outside the deployment | tenant admin |
| Change a Spark pool; create, delete or restore a dedicated pool restore point; resize a capacity | Scale role |
| Pause or resume the dedicated SQL pool; start, stop or restart a compute target | Scale role |
| Create a Synapse object (pipeline, dataset, data flow, linked service, trigger, integration runtime, script, Spark job) | edit access to the item open in the page, which then owns it |
| Change, run or delete a Synapse object, or start it from a trigger or another pipeline | edit access to the item that owns it, otherwise tenant admin |
| Save or run a Synapse pipeline that uses a pipeline, dataset, data flow, linked service or Spark job, also through another pipeline or dataset, or start its trigger | edit access to an item that owns the pipeline or trigger, or tenant admin; and for each object that it uses, edit access to an item that owns it, or the Scale role. The parts it may have are those of a Data Factory object, above; others need the Scale role. Objects the installer recorded as its own are for every pipeline. A folder of the lake is in a lakehouse you can open, or edit for a sink. A name or folder that is an expression, and an object that does not exist: the Scale role |
| Test a linked service or run a notebook cell in Synapse | edit access to the item open in the page |
| Synapse integration runtime keys | tenant admin |
| Event Hubs network rules, private endpoints, geo-DR, Capture and schema groups; Event Hubs and Service Bus access policies and keys | tenant admin |
| Create an event hub, queue or topic | edit access to the item open in the page, which then owns it |
| Change, send to or peek an event hub, queue or topic | access to the item that owns it (edit to change or send, read to peek), otherwise tenant admin |
| Use an event hub as an eventstream source or destination, or as the source of a KQL data connection | the item's own hub, its workspace's shared hub, or a hub of another item you can use; otherwise tenant admin |
| Read a mirrored database's change feed in an eventstream | access to the mirrored database; the changes go to a hub of the eventstream's own |
| Preview the events of an eventstream from its KQL destination; run an alert rule on a KQL database | read access to a KQL item, on its own database, or tenant admin; a rule that names no database: tenant admin |
| Copilot tools for Synapse, API Management, the lake, warehouses and Databricks | the same as the page that does the same work, in the open item or the item named to the tool; the general healer: tenant admin |
| Change an API or product in API Management | edit access to the item that published it, otherwise tenant admin |
| API Management tier, backends, subscriptions and developer portal on `/api/apim/*` | tenant admin |
| Use, change or delete a marketplace subscription and its keys | the subscriber, otherwise tenant admin |
| Subscribe to every API, or choose the id or state of a new subscription | tenant admin |
| Set your own marketplace subscription active again | the subscriber when they suspended it themselves and the product needs no approval, otherwise tenant admin |
| Materialize an asset with a Databricks job | edit access to the job item named in the job's owner tag, otherwise tenant admin |
| Publish a Data API builder API (`dab-<item id>`, at the path `dab/<item id>` or below it) | edit access to the item; adding it to a product also needs edit access to that product |
| Submit a Spark batch job | edit access to the open Synapse item, otherwise tenant admin |
| See the runs of a Spark job definition | edit access to the item that owns it, for the runs of that definition; tenant admin for every recent run on the pool |
| The Send connection string of an eventstream's custom-app source | edit access to the eventstream, also for its workspace's shared hub |
| Create a Databricks job, pipeline, notebook, experiment, model, schema, table, view or volume | edit access to the open Databricks item, which then owns it; a metric view can also be created from a semantic model |
| Run, change, tag or delete one | edit access to the item that owns it, or tenant admin |
| Create a pipeline over an existing notebook or file, or load a file through a volume | edit access to the item that owns that notebook, file or volume, or tenant admin |
| Clusters, cluster libraries, and serving endpoints on the Databricks page; create or delete a SQL warehouse from the workspace navigator | Scale role (tenant or domain admin) |
| Run SQL, save a result as a table or clone a table on a SQL warehouse item | edit access to the item, a warehouse you may use, and access to the item that owns each table (edit access to write). A new table belongs to the open item. GRANT, a function Loom does not know, and any other statement whose tables Loom cannot tell: tenant admin |
| Query a Databricks metric view | access to the item that owns the view; at most 1000 rows |
| Create or replace a Databricks metric view | the same rule for its source, by its full name, and edit access to the item that owns the view or its schema, or a new name, which then belongs to the open item. An expression or filter that contains a query, or a function Loom does not know: tenant admin |
| Compact, cluster, clean up or analyze a Databricks table; see or save the model of a SQL warehouse item | access to the item that owns the table (edit access to change it), or tenant admin |
| Read the data classification or quality report of Databricks | the tables of items you can open, on a warehouse you may use; the monitor of one table needs access to the item that owns it; tenant admin: all tables |
| Add AI columns to a table, or run an AI function on one | access to the item that owns the table to read it, edit access to write, or tenant admin |
| Mount a Databricks catalog in a mirror item | the tables of items you can open; letting Loom read a new catalog: tenant admin |
| Create a Databricks alert from a warehouse item | edit access to the item, a warehouse you may use, and one query of tables of items you can open, by their full names; anything else: tenant admin |
| Create an Azure Monitor alert from a warehouse or dedicated SQL pool item | edit access to the item, with a template and a number; Loom writes the query for the pool behind the item. Your own query text: the Scale role. Editors of the item that created an alert can save it with the query it has |
| Run your own log query (Monitor, a health check, an activator or operations agent rule) | the Scale role. The same for a health check, its preview, and an eventstream alert on another table than that of its source. A rule that Loom writes from typed conditions for the item's own source needs edit access to its item, and shows its rows to the Scale role. The events table keeps events under the name of their source, so an alert on a source name that an eventstream you cannot open uses, or has an alert on, needs another name or the Scale role |
| Run SQL on the shared dedicated SQL pool, script an object, see its query history, import a database, change its row or column security | the Scale role, from any page, schedule or Copilot tool; for the stored query of a report, see "Run a report" and "Render a paginated report". A run as the signed-in user has that user's own rights in the pool and never continues with the Console's |
| Use one table of the shared dedicated SQL pool with a statement that Loom writes (report, semantic model, statistics, visual query, profile, API) | access to an item that recorded the table: a clone, or a table its installation created; edit access to change it. Any other table: the Scale role |
| See the names of tables and columns of the shared dedicated SQL pool (schema tree, table picker, data agent) | access to an item that recorded the object; the Scale role sees all of them |
| Give the notebook assistant the names of the serverless databases | tenant admin; for anyone else it works without them |
| Publish an API over your own SQL from a warehouse | the Scale role and edit access to the item. The view belongs to that item; a view that another item made, or that has no record, stays as it is |
| Send rows of a warehouse, or a semantic model, to the Power BI service | the rules above for the rows, under the caller's own Power BI account. When user sign-in to Power BI is turned off, the Console's account sends them: tenant admin |
| Clone a table of the shared dedicated SQL pool from a warehouse or dedicated pool item | edit access to the item, for a table that an item you can open recorded as its clone, or the Scale role; the copy belongs to the open item |
| Edit, start, stop or delete a SQL warehouse from its item | edit access to the item linked to that warehouse, or the Scale role |
| Catalogs, bindings, connections, clean rooms, external locations, storage credentials and tokens, policies, governed tags, functions, Git folders | tenant admin |
| Choose a storage location; change the owner or name of a schema or table; delete a schema or folder with its contents | tenant admin |
| Change the inputs, outputs or query of a Stream Analytics job, or test a query on it | edit access to the item that created it, or tenant admin |
| Start or stop a Stream Analytics job | the same, or the Scale role |
| Read or write an event hub from a Stream Analytics job | the hubs the item that owns the job may use, in the namespace the request names, or tenant admin; an input or output with its own access key uses that key |
| Read or write storage from a Stream Analytics job with the deployment's identity | a folder of a lakehouse you can open (edit access for an output), or tenant admin |
| Write to a KQL database from a Stream Analytics job | a database of a KQL item you can edit, or tenant admin |
| Connect a job to IoT Hub, Service Bus, SQL, Table storage or Power BI | anyone who may change the job, with the key, password or sign-in of that service; without one, tenant admin |
| Create or delete a business event type or topic | tenant admin |
| Run Copilot code | edit access to the data agent, or tenant admin |
| Run notebook cells; start, reuse or stop their session | edit access to the saved notebook, or tenant admin; a session belongs to the user who started it |
| Warm a Spark session | edit access to the open Synapse item, or tenant admin |
| Poll or reuse a notebook cell's Spark session | the user who started it, or tenant admin |
| Copilot: run KQL | read access to a KQL item, on its own database, or tenant admin; a management command needs edit access |
| Copilot: create or run a Fabric notebook, poll a Fabric job, trigger an Activator rule, refresh a Power BI dataset | tenant admin |
| API Management tier | tenant admin |
| Change or delete an alert | edit access to the item that created it, the Scale role, or tenant admin |
| Call, change, split traffic on or delete a model serving endpoint from an item | edit access to the item that created it, the Scale role, or tenant admin |
| Create a compute target, compute instance or evaluation; start, stop or delete a compute target; the capacity policy of the Data Explorer cluster; the size of the integration runtime host | Scale role |
| Start, stop or set the idle shutdown of a compute instance | the user it is assigned to, or the Scale role |
| AI Foundry projects, content safety blocklists, governance domains, catalog domains and catalog grants | tenant admin |
| Create an AutoML or command job, registered model, environment or agent; clone a run | edit access to the open machine learning or AI item, which then owns it, or the Scale role |
| Create a data asset or prompt flow | any signed-in user, under a new name; the open item then owns it |
| The data of a new data asset or an AutoML job | a folder of a lakehouse you can open, also through a datastore; a data asset or job output of an item you can open, or the Scale role; a datastore outside the lake: Scale role; a web or SAS address outside the storage accounts of the deployment; any other `azureml:` address: tenant admin |
| Run a prompt flow; read the files, metrics and traces of a run or the status of a scoring job; clone a run | read access to the item that owns it, or the Scale role; a run that an AutoML job started goes with that job |
| Details, preview and lineage of a data asset | read access to the dataset item that created it, for the preview also access to the lakehouse that holds the data; by its name: tenant admin |
| Use the shared memory of an agent | a role in the workspace the request names |
| Add a version to, save, cancel, archive, restore or delete one of these | edit access to the item that owns it, or the Scale role; saving or binding one that no item owns, with the Scale role, gives it to the open item |
| Score with a model | edit access to the model item, in the caller's own Spark session or a job the item then owns. A path to read is in a lakehouse you can open, a path to write in one you can edit; a table by its name: tenant admin |
| Run data quality rules or record matching, or read golden records | access to the item that owns the table or database (edit access to write golden records), or tenant admin. The dedicated SQL pool and the lakehouse SQL database are shared: tenant admin |
| Run the checks of a data quality item on the transform runner | the tables or the database of an item you can open, at the engine address of the deployment. The dedicated SQL pool, DuckDB and Fabric: tenant admin |
| Plan, run or apply a dbt job or transformation project, or list its environments | edit access to the item and the Scale role. Loom does not check the SQL of a model, and it runs with the identity of the Console, so the person who last saved the project needs the same access; a project without that record is saved once by someone with the Scale role. Declared sources on Databricks: tables or schemas of items you can open. Target: a Databricks schema that the item owns or creates, or a table of an item you can edit; on Synapse, a database of an item you can edit. The dedicated SQL pool, DuckDB, Fabric and a project from a Git repository: tenant admin. Materializing an asset with such a project: the same, also on a schedule |
| Compare two versions of a table | folders of lakehouses you can open |
| Read or join a feature table, or look up its rows | read access to the items that created the tables or their schemas, or tenant admin. The online table and PostgreSQL: names this item created |
| Create, publish or drop a feature table | edit access to the item that created the table or its schema, or tenant admin; a new table then belongs to the feature table item |
| Delete a shortcut whose table is in a warehouse | edit access to the lakehouse and use of that warehouse; without it the shortcut stays, with the reason |
| Traces of the AI Foundry hub | Scale role |
| Monitors and constraints of a table | access to the item that owns the table, edit access to change them. A new monitor also needs its output schema, and writes its dashboard to its own folder or one of an item you can edit |
| Run SQL that a Slate app or scorecard holds | access to the item, for files of the lakehouses in its workspace that you can open, and the information schema; any other table or view: tenant admin |
| Run a report, semantic model or code report over the SQL endpoint | files of the lakehouses you can open, and the tables of the model. Other SQL of its own: in a semantic model, a tenant admin; in a report or code report, the Scale role, of the person who opens it or of the one who last saved its query. A query without that record is saved once by someone who has the role. Refreshing the imported copy of a report's own query always goes by who last saved it. Building a report from such a query, or profiling one in a dataflow: the Scale role. KQL in a code report runs on the database of the workspace |
| Query governed metrics, on the page, in a report or through an embed token | tenant admin |
| Create, preview or refresh a materialized lake view; list tables of the lake in Copilot or OneLake security; promote a SQL endpoint | folders of a lakehouse you can open (edit access to write) |
| Create, change or drop a database, view, data source or credential of the serverless SQL pool | tenant admin |
| See the databases and users of the Data Explorer cluster in an eventhouse | the item's own database; the others: the Scale role |
| List the schemas a data loss prevention policy can name | tenant admin |
| Clone, snapshot or read the history of a warehouse table in the lake | a folder of a lakehouse you can open (edit access for the target of a clone), or tenant admin |
| The result cache of the dedicated SQL pool | Scale role |
| Add, mount or remove a data share provider or its catalog; run your own SQL in the share explorer | tenant admin; reading a mounted share by table is open to any signed-in user |
| Run a metric view on the shared dedicated SQL pool | the Scale role; compiling one is open to any signed-in user |
| Query the streaming SQL engine; change its materialized views, sources and sinks | read access to the open streaming SQL item to query, edit access to change. Reading a view or source, also into a new view or sink, needs access to the item that created it, and dropping a view edit access to that item. A sink writes to a lakehouse folder you can edit. Other statements and objects: tenant admin |
| Alerts, monitoring and column security of a SQL warehouse item | access to the item (edit access to change), and a warehouse the caller may use. When a request names none, Loom takes the first of those |
| See the query text and user names in the monitoring of the dedicated SQL pool or a SQL warehouse of the deployment | the Scale role |
| List the tables, masks and filters of a catalog | edit access to the SQL warehouse item; the list shows the tables of items you can open, and the schemas of a catalog that holds one of them |
| Mask or filter a table, or remove or verify that | edit access to the item that owns the table, or tenant admin; each table gets a function of its own |
| See the query text of an Azure Monitor alert (Monitor page, item page or Copilot) | access to an item that created it, or the Scale role |
| Copilot: list the tables of a KQL database or read a schema | read access to a KQL item, on its own database, or tenant admin |
| Download the VPN client profile | tenant admin |
| Preview a Data API, as `anonymous` | REST: read access to its item; GraphQL: edit access |
| Preview a Data API under another role | REST: edit access to the item, for an entity that only this item defines and a role the entity grants, as last applied to the runtime by a tenant admin; GraphQL, or anything else: tenant admin |
| Send a test call to an API | an active subscription of yours to the API or one of its products, edit access to the item that published it, or tenant admin. When versions share a path, this applies to the version the request asks for |
| Subscribe again to a product or API after a tenant admin suspended, cancelled or rejected a subscription of yours to it | tenant admin approval |
| Name an IoT hub, event hub, Service Bus namespace or resource group in a request | resources in the deployment inventory; any other: tenant admin |
| Metrics, utilization, diagnostics and capacity size | only resources in the deployment inventory |
| Load files into a warehouse (`COPY INTO`), or browse for them | edit access to the warehouse and the Scale role to load, read access to browse; and a folder of a lakehouse you can open; tenant admin: any path |
| Save the roles of a semantic model | edit access to the model, and what putting them in place needs, in the next rows. Without that nothing is saved |
| Put roles or row and column rules on the shared dedicated SQL pool, or test one there | Scale role. Row and column rules of an item are saved, and apply in Loom, without it |
| Apply those roles to Databricks tables, or test one there | edit access (read access to test) to an item that created each table, or tenant admin |
| Change or test roles kept in Analysis Services or Power BI; refresh a model in Analysis Services or change its schedule; deploy from the model workspace pane to Analysis Services or Fabric; any other change of a live Analysis Services model | tenant admin. For others the change is saved in Loom where Loom keeps it, and the page says that the live model was not changed |
| Read Analysis Services through fields that Loom puts into a query (report visuals, model lists) | access to the item, on the model that the deployment names (`LOOM_AAS_DATABASE`); any other model: tenant admin |
| Run DAX that you write, or that an assistant or a model test writes, on that model | Scale role |
| Open a dashboard tile with a DAX query on that model | access to the dashboard, when the person who wrote the query has the Scale role. A tile without that record runs for people with the Scale role; it gets a record when one of them saves the query with a change |
| Set the incremental refresh policy of a model in Analysis Services | edit access to the model and tenant admin |
| Open or change the model page of a semantic model, or the Loom tiles of a dashboard | access to the item (edit access to change it), or a Power BI object that your own account can open |
| Ask a data agent about a warehouse, a metric view or a lakehouse | the Scale role, of the person who asks; without it, a query over the lakehouses in the workspace of the source that you can open: their Delta tables by name (the name must fit exactly one table, without a schema, and no part of a WITH clause may have it too) and their files by path. A view that someone recorded in the serverless pool is for the Scale role |
| Render a paginated report | access to the report. Its SQL runs when the person who last saved the definition (RDL) has the Scale role; a report without that record is saved once by someone who has it. A changed definition in the request: edit access and the Scale role. An `asazure://` source: tenant admin |
| Preview a data set of a paginated report on the SQL servers of the deployment | edit access to the report and the Scale role |
| Fabric items and workspaces | your own Fabric account. Loom's account acts for a tenant admin, in the workspace that the deployment names for its installers, and in a workspace that a tenant admin approved. In the installers' workspace, Loom changes an existing object only for the item that recorded it |
| Install an app into other resources than those of the deployment (`targetOverrides`), or set the deployment rules of a pipeline stage | tenant admin. Anyone who can use the pipeline may clear its rules; a deployment uses rules that a tenant admin saved |
| Access lists and lineage of a Fabric workspace, access lists of the catalog | tenant admin |
| Activators on Fabric | access to the item or its workspace (edit access to change it), then your own Fabric account |
| Send rows to Dataverse with an activation sync | your own account when you press Run. A run that a data change starts: a tenant admin saved the sync with its present source, destination and mapping |
| Power BI: workspaces, reports, datasets, dashboards, scorecards, access, data sources, endorsement, deployment pipelines, a new model, also from the page of an item | your own Power BI rights, with your own account; Loom's account acts for a tenant admin only |
| Preview the Gold table of a Direct Lake model | access to the model, and the folder in a lakehouse you can open |
| Power Platform: change or delete an app, connection, environment or solution; run, change or delete a flow; train, publish or use an AI model | your own Power Platform roles, with your own account; Loom's account also acts for a tenant admin |
| Copilot Studio agents with their knowledge, topics, actions, channels and figures; Dataverse tables with their columns, keys, views and rows | your own roles, with your own account; Loom's account acts for people with access to the item that created the agent or table (edit access to change it), and for a tenant admin |
| Create an agent or table with Loom's account | edit access to the open item, which then owns it, or tenant admin |
| Test chat with an agent | the same read access to that agent. A Direct Line secret belongs to one agent in one environment |
| Fabric deployment pipelines, Git connections and lakehouse shortcuts | tenant admin to change them; your own Fabric account to read them |
| Add a glossary term | edit access to the open item, or tenant admin; linking it: the open item's own Purview entry, or tenant admin |
| Register something in Purview | edit access to the item, to the item that created the table, or to the item connected to the database; Fabric items: tenant admin |

An item connected to a different factory before this rule applied opens again
after a tenant admin selects the factory and binds it, or mounts it again.

Loom records on an item each event hub, queue, topic, Synapse object, installed
notebook, alert and serving endpoint that the item creates. That record is what "owns" means
above. A new object of Data Factory or Synapse is recorded right before Loom creates it. For the
pipeline of a new data pipeline or practice item, Loom creates the pipeline first and then
stores the item with its record; the name of that pipeline ends with the id of the item. Creating one under a name that is in use is refused with a 409, except
for a tenant admin; an installed pipeline or notebook then gets a name of its
own. Deleting an item deletes the objects it recorded and keeps the others.
Its alerts and serving endpoints also stay, for people with the Scale role, and so do
its Data Factory objects other than the pipeline of a pipeline item. That pipeline is
deleted only in the factory of the receipt and only when the item owns it there.

The delete in the editor of a data pipeline looks in the factory that the item publishes to
and in the factory of this deployment. It keeps the item when Data Factory does not delete
the pipeline, for example because a trigger uses it: stop and delete the trigger first.
`DELETE /api/items/{type}/{id}` and the delete of a workspace remove their items even when an
object stays, and their answers list what stayed. The first also has a `warning` for an object
that could not be deleted, and for a pipeline that stayed because the item has no install
receipt for it or did not create it.

A Data Factory object also belongs to an item without that record when its name has the
whole id of the item. A pipeline belongs to a data pipeline item that publishes under a
name ending with its id, and to an item whose provisioning receipt names it. A pipeline
that someone only bound an item to belongs to no item.

A pipeline item binds itself to a Data Factory only in the resource groups of the
deployment. Copilot tools that the agent runtime calls get the tenant, the groups
and the sign-in method of the user from the Console, and refuse without them.

Objects from before Loom kept this record belong to no item:

- A table of the shared dedicated SQL pool is for the Scale role.
- A feature table is for a tenant admin. When one of them saves it, it becomes
  that item's own.
- An alert or a model serving endpoint can be used by a tenant admin or someone
  with the Scale role. When one of them saves the alert, or binds the endpoint
  to a model serving item, it becomes that item's own and its editors can use it.
- An action group is changed or tested by a tenant admin or someone with the
  Scale role. When one of them saves it on a health check, it becomes that
  item's own.
- A record of a serving endpoint without its resource group still counts, unless
  two workspaces of that name are configured.
- A Data API preview runs only as `anonymous` for editors until a tenant admin
  applies the entities again.
- An eventstream's dedicated hub keeps streaming, and its editors can still use
  it when the provisioning receipt names it. A tenant admin deletes it.
- A Synapse pipeline or notebook named by the item's provisioning receipt stays
  with that item. A tenant admin changes, runs or deletes every other Synapse
  object. When a tenant admin binds a pipeline to an item, the item owns it.
- A tenant admin manages the other event hubs, queues and topics.

## Honest gates (⚠, never ❌)

- Group provisioning disabled / un-consented → 503 with the exact remediation
  (LOOM_DOMAIN_GROUP_PROVISIONING + Group.ReadWrite.All + admin consent).
- DLZ panes for non-admins → 403 naming the /admin/permissions Domain access
  path (scale `/api/admin/scaling/*`, cost + monitor `/api/admin/capacity/*`).
- Domains always work via the legacy `admins[]` / `contributors` model when no
  Entra groups are bound — no Fabric dependency, Azure-native default.
