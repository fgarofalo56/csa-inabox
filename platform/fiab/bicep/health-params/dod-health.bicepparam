// CSA Loom Health Data Services (LHDS) - DoD parameters for health.bicep. SUPPORTED-IN-CODE ONLY, NEVER EXERCISED (D3):
// deploy-health.yml does not offer DoD, no DoD deploy has run, What-If was not run. health.bicep resolves DoD as IL5.
// Keys of healthConfig / controlPlaneConfig are documented in health.bicep.

using '../health.bicep'

param location = 'usgovvirginia'
param boundary = 'DoD'
param healthEnabled = false
param healthConfig = {
  stampName: 'dev01'
  profile: 'dev'
  // #5627: autoscaling engines node pool (tenant FHIR/DICOM engines), bounds in nodes. min 1 keeps tenant create from waiting on a scale-up.
  enginesPoolMin: 1
  enginesPoolMax: 3
  location: 'usgovarizona'
  // usgovarizona has no availability zones: AKS preflight failed with AvailabilityZoneNotSupported
  // ("The zone(s) '1' for resource 'system' is not supported. The supported zones for location 'usgovarizona' are ''", run 50852996195, #5898).
  useAvailabilityZones: false
  pairedLocation: 'usgovtexas'
  postgres: 'enabled'
  // #5555: the DICOM engine is not delivered here. #5123 owns the Gov receipt; until it lands this stays false (supported-in-code, never exercised).
  dicomEngine: false
}
