// CSA Loom Health Data Services (LHDS) - IL5 parameters for health.bicep.
// Supported-in-code only: deploy-health.yml does NOT offer IL5, and no IL5 deploy
// has ever run. healthEnabled stays false here. The control plane defaults to the
// stamp AKS cluster at IL5 (controlPlane=aks), independent of containerPlatform,
// which is containerApps in il5.bicepparam.
// Keys of healthConfig / controlPlaneConfig are documented in health.bicep.

using '../health.bicep'

param location = 'usgovvirginia'
param boundary = 'IL5'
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
