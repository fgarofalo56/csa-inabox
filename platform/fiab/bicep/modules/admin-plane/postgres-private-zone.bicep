// CSA Loom — admin-plane/postgres-private-zone.bicep
// The hub VNet's privatelink.postgres.<suffix> zone, declared here ONLY for the
// phase where the DuckLake catalog store (which normally owns it) is not deployed
// but a Postgres server with a private endpoint is: the Airflow metadata DB and
// the Weave graph store (Weave also deploys on the apps-off phase of the
// two-phase path).
//
// ZONE-COLLISION CONTRACT: Azure allows ONE link per VNet per zone and rejects a
// second same-named zone linked to the same VNet. So this module is deliberately
// byte-compatible with data-plane/ducklake-catalog-postgres.bicep: the same zone
// name derivation and the same link name (`link-` + uniqueString(vnetId)). When
// DuckLake later deploys into the same resource group it re-PUTs these same two
// resources instead of colliding. The orchestrator declares this module only when
// DuckLake is not active, so the two never deploy in the same apply.

targetScope = 'resourceGroup'

param hubVnetId string

param complianceTags object = {}

// Commercial PG suffix differs from the SQL suffix; sovereign suffixes coincide.
// Identical derivation to ducklake-catalog-postgres.bicep.
#disable-next-line no-hardcoded-env-urls
var pgHostSuffix = environment().suffixes.sqlServerHostname == '.database.windows.net' ? '.database.azure.com' : environment().suffixes.sqlServerHostname

resource zone 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: 'privatelink.postgres${pgHostSuffix}'
  location: 'global'
  tags: complianceTags
}

resource link 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: zone
  name: 'link-${uniqueString(hubVnetId)}'
  location: 'global'
  tags: complianceTags
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: hubVnetId
    }
  }
}

output privateDnsZoneId string = zone.id
