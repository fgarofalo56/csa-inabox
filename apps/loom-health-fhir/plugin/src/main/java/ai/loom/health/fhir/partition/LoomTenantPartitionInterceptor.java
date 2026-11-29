package ai.loom.health.fhir.partition;

import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Interceptor;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.interceptor.model.RequestPartitionId;
import ca.uhn.fhir.jpa.model.config.PartitionSettings;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import ca.uhn.fhir.rest.server.interceptor.partition.RequestTenantPartitionInterceptor;

/**
 * HAPI's tenant-to-partition interceptor with the #5497 bundle-entry check in front (replaces the starter's instance).
 *
 * <p>Why IDENTIFY_ANY: 8.12.0 {@code BaseRequestPartitionHelperSvc} calls IDENTIFY_ANY, when any hook exists, instead
 * of IDENTIFY_READ / IDENTIFY_CREATE, for read, create and generic calls, with or without a resource type. System
 * history ({@code BaseHapiFhirSystemDao.history} passes a null type) and a system-level operation never reach
 * STORAGE_PARTITION_SELECTED, so a SELECTED-only guard misses {@code GET facility-b/_history}. Because ANY takes
 * precedence, this hook returns the partition itself (the parent's logic, {@code extractPartitionIdFromRequest});
 * the inherited READ/CREATE hooks are then shadowed. The one behaviour that is lost is the opt-in
 * {@code allowUnqualifiedCrossPartitionReference} widening of reference searches, which Loom does not enable.
 * The batch-job tenant hooks are inherited unchanged. {@link LoomTenantStrategyConfiguration#install} unregisters the
 * original so exactly one tenant-partition interceptor is registered.
 */
@Interceptor
public final class LoomTenantPartitionInterceptor extends RequestTenantPartitionInterceptor {
  public LoomTenantPartitionInterceptor(PartitionSettings settings) {
    setPartitionSettings(settings);
  }

  @Hook(Pointcut.STORAGE_PARTITION_IDENTIFY_ANY)
  public RequestPartitionId identifyAny(RequestDetails rd) {
    BundlePartitionGuardInterceptor.check(rd);
    return extractPartitionIdFromRequest(rd);
  }
}
