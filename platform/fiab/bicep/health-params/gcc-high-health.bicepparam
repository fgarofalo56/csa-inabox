// CSA Loom Health Data Services (LHDS) - GCC-High parameters for health.bicep.
// healthEnabled is false here and stays false in the file: deploy-health.yml passes
// healthEnabled=true on the command line, so merging this file deploys nothing.
// Keys of healthConfig / controlPlaneConfig are documented in health.bicep.
// Gov defaults: usgovarizona primary (zone-redundant PostgreSQL HA) paired with
// usgovtexas; usgovvirginia is offer-restricted for PostgreSQL on the measured
// subscription. PostgreSQL resolves to the v4 SKU generation (Gov has no v5 E-series).
// Supported-in-code; no GCC-High receipt exists until deploy-health.yml has run.
//
// FHIR base through Front Door (#5495, fhirViaFrontDoorEnabled, default true since the Commercial live receipt, deploy-health run 46570027031). GCC-High takes the SAME branch as Commercial:
// there is no boundary term, and the Front Door profile is resolved by deploy-health.yml in the hub resource group. Front Door
// Premium exists in Azure Government, but a Front Door Private Link to a Private Link Service that AKS creates on an internal
// load balancer in usgovarizona is UNMEASURED: no deploy has exercised it, and Learn does not state its availability for that
// region. Treat it as supported-in-code, never exercised (cloud-parity.md) until a deploy-health GCC-High run has produced the
// receipt (Private Link Service Succeeded, connection Approved, /{tenant}/fhir/metadata 200 through the Front Door host).
// IL5 / DoD have no Front Door profile (health-params/il5-health.bicepparam) and keep the stamp ingress URL with its self-signed
// certificate (supported-in-code, warning).

using '../health.bicep'

param location = 'usgovvirginia'
param boundary = 'GCC-High'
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
  // PostgreSQL Flexible measured available in usgovarizona (W0-RECEIPT s4.1b); the Gov
  // main.bicep param files hold postgresQuotaAvailable=false as an Airflow posture hold.
  postgres: 'enabled'
  // #5555: the DICOM engine is not delivered here. #5123 owns the Gov receipt; until it lands this stays false (supported-in-code, never exercised).
  dicomEngine: false
}
