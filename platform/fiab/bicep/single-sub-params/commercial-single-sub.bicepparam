// CSA Loom single-sub DLZ unit - Commercial parameters for single-sub.bicep (#5905).
// Region and boundary follow commercial-full.bicepparam. hubCoordinates comes from the tenant
// deployment's topologyManifest.hub; deploy-single-sub.yml exports it as LOOM_HUB_COORDINATES_JSON.
// Supported-in-code; no Commercial receipt exists until deploy-single-sub.yml has run.

using '../single-sub.bicep'

param location = 'eastus2'
param boundary = 'Commercial'
param hubCoordinates = json(readEnvironmentVariable('LOOM_HUB_COORDINATES_JSON', '{}'))
param adminEntraGroupId = readEnvironmentVariable('LOOM_ADMIN_ENTRA_GROUP_ID', '')
param databricksAccountId = readEnvironmentVariable('LOOM_DATABRICKS_ACCOUNT_ID', '')
param containerPlatform = 'containerApps'
param capacitySku = 'F8'
param powerBiSku = 'F64'
param databricksUnityCatalogEnabled = true
param databricksSqlWarehouseEnabled = true
param adxEnabled = true
