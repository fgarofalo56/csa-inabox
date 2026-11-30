package ai.loom.health.fhir.pdp;

import ai.loom.health.fhir.partition.LoomTenantIdentificationStrategy;
import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Interceptor;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.rest.api.RestOperationTypeEnum;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import ca.uhn.fhir.rest.server.HardcodedServerAddressStrategy;
import ca.uhn.fhir.rest.server.RestfulServer;
import ca.uhn.fhir.rest.server.exceptions.AuthenticationException;
import ca.uhn.fhir.rest.server.exceptions.ForbiddenOperationException;
import ca.uhn.fhir.rest.server.exceptions.UnclassifiedServerFailureException;
import ca.uhn.fhir.rest.server.servlet.ServletRequestDetails;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.hl7.fhir.instance.model.api.IBaseBundle;
import org.hl7.fhir.instance.model.api.IBaseResource;
import org.hl7.fhir.instance.model.api.IIdType;
import org.hl7.fhir.r4.model.Bundle;
import org.hl7.fhir.r4.model.OperationOutcome;

/**
 * LHDS W2-3 authorization: asks the PDP about EVERY interaction before the engine does any
 * work, then filters what comes back by the token's SMART scopes.
 *
 * <p>Rules (CONTRACT-FREEZE-W2.md section 1, ADR-011):
 * <ul>
 *   <li>Only {@code result.allow == true} permits. Deny is 403.</li>
 *   <li>Timeout, connection error, non-200, malformed or empty result is 503, never 200.</li>
 *   <li>No bearer token is 401 and the PDP is not asked (there is nothing to verify).</li>
 *   <li>{@code request.tenant} comes from the engine config or the route, never the body.</li>
 *   <li>The capability statement ({@code GET /metadata}) is the one unauthenticated interaction
 *       (SMART discovery and probes); it is still audited and returns no clinical data.</li>
 * </ul>
 */
@Interceptor
public class LoomPdpInterceptor {
  private final PdpClient pdp;
  private final PluginConfig config;

  /** Instantiated by the HAPI starter from {@code hapi.fhir.custom-interceptor-classes}. */
  public LoomPdpInterceptor() {
    this(PluginConfig.fromEnv(System.getenv()));
  }

  private LoomPdpInterceptor(PluginConfig config) {
    this(
        config.pdpUrl().isEmpty() ? null : new HttpPdpClient(config.pdpUrl(), config.pdpTimeout()),
        config);
  }

  /** @param pdp null means "not configured": every request is answered 503 (fail closed). */
  public LoomPdpInterceptor(PdpClient pdp, PluginConfig config) {
    this.pdp = pdp;
    this.config = config;
  }

  /** Interaction names are the keys of data.lhds.interactions in the PDP bundle. */
  static String interactionOf(RestOperationTypeEnum t) {
    if (t == null) {
      return "unmapped:null";
    }
    switch (t) {
      case READ: return "read";
      case VREAD: return "vread";
      case HISTORY_INSTANCE:
      case HISTORY_TYPE:
      case HISTORY_SYSTEM: return "history";
      case SEARCH_TYPE:
      case SEARCH_SYSTEM:
      case GET_PAGE: return "search";
      case CREATE: return "create";
      case UPDATE: return "update";
      case PATCH: return "patch";
      case DELETE: return "delete";
      case EXTENDED_OPERATION_SERVER:
      case EXTENDED_OPERATION_TYPE:
      case EXTENDED_OPERATION_INSTANCE: return "operation";
      case TRANSACTION:
      case BATCH: return "operation";
      default: return "unmapped:" + t.name(); // PDP: unknown-interaction -> 403
    }
  }

  @Hook(Pointcut.SERVER_INCOMING_REQUEST_PRE_HANDLED)
  public void authorize(RequestDetails rd, ServletRequestDetails srd, RestOperationTypeEnum opType) {
    FhirContext ctx = rd.getFhirContext();
    String interaction = interactionOf(opType);
    String type = rd.getResourceName() == null ? "" : rd.getResourceName();
    IIdType id = rd.getId();
    String idPart = id == null ? "" : String.valueOf(id.getIdPart() == null ? "" : id.getIdPart());
    String op = interaction.equals("operation")
        ? (opType == RestOperationTypeEnum.TRANSACTION || opType == RestOperationTypeEnum.BATCH
            ? "$" + opType.name().toLowerCase() : String.valueOf(rd.getOperation()))
        : "";
    if (interaction.equals("operation") && type.isEmpty()) {
      type = (opType == RestOperationTypeEnum.TRANSACTION || opType == RestOperationTypeEnum.BATCH)
          ? "Bundle" : "*";
    }
    if (type.isEmpty()) {
      type = "*"; // system-level search/history: only a wildcard-type scope can cover it
    }
    String tenant = config.resolveTenant(pathOf(srd));

    if (opType == RestOperationTypeEnum.METADATA) {
      rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, "capabilities", "", "", "", List.of(),
          "permit", "public-metadata", "", 0, TokenView.EMPTY));
      return;
    }

    if (tenant == null) {
      // No configured (valid) tenant: fail closed rather than guess one from the URL.
      rd.getUserData().put(PdpOutcome.KEY, outcome(null, interaction, type, idPart, op, List.of(),
          "error", "tenant-unconfigured", "", 503, TokenView.EMPTY));
      throw new UnclassifiedServerFailureException(503, "Engine tenant not configured");
    }

    String auth = rd.getHeader("Authorization");
    if (auth == null || !auth.regionMatches(true, 0, "Bearer ", 0, 7) || auth.length() <= 7) {
      rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, idPart, op, List.of(),
          "deny", "no-token", "", 401, TokenView.EMPTY));
      throw new AuthenticationException("Bearer token required");
    }
    String token = auth.substring(7).trim();

    boolean isBundle = opType == RestOperationTypeEnum.TRANSACTION || opType == RestOperationTypeEnum.BATCH;
    Set<String> compartment = new LinkedHashSet<>();
    Set<String> categories = new LinkedHashSet<>();
    if (!isBundle) {
      resolveFromRequest(ctx, rd, type, idPart, compartment, categories);
    }

    Map<String, Object> request = new LinkedHashMap<>();
    request.put("service", "fhir");
    request.put("interaction", interaction);
    request.put("tenant", tenant == null ? "" : tenant);
    request.put("base", publicBase(rd, srd));
    request.put("resource_type", type);
    if (!idPart.isEmpty()) {
      request.put("resource_id", idPart); // the PDP's fhirUser self-read rule matches it against the token claim
    }
    if (rd.getTenantId() != null && !rd.getTenantId().isEmpty()) {
      // The HAPI partition (DEFAULT at the bare base, #5489). The fhirUser rule denies when it is absent.
      request.put("partition", rd.getTenantId());
    }
    if (!op.isEmpty()) {
      request.put("op", op);
    }
    request.put("patient_compartment", new ArrayList<>(compartment));
    request.put("categories", new ArrayList<>(categories));

    PdpDecision d;
    if (pdp == null) {
      rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, idPart, op,
          new ArrayList<>(compartment), "error", "pdp-not-configured", "", 503, TokenView.EMPTY));
      throw new UnclassifiedServerFailureException(503, "Authorization service not configured");
    }
    try {
      d = pdp.decide(token, request);
    } catch (PdpUnavailableException | RuntimeException e) {
      // Any RuntimeException (NPE, IllegalArgumentException from a bad URL, ...) is "could not decide":
      // 503, labelled as an error in the audit, never an unhandled 500 mislabelled as a permit/deny.
      String code = e instanceof PdpUnavailableException pe ? pe.code() : "pdp-internal-error";
      rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, idPart, op,
          new ArrayList<>(compartment), "error", code, "", 503, TokenView.EMPTY));
      throw new UnclassifiedServerFailureException(503, "Authorization service unavailable");
    }
    if (!d.allow()) {
      // Reason goes to the audit record only; the client gets no hint which rule fired.
      rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, idPart, op,
          new ArrayList<>(compartment), "deny", d.reason(), d.policyVersion(), 403, TokenView.EMPTY));
      throw new ForbiddenOperationException("Access denied");
    }
    if (isBundle) {
      // The envelope permit only says "this caller may submit a bundle". Entries never reach this hook (HAPI builds
      // their sub-requests outside RestfulServer.handleRequest), so decide every one of them HERE, before the engine
      // does any work. Any denial or undecidable entry refuses the whole bundle (transaction semantics).
      List<BundleEntries.Entry> entries = authorizeBundleEntries(rd, ctx, token, tenant, interaction, type, op, d, request);
      rd.getUserData().put(ENTRIES_KEY, entries);
    }
    // allow==true means the PDP verified this exact token, so its claims are now trustworthy labels.
    TokenView tv = TokenView.of(token);
    rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, idPart, op,
        new ArrayList<>(compartment), "permit", d.reason(), d.policyVersion(), 0, tv));
    rd.getUserData().put(TokenView.class.getName(), tv);
    rd.getUserData().put(STATE_KEY, new Authorized(token, request));
  }

  private static final String STATE_KEY = "ai.loom.health.fhir.pdp.authorized";
  private static final String ENTRIES_KEY = "ai.loom.health.fhir.pdp.bundle-entries";

  /**
   * Per-entry authorization of a batch/transaction (W08a, #5563). The bundle is read from the request body at the
   * envelope hook and EVERY entry is sent to the PDP with the input a standalone request for it would carry
   * ({@link BundleEntries}). Chosen over the per-entry sub-request hooks because HAPI 8.12.0 fires no authorization
   * pointcut for read/search/delete entries before the DAO runs: {@code BaseTransactionProcessor} hands each
   * sub-request straight to the DAO (see {@code BundlePartitionGuardInterceptor}), and the pointcuts that do fire
   * (STORAGE_PARTITION_SELECTED, STORAGE_PRESTORAGE_RESOURCE_UPDATED) are partition/stored-state hooks that miss
   * system-level entries and carry no entry body for a create. Deciding up front also means a denied entry stops the
   * bundle before ANY entry has written (a mid-bundle throw would rely on the transaction rolling back, and a batch
   * does not).
   *
   * <p>Order with the #5497 cross-facility guard: this runs first (PRE_HANDLED); an entry naming another facility
   * prefix is refused here as an unknown type, and {@code BundlePartitionGuardInterceptor} still fires per entry at
   * STORAGE_PARTITION_* during processing as the independent second layer. Neither depends on the other.
   *
   * <p>Failure: an entry the PDP denies, or one this code cannot map, is 403 naming the entry INDEX only (never a
   * resource, an id or the PDP reason; the reason goes to the audit record). A PDP that cannot decide is 503, the same
   * fail-closed answer the envelope gives: the bundle is refused, never allowed.
   *
   * @return the decided entries, kept for the response filter
   */
  private List<BundleEntries.Entry> authorizeBundleEntries(RequestDetails rd, FhirContext ctx, String token,
      String tenant, String interaction, String type, String op, PdpDecision envelopeDecision,
      Map<String, Object> envelope) {
    List<BundleEntries.Entry> entries;
    try {
      byte[] body = rd.loadRequestContents();
      if (body == null || body.length == 0) {
        throw new BundleEntries.Unmappable(-1, "bundle-empty-body");
      }
      String s = new String(body, java.nio.charset.StandardCharsets.UTF_8);
      IBaseResource r = s.stripLeading().startsWith("{")
          ? ctx.newJsonParser().parseResource(s) : ctx.newXmlParser().parseResource(s);
      if (!(r instanceof Bundle b)) {
        throw new BundleEntries.Unmappable(-1, "bundle-not-a-bundle");
      }
      entries = BundleEntries.entriesOf(ctx, b, envelope);
    } catch (BundleEntries.Unmappable u) {
      throw refuseBundle(rd, tenant, interaction, type, op, u.index(), u.getMessage(), 403, envelopeDecision);
    } catch (RuntimeException e) {
      throw refuseBundle(rd, tenant, interaction, type, op, -1, "bundle-unparseable", 403, envelopeDecision);
    }
    // Identical inputs get one PDP round trip: a bundle of 200 creates of one type for one patient is one question.
    Map<Map<String, Object>, PdpDecision> seen = new LinkedHashMap<>();
    for (BundleEntries.Entry en : entries) {
      PdpDecision d;
      try {
        d = seen.get(en.request());
        if (d == null) {
          d = pdp.decide(token, en.request());
          seen.put(en.request(), d);
        }
      } catch (PdpUnavailableException | RuntimeException e) {
        String code = e instanceof PdpUnavailableException pe ? pe.code() : "pdp-internal-error";
        throw refuseBundle(rd, tenant, interaction, type, op, en.index(), code, 503, envelopeDecision);
      }
      if (!d.allow()) {
        throw refuseBundle(rd, tenant, interaction, type, op, en.index(),
            en.interaction() + ":" + d.reason(), 403, envelopeDecision);
      }
    }
    return entries;
  }

  private static RuntimeException refuseBundle(RequestDetails rd, String tenant, String interaction, String type,
      String op, int index, String reason, int status, PdpDecision envelopeDecision) {
    String where = index >= 0 ? "bundle-entry[" + index + "]:" : "bundle:";
    rd.getUserData().put(PdpOutcome.KEY, outcome(tenant, interaction, type, "", op, List.of(),
        status == 403 ? "deny" : "error", where + reason, envelopeDecision.policyVersion(), status, TokenView.EMPTY));
    if (status == 403) {
      return new ForbiddenOperationException(
          index >= 0 ? "Access denied: bundle entry " + index + " is not permitted; nothing was processed"
              : reason.startsWith("bundle-too-large")
                  ? "Access denied: a bundle may carry at most " + BundleEntries.MAX_ENTRIES
                      + " entries; nothing was processed"
                  : "Access denied: the bundle could not be authorized; nothing was processed");
    }
    return new UnclassifiedServerFailureException(503, "Authorization service unavailable");
  }

  /** What the second (stored-resource) check needs; lives only on the request. */
  private record Authorized(String token, Map<String, Object> request) {}

  /**
   * UPDATE is authorized against the STORED resource as well as the new body. Without this a
   * {@code patient/*.cruds} token for p1 could PUT p2's Observation with {@code subject=Patient/p1}
   * (the body check passes) and take it over, and a category-constrained scope could overwrite a
   * resource of another category with a body that claims the allowed one. The JPA layer fires this
   * hook with the matched existing resource for plain AND conditional updates; it is null when the
   * update creates the resource, in which case the body check already was the whole decision.
   */
  @Hook(Pointcut.STORAGE_PRESTORAGE_RESOURCE_UPDATED)
  public void authorizeStored(IBaseResource oldResource, IBaseResource newResource, RequestDetails rd) {
    if (oldResource == null || rd == null) {
      return;
    }
    Authorized a = (Authorized) rd.getUserData().get(STATE_KEY);
    PdpOutcome out = (PdpOutcome) rd.getUserData().get(PdpOutcome.KEY);
    if (a == null || out == null) {
      return; // not an external request this interceptor authorized (internal job): nothing to re-check
    }
    FhirContext ctx = rd.getFhirContext();
    Map<String, Object> request = new LinkedHashMap<>(a.request());
    if ("operation".equals(request.get("interaction")) && String.valueOf(request.get("op")).matches("\\$(batch|transaction)")) {
      // A bundle entry's sub-request shares this request's userData, so `a` is the ENVELOPE's state. The envelope is an
      // `operation` the role merely permits: re-asking it for the stored resource would approve anything. Ask the
      // question this entry's update/patch actually is, for the resource it is about to overwrite.
      RestOperationTypeEnum t = rd.getRestOperationType();
      request.remove("op");
      request.put("interaction", t == RestOperationTypeEnum.PATCH ? "patch" : "update");
      request.put("resource_type", ctx.getResourceType(oldResource));
      String oldId = oldResource.getIdElement() == null ? null : oldResource.getIdElement().getIdPart();
      if (oldId != null && !oldId.isEmpty()) {
        request.put("resource_id", oldId);
      }
      if (rd.getTenantId() != null && !rd.getTenantId().isEmpty()) {
        request.put("partition", rd.getTenantId());
      }
    }
    request.put("patient_compartment", new ArrayList<>(ResourceFacts.owners(ctx, oldResource)));
    request.put("categories", new ArrayList<>(ResourceFacts.categories(ctx, oldResource)));
    String code;
    int status;
    try {
      PdpDecision d = pdp.decide(a.token(), request);
      if (d.allow()) {
        return;
      }
      code = "stored-resource:" + d.reason();
      status = 403;
    } catch (PdpUnavailableException | RuntimeException e) {
      code = e instanceof PdpUnavailableException pe ? pe.code() : "pdp-internal-error";
      status = 503;
    }
    rd.getUserData().put(PdpOutcome.KEY, new PdpOutcome(out.tenant(), out.interaction(), out.resourceType(),
        out.resourceId(), out.op(), out.compartment(), status == 403 ? "deny" : "error", code,
        out.policyVersion(), status, out.subject(), out.clientId()));
    if (status == 403) {
      throw new ForbiddenOperationException("Access denied");
    }
    throw new UnclassifiedServerFailureException(503, "Authorization service unavailable");
  }

  /**
   * The server's PUBLIC base for the PDP's {@code request.base}: the configured server address
   * ({@code hapi.fhir.server_address}, the tenant's {@code <stampBaseUrl>/<tenant>/fhir}), no trailing slash.
   * The PDP compares it exactly with the token {@code aud} and the bundle's bases (authz.rego aud_ok), so it must
   * name the tenant's public base whatever the transport.
   *
   * <p>Why not {@code rd.getFhirServerBase()}: with request tenant partitioning on, HAPI's
   * UrlBaseTenantIdentificationStrategy.massageServerBaseUrl appends "/" + the partition name to it
   * (RestfulServer.getServerBaseForRequest, 8.12.0), so it would be {@code .../fhir/<facility>} and never equal
   * a bundle base. The HardcodedServerAddressStrategy is asked directly: it carries no partition segment.
   *
   * <p>FAILS CLOSED: unless the address strategy is a HardcodedServerAddressStrategy the base is "" (the PDP then
   * denies with an audience mismatch). HAPI's default IncomingRequestAddressStrategy builds the base from Host and
   * X-Forwarded-*, which the CALLER controls; a client could name any aud it holds a token for and have it echoed
   * back as the base. An unpinned engine must never authorize on a request-derived base.
   */
  static String publicBase(RequestDetails rd, ServletRequestDetails srd) {
    try {
      if (srd != null && srd.getServer() instanceof RestfulServer rs && srd.getServletRequest() != null
          && rs.getServerAddressStrategy() instanceof HardcodedServerAddressStrategy hs) {
        String base = hs.determineServerBase(srd.getServletRequest().getServletContext(), srd.getServletRequest());
        if (base == null) {
          return "";
        }
        base = base.trim();
        while (base.endsWith("/")) {
          base = base.substring(0, base.length() - 1);
        }
        return base;
      }
    } catch (RuntimeException e) {
      return "";
    }
    return "";
  }

  private static String pathOf(ServletRequestDetails srd) {
    String uri = srd.getServletRequest() == null ? "" : srd.getServletRequest().getRequestURI();
    return uri == null ? "" : uri;
  }

  private static PdpOutcome outcome(String tenant, String interaction, String type, String id, String op,
      List<String> compartment, String decision, String reason, String policy, int status, TokenView tv) {
    return new PdpOutcome(tenant == null ? "" : tenant, interaction, type, id, op, compartment, decision,
        reason, policy, status, tv.subject(), tv.clientId());
  }

  /** Resolve patient_compartment / categories from the route, the query and (writes) the body. */
  private static void resolveFromRequest(FhirContext ctx, RequestDetails rd, String type, String idPart,
      Set<String> compartment, Set<String> categories) {
    IBaseResource parsed = null;
    RestOperationTypeEnum t = rd.getRestOperationType();
    if (t == RestOperationTypeEnum.CREATE || t == RestOperationTypeEnum.UPDATE) {
      try {
        byte[] body = rd.loadRequestContents();
        if (body != null && body.length > 0) {
          String s = new String(body, java.nio.charset.StandardCharsets.UTF_8);
          parsed = s.stripLeading().startsWith("{")
              ? ctx.newJsonParser().parseResource(s) : ctx.newXmlParser().parseResource(s);
        }
      } catch (RuntimeException e) {
        // unparseable body: leave compartment/categories empty (unbound), the engine will 400 it
      }
    }
    resolveFacts(ctx, type, idPart, rd.getParameters(), parsed, compartment, categories);
  }

  /**
   * The ONE compartment/category resolution, shared by a standalone request and by every bundle entry
   * ({@link BundleEntries}) so the PDP input for an entry cannot drift from the input for the request it stands for.
   *
   * @param body the parsed create/update body, or null when the interaction carries none
   */
  static void resolveFacts(FhirContext ctx, String type, String idPart, Map<String, String[]> params,
      IBaseResource body, Set<String> compartment, Set<String> categories) {
    if ("Patient".equals(type) && !idPart.isEmpty()) {
      compartment.add(idPart);
    }
    if (params != null) {
      addParam(params.get("patient"), compartment, true);
      addParam(params.get("subject"), compartment, true);
      if ("Patient".equals(type)) {
        addParam(params.get("_id"), compartment, false);
      }
      addParam(params.get("category"), categories, false);
    }
    if (body != null) {
      if (!"Patient".equals(type) || compartment.isEmpty()) {
        compartment.addAll(ResourceFacts.owners(ctx, body));
      }
      categories.addAll(ResourceFacts.categories(ctx, body));
    }
  }

  private static void addParam(String[] values, Set<String> into, boolean stripPatientPrefix) {
    if (values == null) {
      return;
    }
    for (String v : values) {
      for (String piece : v.split(",")) {
        String p = piece.trim();
        if (stripPatientPrefix && p.startsWith("Patient/")) {
          p = p.substring("Patient/".length());
        }
        if (!p.isEmpty()) {
          into.add(p);
        }
      }
    }
  }

  /**
   * Response filtering. Applies to read, vread, history and search only (writes return what the
   * caller just wrote). A search or history bundle loses every entry the token's scopes do not
   * cover (this is what stops {@code _include} / {@code _revinclude} leaking other types or other
   * patients); a single resource the scopes do not cover becomes 403.
   */
  @Hook(Pointcut.SERVER_OUTGOING_RESPONSE)
  public boolean filterResponse(RequestDetails rd, IBaseResource response) {
    PdpOutcome out = (PdpOutcome) rd.getUserData().get(PdpOutcome.KEY);
    TokenView tv = (TokenView) rd.getUserData().get(TokenView.class.getName());
    if (out == null || tv == null || !"permit".equals(out.decision())) {
      return true;
    }
    String ix = out.interaction();
    FhirContext ctx = rd.getFhirContext();
    SmartScopes scopes = SmartScopes.parse(tv.scope());
    if (ix.equals("operation") && ("$batch".equals(out.op()) || "$transaction".equals(out.op()))) {
      return filterBundleReply(rd, ctx, scopes, tv, response);
    }
    if (!(ix.equals("read") || ix.equals("vread") || ix.equals("history") || ix.equals("search"))) {
      return true;
    }
    if (response instanceof IBaseBundle) {
      FilterOutcome.Builder fo = new FilterOutcome.Builder();
      filterEntries(ctx, scopes, tv, (Bundle) response, fo);
      rd.getUserData().put(FilterOutcome.KEY, fo.build());
      return true;
    }
    if (response instanceof OperationOutcome) {
      return true;
    }
    if (!visible(ctx, scopes, response, tv) && !isOwnFhirUser(rd, ctx, response, tv, ix)) {
      rd.getUserData().put(FilterOutcome.KEY,
          new FilterOutcome(List.of(), new ArrayList<>(ResourceFacts.owners(ctx, response)), 1));
      rd.getUserData().put(PdpOutcome.KEY, new PdpOutcome(out.tenant(), out.interaction(), out.resourceType(),
          out.resourceId(), out.op(), out.compartment(), "deny", "response-not-in-scope", out.policyVersion(),
          403, out.subject(), out.clientId()));
      throw new ForbiddenOperationException("Access denied");
    }
    rd.getUserData().put(FilterOutcome.KEY,
        new FilterOutcome(new ArrayList<>(ResourceFacts.owners(ctx, response)), List.of(), 0));
    return true;
  }

  /** Drops every entry the scopes do not cover and fixes Bundle.total; the one filter for search/history bundles. */
  private static void filterEntries(FhirContext ctx, SmartScopes scopes, TokenView tv, Bundle b,
      FilterOutcome.Builder fo) {
    b.getEntry().removeIf(e -> {
      if (!e.hasResource()) {
        return false;
      }
      boolean keep = visible(ctx, scopes, e.getResource(), tv);
      if (!(e.getResource() instanceof OperationOutcome)) {
        Set<String> owners = ResourceFacts.owners(ctx, e.getResource());
        if (keep) {
          fo.kept(owners);
        } else {
          fo.removed(owners);
        }
      }
      return !keep;
    });
    // Bundle.total is the engine's count of the UNFILTERED match set (and _summary=count carries no
    // entries to subtract). Neither the entry count (a lie: it is one page) nor the engine's total
    // (a leak: it counts what the caller may not see) is safe, and a policy-aware count would need the
    // whole result set walked per request. So total is kept only when the token's scopes cannot hide
    // anything, and omitted otherwise: absent is honest, a wrong or leaking number is not.
    if (b.hasTotal() && !scopes.hidesNothing()) {
      b.setTotalElement(null);
    }
  }

  /**
   * Response filtering for a {@code $batch}/{@code $transaction} reply (W08a, #5563). NOT proven unnecessary: the PDP
   * decided each entry from its URL and body, but a read of {@code Observation/o1} names no patient until the engine
   * loads it, and a search can return whatever the criteria match, so a reply entry can carry a resource the scopes do
   * not cover. Every reply entry produced by a read-like request (read, vread, search, history, operation, or any entry
   * whose request this interceptor did not record) therefore gets the same filter a standalone read gets: a single
   * resource the scopes do not cover is removed and its entry becomes {@code 403 Forbidden}; a nested search Bundle loses
   * the entries it may not show. Entries the caller WROTE (create/update/patch/delete) are returned as the engine
   * echoes them, exactly as a standalone write is. Reply entries correspond to request entries by position (FHIR
   * batch/transaction-response); if the counts differ the position is unknown and EVERY entry is filtered.
   *
   * <p>A reply that is neither a Bundle nor an OperationOutcome is refused (403): nothing else is a valid reply to a
   * bundle, so nothing else is let through unfiltered.
   */
  @SuppressWarnings("unchecked")
  private boolean filterBundleReply(RequestDetails rd, FhirContext ctx, SmartScopes scopes, TokenView tv,
      IBaseResource response) {
    if (response instanceof OperationOutcome) {
      return true;
    }
    if (!(response instanceof Bundle reply)) {
      throw new ForbiddenOperationException("Access denied");
    }
    List<BundleEntries.Entry> sent = (List<BundleEntries.Entry>) rd.getUserData().get(ENTRIES_KEY);
    boolean aligned = sent != null && sent.size() == reply.getEntry().size();
    FilterOutcome.Builder fo = new FilterOutcome.Builder();
    for (int i = 0; i < reply.getEntry().size(); i++) {
      Bundle.BundleEntryComponent e = reply.getEntry().get(i);
      if (!e.hasResource() || e.getResource() instanceof OperationOutcome) {
        continue;
      }
      BundleEntries.Entry req = aligned ? sent.get(i) : null;
      String ix = req == null ? "read" : req.interaction();
      if (ix.equals("create") || ix.equals("update") || ix.equals("patch") || ix.equals("delete")) {
        continue; // what the caller just wrote, as for a standalone write
      }
      IBaseResource r = e.getResource();
      if (r instanceof Bundle nested) {
        filterEntries(ctx, scopes, tv, nested, fo);
        continue;
      }
      Set<String> owners = ResourceFacts.owners(ctx, r);
      if (visible(ctx, scopes, r, tv) || (req != null && isOwnFhirUser(req.request(), ctx, r, tv, ix))) {
        fo.kept(owners);
      } else {
        fo.removed(owners);
        e.setResource(null);
        OperationOutcome oo = new OperationOutcome();
        oo.addIssue().setSeverity(OperationOutcome.IssueSeverity.ERROR)
            .setCode(OperationOutcome.IssueType.FORBIDDEN).setDiagnostics("Access denied");
        e.getResponse().setStatus("403 Forbidden").setOutcome(oo);
      }
    }
    rd.getUserData().put(FilterOutcome.KEY, fo.build());
    return true;
  }

  /**
   * Mirrors the PDP's fhirUser self-read rule (authz.rego fhir_user_self_read) for the response filter: a single
   * resource returned by a read/vread passes when it IS the token's fhirUser: a USER token granted the
   * {@code fhirUser} scope, the returned resource's type/id EQUAL the authorized request's resource_type/resource_id,
   * the request's partition is DEFAULT, and the claim equals exactly {@code <request.base>/<type>/<id>}.
   * request.base is the pinned public base the PDP already matched against aud; an empty base never matches.
   * DEFAULT only, as in the rego (partition_address): the bare base serves DEFAULT (#5489), the AS mints bare-base
   * claims only, and the same id in a facility partition can be a different resource. An absent partition (an engine
   * that does not partition) never matches.
   *
   * <p>The read/vread test below is a near-EQUIVALENT mutant, disclosed rather than counted: filterResponse already
   * returns before this for every interaction but read/vread/history/search, and history and search always answer
   * with a Bundle, which takes the bundle branch and never calls this. It stays as a guard for a future caller.
   *
   * <p>CORRECTED (#5497), extended by W08a (#5563): batch/transaction entries never reach this interceptor's PRE_HANDLED
   * hook (HAPI builds their sub-requests outside RestfulServer.handleRequest), so the bundle's entries are decided at the
   * ENVELOPE ({@link #authorizeBundleEntries}); an entry that names another partition is refused there and again by
   * {@code BundlePartitionGuardInterceptor}. A bundle's reply entries are filtered in {@link #filterBundleReply}. No test
   * here boots the JPA transaction processor.
   */
  private static boolean isOwnFhirUser(RequestDetails rd, FhirContext ctx, IBaseResource r, TokenView tv, String ix) {
    Authorized a = (Authorized) rd.getUserData().get(STATE_KEY);
    return a != null && isOwnFhirUser(a.request(), ctx, r, tv, ix);
  }

  /** {@code req} is the PDP input the resource was authorized under: the request's, or a bundle ENTRY's own. */
  private static boolean isOwnFhirUser(Map<String, Object> req, FhirContext ctx, IBaseResource r, TokenView tv,
      String ix) {
    if (!(ix.equals("read") || ix.equals("vread")) || tv.fhirUser().isEmpty() || !"user".equals(tv.subType())
        || !List.of(tv.scope().trim().split("\\s+")).contains("fhirUser")) {
      return false;
    }
    String type = ctx.getResourceType(r);
    String id = r.getIdElement() == null ? null : r.getIdElement().getIdPart();
    if (!(req.get("base") instanceof String b) || b.isEmpty() || id == null || id.isEmpty()
        || !LoomTenantIdentificationStrategy.DEFAULT_PARTITION.equals(req.get("partition"))
        || !type.equals(req.get("resource_type")) || !id.equals(req.get("resource_id"))) {
      return false;
    }
    return tv.fhirUser().equals(b + "/" + type + "/" + id);
  }

  private static boolean visible(FhirContext ctx, SmartScopes scopes, IBaseResource r, TokenView tv) {
    String type = ctx.getResourceType(r);
    if (type.equals("OperationOutcome")) {
      return true;
    }
    return scopes.canRead(type, ResourceFacts.categories(ctx, r), ResourceFacts.owners(ctx, r), tv.patient());
  }
}
