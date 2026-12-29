// CSA Loom single-sub DLZ unit - GCC-High parameters for single-sub.bicep (#5905).
// Region and boundary follow gcc-high.bicepparam (Databricks Unity Catalog / SQL warehouse and ADX
// are off there). hubCoordinates comes from the tenant deployment's topologyManifest.hub;
// deploy-single-sub.yml exports it as LOOM_HUB_COORDINATES_JSON.
// Supported-in-code; no GCC-High receipt exists until deploy-single-sub.yml has run.

using '../single-sub.bicep'

param location = 'usgovvirginia'
param boundary = 'GCC-High'
param hubCoordinates = json(readEnvironmentVariable('LOOM_HUB_COORDINATES_JSON', '{}'))
param adminEntraGroupId = readEnvironmentVariable('LOOM_ADMIN_ENTRA_GROUP_ID', '')
param databricksAccountId = readEnvironmentVariable('LOOM_DATABRICKS_ACCOUNT_ID', '')
param containerPlatform = 'containerApps'
// Private by default, like params/gcc-high.bicepparam. LOOM_PUBLIC_EDGE_ENABLED=true turns the public parts back on.
param privateEstate = !bool(readEnvironmentVariable('LOOM_PUBLIC_EDGE_ENABLED', 'false'))
param capacitySku = 'F8'
param powerBiSku = 'F64'
param databricksUnityCatalogEnabled = false
param databricksSqlWarehouseEnabled = false
param adxEnabled = false
// Same switch as params/gcc-high.bicepparam: PostgreSQL Flexible Server is not offered to every Gov subscription.
param postgresQuotaAvailable = bool(readEnvironmentVariable('LOOM_POSTGRES_QUOTA_AVAILABLE', 'false'))
