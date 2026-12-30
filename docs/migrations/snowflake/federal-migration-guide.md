# Federal Migration Guide: Snowflake to Azure Government

!!! info "Comparative positioning note"
    This document is written from the
    perspective of Microsoft Azure, Cloud Scale Analytics, and CSA Loom. Any
    description of third-party or competing products, services, pricing, or
    capabilities is derived from **publicly available documentation and sources**
    believed accurate at the time of writing, and is provided for **general
    comparison only**. We do not claim expertise in, or authority over, any
    non-Microsoft product or service; the respective vendor's official
    documentation is the authoritative source for their offerings, which may
    change over time. Nothing here is intended to disparage any vendor — where a
    competing product has genuine advantages, we aim to note them honestly.
    Verify all third-party details against the vendor's current official
    documentation before making decisions.


**Status:** Authored 2026-04-30
**Audience:** CISO, AO (Authorizing Official), ISSM, compliance officers, acquisition leads, federal program managers
**Scope:** Snowflake and Azure Government authorizations, Snowflake Gov region limitations, IL coverage gaps, procurement path, ATO strategy

---

## 1. What the compliance difference is

Snowflake is available in US government regions, including one on Azure Government, and that region is authorized at FedRAMP High. An earlier version of this guide said Snowflake Government held FedRAMP Moderate only. That was wrong.

FedRAMP High alone is therefore not a reason to leave Snowflake. These four differences are:

1. **IL4 and IL5 on Azure.** Snowflake lists no DoD impact level for its Azure Government region. Its IL4 and IL5 regions are on AWS GovCloud. A DoD customer that must stay on Azure has no Snowflake option at those levels.
2. **Data Clean Rooms.** Snowflake does not offer them in government deployments.
3. **Cortex on Azure Government.** From the Azure Government region, Cortex inference runs on AWS. Snowflake says that traffic crosses the public internet over mutual TLS 1.3. `AI_COMPLETE` is the only function its availability table lists for that region.
4. **A governed catalog on Azure Government.** Databricks Unity Catalog is not available in the existing Azure Government regions. CSA Loom ships its own catalog, Loom Unity, for those customers.

---

## 2. Authorizations by region

### Snowflake

| Region | Cloud | Snowflake's stated authorizations |
| --- | --- | --- |
| US Gov Virginia (FedRAMP High Plus) | Azure Government | FedRAMP High, ITAR, TX-RAMP Level 2. No DoD impact level is listed |
| US Gov Virginia (older deployment) | Azure Government | End of life. Snowflake will decommission it at the beginning of 2027 |
| US Gov East 1 (FedRAMP High Plus) | AWS GovCloud | FedRAMP High, DoD IL4, ITAR |
| US Gov West 1 (FedRAMP High Plus) | AWS GovCloud | FedRAMP High, DoD IL4, ITAR |
| US Gov West 1 (DoW) | AWS GovCloud | DoD IL5, ITAR |

Snowflake also has two commercial regions, US East (N. Virginia) and US West (Oregon), with FedRAMP Moderate support.

### Azure Government

The US Gov regions (Arizona, Texas, Virginia) hold FedRAMP High, DoD IL2, IL4 and IL5 authorizations. Scope is set service by service, and not every service reaches IL5. Check each one in [Azure services by compliance boundary](../../fiab/boundary-service-matrix.md) before it goes into an ATO package.

Sources, fetched 2026-12-30: [Snowflake regions](https://docs.snowflake.com/en/user-guide/intro-regions), [Snowflake Data Clean Rooms](https://docs.snowflake.com/en/user-guide/cleanrooms/introduction), [Cortex cross-region inference](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cross-region-inference), [Cortex AI function availability](https://docs.snowflake.com/en/user-guide/snowflake-cortex/aisql-regional-availability), [Azure Government audit scope](https://learn.microsoft.com/en-us/azure/azure-government/compliance/azure-services-in-fedramp-auditscope).

### What this means for your ATO

1. **Find out which Snowflake region your account is in.** The older US Gov Virginia deployment shuts down at the beginning of 2027, so that account has to move either way.
2. **If FedRAMP High is your requirement,** Snowflake's FedRAMP High Plus regions meet it. Decide on cost, features and the differences in section 1.
3. **If you need IL4 or IL5 and must stay on Azure,** Snowflake has no region for you.

### csa-inabox control coverage

csa-inabox provides:

- **NIST 800-53 Rev 5 mappings** -- `csa_platform/csa_platform/governance/compliance/nist-800-53-rev5.yaml`
- **Control narratives** -- `docs/compliance/nist-800-53-rev5.md`
- **Bicep modules with control evidence** -- Each infrastructure module references its control IDs
- **Tamper-evident audit chain (CSA-0016)** -- Exceeds AU (Audit) family requirements
- **Purview classification automation** -- Addresses RA (Risk Assessment) and SI (System Information) controls

---

## 3. DoD Impact Level coverage

### IL4 (Controlled Unclassified Information)

| Requirement                     | Snowflake Gov               | Azure Government                | Notes                       |
| ------------------------------- | --------------------------- | ------------------------------- | --------------------------- |
| FedRAMP High baseline           | Met in the High Plus regions | Met                             | Required for IL4            |
| DoD IL4 authorization           | AWS GovCloud regions only; none listed on Azure | US Gov regions, per service | Container Apps is not in IL4 scope |
| Encryption at rest (FIPS 140-2) | Yes                         | Yes (HSM via Key Vault Premium) | Both meet this              |
| PIV/CAC authentication          | Via SAML to agency IdP      | Native Entra ID + PIV           | Entra natively supports PIV |
| Data residency (CONUS)          | Snowflake Gov region        | Azure Gov (physically separate) | Both meet this              |

### IL5 (Higher sensitivity CUI + mission-critical)

| Requirement                         | Snowflake Gov                   | Azure Government                   | Notes                            |
| ----------------------------------- | ------------------------------- | ---------------------------------- | -------------------------------- |
| FedRAMP High baseline               | Met in the High Plus regions; not listed for the DoW region | Met | Required for IL5 |
| Dedicated infrastructure            | Separate DoW region on AWS GovCloud | Azure Gov isolated from commercial | Azure Gov is physically separate |
| National security background checks | Unknown for Snowflake ops staff | Microsoft Gov ops staff cleared    | Required for IL5                 |
| Service-level IL5 authorization     | US Gov West 1 (DoW) on AWS only; **no Azure region** | Per service; Purview and Container Apps are not in IL5 scope | See [the boundary matrix](../../fiab/boundary-service-matrix.md) |

### IL6 (Classified)

Neither Snowflake nor csa-inabox addresses IL6. IL6 covers data classified up to Secret and needs a Secret cloud such as Azure Government Secret.

---

## 4. Snowflake Gov region limitations

Snowflake documents these limits for its government regions:

| Limit | Detail |
| --- | --- |
| Account creation | You cannot create the first account yourself. Snowflake provisions it |
| Who may use them | US government customers and contractors only, unless Snowflake agrees otherwise |
| Event notifications | Not allowed to or from commercial regions |
| Data Clean Rooms | Not available in government deployments |
| Cortex from Azure Government | Runs on AWS through cross-region inference, over the public internet with mutual TLS 1.3 |

Snowflake also says some commercial features may be missing or different in these regions, without listing them all. Earlier versions of this guide rated Snowpark, Snowpipe Streaming, Cortex Search and other features here without a source. Those ratings were removed. Confirm each feature you use with Snowflake for your own region.

Sources are listed in section 2.

---

## 5. CMMC 2.0 Level 2 considerations

### For DIB primes and subcontractors

CMMC 2.0 Level 2 requires compliance with all 110 practices in NIST SP 800-171 Rev 2. The data platform must support these practices.

| CMMC domain                             | Snowflake support                | csa-inabox support                                     | Advantage                 |
| --------------------------------------- | -------------------------------- | ------------------------------------------------------ | ------------------------- |
| Access Control (AC)                     | RBAC, MFA, network policies      | Entra RBAC, MFA, Conditional Access, Private Endpoints | Azure (identity-centric)  |
| Audit & Accountability (AU)             | Query history, access history    | Azure Monitor + Purview audit + tamper-evident chain   | Azure (tamper-evident)    |
| Configuration Management (CM)           | Snowflake-managed infra          | Bicep IaC with drift detection                         | Azure (IaC-managed)       |
| Identification & Authentication (IA)    | Username/password, key pair, SSO | Entra ID with PIV/CAC, managed identities              | Azure (PIV-native)        |
| Incident Response (IR)                  | No built-in IR tooling           | Azure Sentinel integration                             | Azure (SIEM-integrated)   |
| Media Protection (MP)                   | Encryption at rest               | Encryption + FIPS 140-2 L3 HSM + soft delete           | Azure (HSM-backed)        |
| Physical Protection (PE)                | Snowflake-managed datacenters    | Azure Gov datacenters (cleared ops)                    | Azure (dedicated Gov)     |
| Risk Assessment (RA)                    | Manual assessment                | Purview auto-classification + vulnerability scanning   | Azure (automated)         |
| System & Communications Protection (SC) | TLS, encryption                  | Private Endpoints + TLS + customer-managed keys        | Azure (network isolation) |
| System & Information Integrity (SI)     | Limited                          | Azure Defender + Purview + Content Safety              | Azure (defense-in-depth)  |

csa-inabox documents CMMC mappings in `csa_platform/csa_platform/governance/compliance/cmmc-2.0-l2.yaml` with narratives in `docs/compliance/cmmc-2.0-l2.md`.

---

## 6. HIPAA considerations

For HHS, IHS, tribal health, and healthcare-adjacent agencies:

| HIPAA safeguard            | Snowflake               | csa-inabox                                       |
| -------------------------- | ----------------------- | ------------------------------------------------ |
| BAA available              | Yes                     | Yes (Microsoft BAA)                              |
| PHI encryption at rest     | Yes                     | Yes (FIPS 140-2 L3 HSM)                          |
| Access controls on PHI     | RBAC + masking policies | Purview PHI classification + UC masking          |
| Audit trail for PHI access | Access history          | Tamper-evident audit + Purview audit             |
| PHI de-identification      | Manual                  | Purview auto-classification + masking automation |
| Minimum necessary standard | Manual role design      | Classification-driven access (automated)         |

See `examples/tribal-health/` for the IHS / tribal health worked implementation and `csa_platform/csa_platform/governance/compliance/hipaa-security-rule.yaml` for the control mapping.

---

## 7. Procurement path

### Federal acquisition vehicles

| Vehicle                           | Snowflake availability | Azure availability                     |
| --------------------------------- | ---------------------- | -------------------------------------- |
| GSA Schedule (IT 70)              | Yes                    | Yes                                    |
| GSA MAS (Multiple Award Schedule) | Yes                    | Yes                                    |
| BPA (Blanket Purchase Agreement)  | Agency-specific        | Agency-specific                        |
| Azure Enterprise Agreement (ELA)  | N/A                    | Yes (many agencies have existing ELAs) |
| SEWP V                            | Yes                    | Yes                                    |
| NASA GWAC                         | Yes                    | Yes                                    |
| DISA milCloud                     | No                     | Yes (Azure Gov is in milCloud catalog) |

### Cost comparison for procurement

| Factor                | Snowflake Gov                    | Azure Gov                                          |
| --------------------- | -------------------------------- | -------------------------------------------------- |
| Initial contract      | Credit commit (typically annual) | Consumption-based or reserved capacity             |
| Pricing model         | Credits per hour per warehouse   | Per-service consumption                            |
| Contract flexibility  | Credit commits lock in spend     | Consumption adjusts to usage                       |
| Existing entitlements | Unlikely                         | Many agencies have Azure ELA credits               |
| Migration funding     | N/A                              | Microsoft may fund migration professional services |

### Procurement timeline

| Phase                   | Duration    | Actions                                                  |
| ----------------------- | ----------- | -------------------------------------------------------- |
| Market research         | 2-4 weeks   | Compare Snowflake Gov vs Azure Gov for your requirements |
| Requirements definition | 2-4 weeks   | Document impact level and cloud requirement; map to PWS/SOO |
| Solicitation            | 4-8 weeks   | RFQ or task order under existing vehicle                 |
| Evaluation              | 2-4 weeks   | Technical evaluation + cost comparison                   |
| Award                   | 1-2 weeks   | Contract award                                           |
| Migration               | 24-32 weeks | See [master playbook](../snowflake.md) Phase 0-7         |

**Tip:** If your agency has an existing Azure ELA, procurement is often a task order modification rather than a new solicitation.

---

## 8. ATO strategy

### Approach A: Inherit Azure Gov authorization

The fastest path to ATO:

1. **Inherit** Azure Government's FedRAMP High authorization as the cloud service provider (CSP) authorization
2. **Document** customer-responsible controls in your System Security Plan (SSP)
3. **Implement** csa-inabox control mappings (NIST 800-53 YAML + Bicep modules)
4. **Evidence** controls using Azure Monitor, Purview audit, tamper-evident chain
5. **Assess** with your 3PAO or agency security team

**Timeline:** 8-16 weeks for the ATO documentation (can run in parallel with migration Phases 1-3)

### Approach B: Reciprocity from existing Azure ATO

If your agency already has an ATO for an Azure Government system:

1. **Leverage** the existing Azure ATO as a reciprocal authorization
2. **Document** the data platform as an extension of the existing system
3. **Evidence** the additional controls specific to the data platform
4. **Brief** the AO on the incremental risk

**Timeline:** 4-8 weeks (reduced scope because Azure is already authorized)

### Approach C: Continuous ATO (cATO)

For agencies with a continuous ATO program:

1. **Add** the data platform to the continuous monitoring scope
2. **Configure** automated control testing (Azure Policy, Purview scans)
3. **Feed** results into your cATO dashboard
4. **Maintain** ongoing authorization through automated evidence

csa-inabox's compliance-as-code approach (YAML + Bicep + automated scanning) is well-suited to cATO programs.

### ATO documentation deliverables

| Deliverable                           | Source                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------- |
| System Security Plan (SSP)            | Template + csa-inabox control narratives                                |
| Control Implementation Summary (CIS)  | `csa_platform/csa_platform/governance/compliance/nist-800-53-rev5.yaml` |
| POA&M (Plan of Action and Milestones) | Generated from gap analysis                                             |
| Continuous Monitoring Plan            | Azure Monitor + Purview + tamper-evident audit                          |
| Incident Response Plan                | Azure Sentinel integration + agency IR procedures                       |
| Contingency Plan                      | ADLS GRS + Databricks DR + backup procedures                            |
| Privacy Impact Assessment (PIA)       | Purview auto-classification findings                                    |

---

## 9. Data residency and sovereignty

### Snowflake Gov data residency

- Data resides in the government region the account was created in: US Gov Virginia on Azure Government, or US Gov East 1 or US Gov West 1 on AWS GovCloud
- Snowflake manages the infrastructure; customer has limited visibility into physical location
- Cortex inference from the Azure Government region is processed on AWS in the United States

### Azure Gov data residency

- Data resides in Azure Government datacenters (physically separate from commercial Azure)
- Azure Government is a separate cloud instance, not a logical partition
- Multiple Azure Gov regions available (US Gov Virginia, US Gov Texas, US Gov Arizona, etc.)
- Cross-region replication available for disaster recovery
- Tenant-binding ensures data cannot leave the Azure Gov boundary

### ITAR compliance

Both Snowflake Gov and Azure Gov support ITAR data residency. Azure Gov's advantage is:

- Physically separate infrastructure (not shared with commercial)
- Cleared operations personnel in Azure Gov datacenters
- Three Azure regions for DR without leaving Azure Government; Snowflake has one on Azure Government

---

## 10. Risk register

Document these risks in your migration risk register:

| Risk ID | Risk                                                  | Likelihood | Impact   | Mitigation                                                                      |
| ------- | ----------------------------------------------------- | ---------- | -------- | ------------------------------------------------------------------------------- |
| R-001   | Snowflake contract lock-in prevents timely migration  | Medium     | High     | Review contract terms; negotiate exit clause; begin migration before renewal    |
| R-002   | Partner agencies cannot consume Delta Sharing         | Low        | Medium   | Delta Sharing is open protocol; provide pandas/DuckDB client guide              |
| R-003   | FedRAMP High evidence gaps during ATO                 | Medium     | High     | Use csa-inabox compliance YAML mappings; engage 3PAO early                      |
| R-004   | Snowflake Gov features used that are not in Azure Gov | Medium     | Medium   | Check the Gov column in the feature mapping; Databricks SQL and Unity Catalog are the largest gaps |
| R-005   | Data loss during migration                            | Low        | Critical | Run parallel for 2+ weeks; reconcile row counts and aggregates                  |
| R-006   | Performance regression after migration                | Medium     | Medium   | Benchmark top 20 queries; right-size warehouses; apply Z-ORDER                  |
| R-007   | Staff retraining delay                                | Medium     | Medium   | Start training in Phase 0; Databricks Academy and Microsoft Learn available     |
| R-008   | Procurement delay blocks Azure deployment             | Medium     | High     | Use existing Azure ELA if available; start procurement in parallel with Phase 0 |
| R-009   | Cortex features needed in Gov that Azure has          | Low        | Low      | Use Azure OpenAI and Azure AI Search; both are in IL5 audit scope               |
| R-010   | Account is on the older US Gov Virginia deployment, which closes at the beginning of 2027 | Unknown | High | Confirm the account's region now; plan the cutover before the shutdown |

---

## 11. Migration-specific compliance steps

### During migration (parallel-run phase)

- Maintain Snowflake ATO documentation until decommission
- Add Azure Gov to your system boundary in the SSP
- Document dual-platform architecture as a transition state
- Ensure audit logging is active on both platforms
- Verify data classifications are consistent across platforms

### Post-migration

- Update SSP to remove Snowflake from system boundary
- Archive Snowflake audit logs (retain per your retention policy)
- Update POA&M to close Snowflake-related findings
- Update continuous monitoring plan to reference Azure-only controls
- Brief the AO on the completed migration and reduced risk posture

---

## Related documents

- [Why Azure over Snowflake](why-azure-over-snowflake.md) -- executive white paper
- [Security Migration](security-migration.md) -- technical security controls migration
- [TCO Analysis](tco-analysis.md) -- cost justification for procurement
- [Master playbook](../snowflake.md) -- Section 6 for compliance considerations
- `docs/compliance/nist-800-53-rev5.md` -- NIST 800-53 control narratives
- `docs/compliance/cmmc-2.0-l2.md` -- CMMC Level 2 practice mappings
- `docs/compliance/hipaa-security-rule.md` -- HIPAA safeguard mappings
- `docs/GOV_SERVICE_MATRIX.md` -- Azure Gov service availability matrix

---

**Last updated:** 2026-12-30
**Maintainers:** CSA-in-a-Box core team
