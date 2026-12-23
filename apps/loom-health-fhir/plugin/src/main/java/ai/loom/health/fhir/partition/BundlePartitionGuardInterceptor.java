package ai.loom.health.fhir.partition;

import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Interceptor;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.interceptor.model.RequestPartitionId;
import ca.uhn.fhir.rest.api.Constants;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import ca.uhn.fhir.rest.server.exceptions.ForbiddenOperationException;
import ca.uhn.fhir.rest.server.servlet.ServletRequestDetails;
import java.util.Objects;

/**
 * Refuses a batch/transaction entry that runs in a different partition (facility) than the request that carried the
 * bundle (#5497, fail-closed; operator decision 2026-11-29). Facility AUTHORIZATION through the PDP is
 * {@code LoomPdpInterceptor.authorizeBundleEntries} (W08a, #5563), which runs first; this guard is the independent second
 * layer and stays.
 *
 * <p>The defect: HAPI 8.12.0 {@code UrlBaseTenantIdentificationStrategy.resolveRelativeUrl} prefixes the parent's tenant
 * only when an entry URL starts with a resource type or {@code $op}. {@code facility-b/Patient/p1} is kept, so its
 * sub-request has tenant {@code facility-b} whatever base the bundle was posted to. The same holds for a bare entry that
 * {@link LoomTenantIdentificationStrategy} resolves to DEFAULT.
 *
 * <p>Why this hook. Read from the 8.12.0 sources (behaviour re-run on 9.0.0 by the tests): {@code BaseTransactionProcessor} builds each entry's sub-request with
 * {@code ServletRequestUtil.getServletSubRequestDetails} and hands it straight to the DAO or to
 * {@code BaseResourceReturningMethodBinding.doInvokeServer}. It never goes through
 * {@code RestfulServer.handleRequest}, so {@code SERVER_INCOMING_REQUEST_PRE_HANDLED} (the PDP interceptor's hook) fires
 * for the bundle only and NEVER for an entry. {@code STORAGE_PARTITION_SELECTED} is fired by
 * {@code BaseRequestPartitionHelperSvc.validateAndNormalizePartition} with the ENTRY's RequestDetails for every
 * partition-aware read, search, create and update, after the partition is chosen from that entry's tenant and before the
 * DAO touches the database, so a throw here stops the access that would cross the facility.
 *
 * <p>The parent's tenant is remembered in {@code getUserData()} by {@link #remember}. {@code ServletSubRequestDetails}
 * returns its parent's map from {@code getUserData()}, so an entry sees what the bundle's request stored. A sub-request
 * with nothing stored is refused (cannot establish the parent: fail closed). Also refused: an entry that carries its own
 * {@code X-Request-Partition-IDs} (what the HAPI entry extension sets) when it differs from the bundle's.
 *
 * <p>Answer: 403, the PDP's own denial class. A write entry aborts the whole bundle with this OperationOutcome. For a
 * GET entry HAPI 8.12.0 catches the exception per entry and reports 403 plus the OperationOutcome on that entry
 * ({@code doTransactionReadOperations}); the data is not returned either way. Registered by
 * {@link LoomTenantStrategyConfiguration#install} with the strategy, never separately.
 */
@Interceptor
public final class BundlePartitionGuardInterceptor {
  static final String PARENT_TENANT_KEY = BundlePartitionGuardInterceptor.class.getName() + ".parent-tenant";

  /** Fires once per top-level request, after the tenant is extracted; never for a transaction entry. */
  @Hook(Pointcut.SERVER_INCOMING_REQUEST_PRE_HANDLER_SELECTED)
  public void remember(RequestDetails rd) {
    String tenant = rd.getTenantId();
    if (tenant != null) {
      rd.getUserData().put(PARENT_TENANT_KEY, tenant);
    }
  }

  /**
   * Defence in depth. HAPI 8.12.0 fired STORAGE_PARTITION_SELECTED only when the call named a resource type; 9.0.0
   * (hapi-fhir #8387) fires it for system history and system-level {@code $op} entries too, with a null resource
   * definition, which this hook does not read. The primary check remains {@link LoomTenantPartitionInterceptor}, at STORAGE_PARTITION_IDENTIFY_ANY, which
   * fires for read, create and generic calls whatever the resource type.
   */
  @Hook(Pointcut.STORAGE_PARTITION_SELECTED)
  public void refuseForeignPartition(RequestPartitionId selected, RequestDetails rd) {
    check(rd);
  }

  static void check(RequestDetails rd) {
    if (rd == null) {
      return;
    }
    Object parent = rd.getUserData().get(PARENT_TENANT_KEY);
    if (parent == null) {
      if (rd.isSubRequest()) {
        throw refusal("the bundle's own partition could not be established");
      }
      return; // a request that never came through the REST layer (a job, a system call): not a bundle entry
    }
    String entry = rd.getTenantId();
    if (!Objects.equals(parent, entry)) {
      throw refusal("the entry addresses partition '" + entry + "' but the bundle was sent to partition '" + parent + "'");
    }
    // DEFENSIVE ONLY: HAPI honours X-Request-Partition-IDs only through RequestHeaderPartitionInterceptor, which Loom
    // does not register today. This matters if someone ever does.
    if (rd.isSubRequest() && rd instanceof ServletRequestDetails srd && srd.getServletRequest() != null) {
      String own = rd.getHeader(Constants.HEADER_X_REQUEST_PARTITION_IDS);
      String bundles = srd.getServletRequest().getHeader(Constants.HEADER_X_REQUEST_PARTITION_IDS);
      if (!Objects.equals(own, bundles)) {
        throw refusal("the entry selects a partition through " + Constants.HEADER_X_REQUEST_PARTITION_IDS);
      }
    }
  }

  private static ForbiddenOperationException refusal(String why) {
    return new ForbiddenOperationException(
        "A batch or transaction entry may not switch partition: " + why + ". Nothing was read or written for it.");
  }
}
