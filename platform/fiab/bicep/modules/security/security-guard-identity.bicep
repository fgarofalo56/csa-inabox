// The security guard's identity (security-guard-job.bicep), in the guard's own resource group.

targetScope = 'resourceGroup'

@description('Region.')
param location string

@description('Compliance tags.')
param complianceTags object

resource guard 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-guard-${location}'
  location: location
  tags: complianceTags
}

@description('Object id of the identity.')
output principalId string = guard.properties.principalId
