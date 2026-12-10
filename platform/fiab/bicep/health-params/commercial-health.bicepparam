// CSA Loom Health Data Services (LHDS) - Commercial parameters for health.bicep.
// healthEnabled is false here and stays false in the file: deploy-health.yml passes
// healthEnabled=true on the command line, so merging this file deploys nothing.
// Keys of healthConfig / controlPlaneConfig are documented in health.bicep.
// Supported-in-code; no Commercial receipt exists until deploy-health.yml has run.

using '../health.bicep'

// centralus, not eastus2: in this subscription eastus2 is Postgres Flexible offer-restricted
// (list-skus returns no editions) and AKS rejects zone 1 there (run 43067631148). centralus is
// also where the hub rg-csa-loom-admin-centralus lives.
param location = 'centralus'
param boundary = 'Commercial'
param healthEnabled = false
param healthConfig = {
  stampName: 'dev01'
  profile: 'dev'
  // #5627: autoscaling engines node pool (tenant FHIR/DICOM engines), bounds in nodes. min 1 keeps tenant create from waiting on a scale-up.
  enginesPoolMin: 1
  enginesPoolMax: 3
  // #5555 (W3-4): deliver the DICOM engine images to this stamp's control plane. Commercial dev01 ONLY (operator decision 2026-12-02);
  // Gov is supported-in-code and never exercised (#5123).
  dicomEngine: true
  // #5691 (operator decision 2026-12-10): Free AKS tier on this dev stamp (no API-server uptime SLA). Gov files and any non-dev
  // stamp keep the Standard default by NOT setting this key.
  aksTier: 'Free'
}
