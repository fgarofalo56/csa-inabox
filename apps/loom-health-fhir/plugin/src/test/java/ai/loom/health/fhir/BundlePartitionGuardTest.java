package ai.loom.health.fhir;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.loom.health.fhir.partition.BundlePartitionGuardInterceptor;
import ai.loom.health.fhir.partition.LoomTenantStrategyConfiguration;
import ai.loom.health.fhir.pdp.PluginConfig;
import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.interceptor.model.ReadPartitionIdRequestDetails;
import ca.uhn.fhir.interceptor.model.RequestPartitionId;
import ca.uhn.fhir.jpa.entity.PartitionEntity;
import ca.uhn.fhir.jpa.model.config.PartitionSettings;
import ca.uhn.fhir.jpa.partition.BaseRequestPartitionHelperSvc;
import ca.uhn.fhir.jpa.partition.IPartitionLookupSvc;
import ca.uhn.fhir.jpa.partition.RequestPartitionHelperSvc;
import ca.uhn.fhir.jpa.searchparam.SearchParameterMap;
import ca.uhn.fhir.rest.annotation.Transaction;
import ca.uhn.fhir.rest.annotation.TransactionParam;
import ca.uhn.fhir.rest.api.Constants;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import ca.uhn.fhir.rest.server.HardcodedServerAddressStrategy;
import ca.uhn.fhir.rest.server.exceptions.BaseServerResponseException;
import ca.uhn.fhir.rest.server.exceptions.ForbiddenOperationException;
import ca.uhn.fhir.rest.server.exceptions.ResourceNotFoundException;
import ca.uhn.fhir.rest.server.interceptor.partition.RequestTenantPartitionInterceptor;
import ca.uhn.fhir.rest.server.servlet.ServletRequestDetails;
import ca.uhn.fhir.rest.server.servlet.ServletSubRequestDetails;
import ca.uhn.fhir.rest.server.tenant.UrlBaseTenantIdentificationStrategy;
import ca.uhn.fhir.rest.server.util.ServletRequestUtil;
import ca.uhn.fhir.util.HapiExtensions;
import com.fasterxml.jackson.databind.JsonNode;
import com.google.common.collect.ArrayListMultimap;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.hl7.fhir.r4.model.Bundle;
import org.hl7.fhir.r4.model.OperationOutcome;
import org.hl7.fhir.r4.model.Patient;
import org.hl7.fhir.r4.model.StringType;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * #5497: a batch/transaction entry must not run in another partition (facility) than the request that carried the
 * bundle. The refusal is {@link BundlePartitionGuardInterceptor}, installed by {@link LoomTenantStrategyConfiguration}.
 *
 * <p>WHAT IS REAL: the RestfulServer, the Loom tenant strategy, the plugin's PDP and audit interceptors, HAPI's own
 * sub-request builder {@code ServletRequestUtil.getServletSubRequestDetails} (the call BaseTransactionProcessor makes
 * for every entry), HAPI's real {@code RequestPartitionHelperSvc} (the code that fires STORAGE_PARTITION_SELECTED) and
 * HAPI's real {@code RequestTenantPartitionInterceptor} (tenant becomes partition name, as the starter configures it).
 * WHAT IS NOT: {@code BaseTransactionProcessor} and the JPA DAOs are NOT booted (no database in this module's test
 * harness; booting hapi-fhir-jpaserver-base needs a Spring + H2 context the module does not carry). {@link JpaStandIn}
 * is a partition-keyed in-memory store that does what the processor does per entry, in the processor's order: build
 * the sub-request, ask the helper for the partition, then touch that partition's rows. That the guard also stops the
 * real JPA read/write is therefore REASONED from the 8.12.0 source (the helper calls the hook before any DAO access),
 * not measured here; the live receipt is a CRUD probe on the engine image.
 *
 * <p>The seed makes the leak observable: {@code Patient/p1} exists in all three partitions with a DIFFERENT family, so
 * an entry served from the wrong partition shows up as the wrong name, not just as a 200.
 */
class BundlePartitionGuardTest {
  static final String PUBLIC = "https://edge.example/acme/fhir";
  static FakePdp pdp;

  @BeforeAll
  static void up() throws Exception {
    pdp = new FakePdp(InterceptorTest.ROOT.resolve("apps/loom-health-pdp/policies/lhds/interactions/data.json"));
  }

  @AfterAll
  static void down() throws Exception {
    pdp.close();
  }

  @BeforeEach
  void reset() {
    pdp.reset(FakePdp.Mode.ALLOW_ALL);
  }

  /** Records which hooks fire for the bundle and for its entries. */
  public static final class Rec {
    final List<String> preHandled = new CopyOnWriteArrayList<>();
    final List<String> selected = new CopyOnWriteArrayList<>();

    @Hook(Pointcut.SERVER_INCOMING_REQUEST_PRE_HANDLED)
    public void pre(RequestDetails rd) {
      preHandled.add(rd.getTenantId() + "|sub=" + rd.isSubRequest());
    }

    @Hook(Pointcut.STORAGE_PARTITION_SELECTED)
    public void sel(RequestPartitionId p, RequestDetails rd) {
      selected.add(rd.getTenantId() + "|sub=" + rd.isSubRequest());
    }
  }

  /** Partition ids: DEFAULT 0 (the helper reports a null id for it), facility-a 1, facility-b 2. */
  static final Map<String, Integer> IDS = Map.of("facility-a", 1, "facility-b", 2);

  /** The module's stand-in for BaseTransactionProcessor + the DAOs. See the class comment for what it is not. */
  public static final class JpaStandIn {
    final Map<Integer, Map<String, Patient>> db = new HashMap<>();
    /** "READ|2|Patient/p1": every row access the stand-in made, by partition id. EMPTY means nothing was touched. */
    final List<String> access = new CopyOnWriteArrayList<>();
    final AtomicInteger created = new AtomicInteger();
    final RequestPartitionHelperSvc helper;

    JpaStandIn(RequestPartitionHelperSvc helper) {
      this.helper = helper;
      seed(0, "p1", "OwnDefault", "D1");
      seed(0, "p2", "OtherDefault", "D2");
      seed(1, "p1", "OwnA", "A1");
      seed(2, "p1", "SecretB", "B1");
    }

    private void seed(int partition, String id, String family, String identifier) {
      Patient p = new Patient();
      p.setId(id);
      p.addName().setFamily(family);
      p.addIdentifier().setValue(identifier);
      db.computeIfAbsent(partition, k -> new HashMap<>()).put("Patient/" + id, p);
    }

    static int key(RequestPartitionId p) {
      if (p.isAllPartitions() || p.getPartitionIds() == null || p.getPartitionIds().isEmpty()) {
        throw new IllegalStateException("stand-in expects one concrete partition, got " + p);
      }
      Integer id = p.getPartitionIds().get(0);
      return id == null ? 0 : id;
    }

    @Transaction
    public Bundle tx(@TransactionParam Bundle in, ServletRequestDetails srd) {
      boolean batch = in.getType() == Bundle.BundleType.BATCH;
      Map<Integer, Map<String, Patient>> staged = new HashMap<>();
      db.forEach((k, v) -> staged.put(k, new HashMap<>(v)));
      Bundle out = new Bundle();
      out.setType(batch ? Bundle.BundleType.BATCHRESPONSE : Bundle.BundleType.TRANSACTIONRESPONSE);
      for (Bundle.BundleEntryComponent e : in.getEntry()) {
        Bundle.BundleEntryComponent oe = out.addEntry();
        boolean isGet = e.getRequest().getMethod() == Bundle.HTTPVerb.GET;
        try {
          exec(srd, e, oe, staged);
        } catch (BaseServerResponseException ex) {
          // HAPI 8.12.0: a batch entry, and a GET entry of a transaction, report their failure on the entry;
          // a failed WRITE entry of a transaction aborts the whole bundle (rolled back below by never committing).
          if (!batch && !isGet) {
            throw ex;
          }
          oe.getResponse().setStatus(String.valueOf(ex.getStatusCode()));
          OperationOutcome oo = new OperationOutcome();
          oo.addIssue().setSeverity(OperationOutcome.IssueSeverity.ERROR).setCode(OperationOutcome.IssueType.PROCESSING)
              .setDiagnostics(ex.getMessage());
          oe.getResponse().setOutcome(oo);
        }
      }
      db.clear();
      db.putAll(staged); // "commit": only reached when no write entry threw
      return out;
    }

    private void exec(ServletRequestDetails srd, Bundle.BundleEntryComponent e, Bundle.BundleEntryComponent oe,
        Map<Integer, Map<String, Patient>> staged) {
      String verb = e.getRequest().getMethod().toCode();
      ServletSubRequestDetails sub = ServletRequestUtil.getServletSubRequestDetails(
          srd, e.getRequest().hasUrl() ? e.getRequest().getUrl() : "", verb, ArrayListMultimap.create()); // "" as HAPI does
      if (e.getRequest().hasExtension(HapiExtensions.EXTENSION_TRANSACTION_ENTRY_PARTITION_IDS)) {
        // What BaseTransactionProcessor.setRequestPartitionHeaderIfEntryHasTheExtension does.
        sub.setHeaders(Constants.HEADER_X_REQUEST_PARTITION_IDS, List.of(((StringType) e.getRequest()
            .getExtensionByUrl(HapiExtensions.EXTENSION_TRANSACTION_ENTRY_PARTITION_IDS).getValue()).getValue()));
      }
      switch (verb) {
        case "GET" -> {
          String path = e.getRequest().getUrl();
          if (path.endsWith("_history") || path.contains("/$")) {
            // No resource type: the partition helper's path for system history and system-level operations
            // (BaseHapiFhirSystemDao.history passes (rd, null, null)); STORAGE_PARTITION_SELECTED never fires here.
            boolean history = path.endsWith("_history");
            int pid = key(history
                ? helper.determineReadPartitionForRequestForHistory(sub, (String) null, (org.hl7.fhir.instance.model.api.IIdType) null)
                : helper.determineGenericPartitionForRequest(sub));
            access.add((history ? "HISTORY|" : "GENERIC|") + pid);
            Bundle all = new Bundle();
            staged.getOrDefault(pid, Map.of()).values().forEach(p -> all.addEntry().setResource(p));
            oe.setResource(all);
          } else if (sub.getId() != null) {
            int pid = key(helper.determineReadPartitionForRequest(
                sub, ReadPartitionIdRequestDetails.forRead(sub.getResourceName(), sub.getId(), false)));
            access.add("READ|" + pid + "|" + sub.getResourceName() + "/" + sub.getId().getIdPart());
            Patient p = staged.getOrDefault(pid, Map.of()).get("Patient/" + sub.getId().getIdPart());
            if (p == null) {
              throw new ResourceNotFoundException("no such resource in partition " + pid);
            }
            oe.setResource(p);
          } else {
            int pid = key(helper.determineReadPartitionForRequest(
                sub, ReadPartitionIdRequestDetails.forSearchType(sub.getResourceName(), new SearchParameterMap())));
            access.add("SEARCH|" + pid + "|" + sub.getResourceName());
            String[] want = sub.getParameters().get("identifier");
            Bundle hits = new Bundle();
            staged.getOrDefault(pid, Map.of()).values().stream()
                .filter(p -> want == null || p.getIdentifierFirstRep().getValue().equals(want[0]))
                .forEach(p -> hits.addEntry().setResource(p));
            oe.setResource(hits);
          }
          oe.getResponse().setStatus("200");
        }
        case "POST", "PUT" -> {
          Patient res = (Patient) e.getResource();
          int pid = key(helper.determineCreatePartitionForRequest(sub, res, "Patient"));
          String id = "PUT".equals(verb) ? sub.getId().getIdPart() : "new" + created.incrementAndGet();
          access.add("WRITE|" + pid + "|Patient/" + id);
          res.setId(id);
          staged.computeIfAbsent(pid, k -> new HashMap<>()).put("Patient/" + id, res);
          oe.getResponse().setStatus("PUT".equals(verb) ? "200" : "201");
          oe.getResponse().setLocation("Patient/" + id);
        }
        default -> throw new IllegalStateException(verb);
      }
    }
  }

  private static void inject(Object target, Class<?> declaring, String field, Object value) throws Exception {
    Field f = declaring.getDeclaredField(field);
    f.setAccessible(true);
    f.set(target, value);
  }

  /** The real helper, wired by hand the way Spring would: context, broadcaster, settings, partition lookup. */
  private static RequestPartitionHelperSvc helper(ca.uhn.fhir.interceptor.api.IInterceptorBroadcaster bc,
      PartitionSettings settings) throws Exception {
    IPartitionLookupSvc lookup = (IPartitionLookupSvc) Proxy.newProxyInstance(
        IPartitionLookupSvc.class.getClassLoader(), new Class<?>[] {IPartitionLookupSvc.class}, (proxy, m, args) -> {
          if (m.getName().equals("getPartitionByName")) {
            String name = (String) args[0];
            if ("DEFAULT".equals(name)) {
              return null;
            }
            if (IDS.containsKey(name)) {
              return new PartitionEntity().setId(IDS.get(name)).setName(name);
            }
            throw new IllegalArgumentException("unknown partition " + name);
          }
          throw new UnsupportedOperationException(m.getName());
        });
    RequestPartitionHelperSvc h = new RequestPartitionHelperSvc();
    inject(h, BaseRequestPartitionHelperSvc.class, "myFhirContext", FhirContext.forR4Cached());
    inject(h, BaseRequestPartitionHelperSvc.class, "myInterceptorBroadcaster", bc);
    inject(h, RequestPartitionHelperSvc.class, "myPartitionConfigSvc", lookup);
    h.setPartitionSettings(settings);
    return h;
  }

  /** Engine plus its stand-in and the hook recorder. */
  private record Eng(EngineHarness e, JpaStandIn jpa, Rec rec) implements AutoCloseable {
    @Override
    public void close() throws Exception {
      e.close();
    }
  }

  /**
   * The GUARD in isolation: the PDP layer is NOT registered. Since W08a (#5563) the PDP interceptor refuses a
   * foreign-partition entry itself, before the engine runs, so with it present these tests would stop reaching the
   * guard and prove nothing about it. {@link #bothLayersRefuseAForeignEntryAndTheGuardIsStillTheSecond} runs both.
   */
  private Eng engine() throws Exception {
    return engine(false);
  }

  private Eng engine(boolean pdpLayer) throws Exception {
    Rec rec = new Rec();
    JpaStandIn[] holder = new JpaStandIn[1];
    PluginConfig cfg = new PluginConfig("", Duration.ofMillis(300), EngineHarness.TENANT, "", false);
    EngineHarness e = new EngineHarness(EngineHarness.clientFor(pdp, 300), true, cfg, "/fhir", rs -> {
      rs.setTenantIdentificationStrategy(new UrlBaseTenantIdentificationStrategy()); // what the starter sets
      rs.getInterceptorService().registerInterceptor(rec); // before the guard, so it also sees refused entries
      LoomTenantStrategyConfiguration.install(rs); // what the plugin does: strategy + path interceptor + the guard
      rs.setServerAddressStrategy(new HardcodedServerAddressStrategy(PUBLIC));
      PartitionSettings settings = new PartitionSettings().setPartitioningEnabled(true);
      // As the starter does: HAPI's own tenant-partition interceptor first; install(rs, settings) must REPLACE it.
      RequestTenantPartitionInterceptor starters = new RequestTenantPartitionInterceptor();
      starters.setPartitionSettings(settings);
      rs.getInterceptorService().registerInterceptor(starters);
      LoomTenantStrategyConfiguration.install(rs, settings);
      assertEquals(1, rs.getInterceptorService().getAllRegisteredInterceptors().stream()
          .filter(i -> i instanceof RequestTenantPartitionInterceptor).count(), "exactly one tenant-partition interceptor");
      try {
        holder[0] = new JpaStandIn(helper(rs.getInterceptorService(), settings));
      } catch (Exception ex) {
        throw new IllegalStateException(ex);
      }
      rs.setPlainProviders(List.of(holder[0]));
    }, pdpLayer);
    return new Eng(e, holder[0], rec);
  }

  @Test
  void bothLayersRefuseAForeignEntryAndTheGuardIsStillTheSecond() throws Exception {
    // BREAKS when: the PDP layer stops refusing a foreign-facility entry before the engine runs (the bundle would
    // be 200 with a per-entry 403 from the guard, statuses [403]) or the stand-in touches a row. Then the SAME bundle
    // without the PDP layer must still be refused by the guard alone (the second layer is independent, not dead code).
    Bundle foreign = bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "facility-b/Patient/p1");
    try (Eng g = engine(true)) {
      String[] r = post(g.e(), "/facility-a", foreign);
      assertEquals("403", r[0], r[1]);
      assertTrue(r[1].contains("bundle entry 0"), "the PDP layer names the entry: " + r[1]);
      assertEquals(List.of(), g.jpa().access, "nothing touched: " + r[1]);
      g.e().drainAndClear();
    }
    try (Eng g = engine(false)) {
      String[] r = post(g.e(), "/facility-a", foreign);
      assertEquals("200", r[0], r[1]);
      assertEquals(List.of("403"), statuses(r[1]), "the guard alone refuses the entry: " + r[1]);
      assertEquals(List.of(), g.jpa().access, r[1]);
      g.e().drainAndClear();
    }
  }

  // ---- request helpers ----------------------------------------------------------------------

  private static String reader() throws Exception {
    return InterceptorTest.token("acme", "user/*.rs", "");
  }

  private static Bundle.BundleEntryComponent entry(Bundle b, Bundle.HTTPVerb verb, String url) {
    Bundle.BundleEntryComponent e = b.addEntry();
    e.getRequest().setMethod(verb).setUrl(url);
    if (verb != Bundle.HTTPVerb.GET) {
      Patient p = new Patient();
      p.addName().setFamily("Written");
      e.setResource(p);
    }
    return e;
  }

  private static Bundle bundle(Bundle.BundleType type, Bundle.HTTPVerb verb, String... urls) {
    Bundle b = new Bundle();
    b.setType(type);
    for (String u : urls) {
      entry(b, verb, u);
    }
    return b;
  }

  /** @return {httpStatus, body}. {@code base} is "/", "/DEFAULT" or "/facility-a". */
  private static String[] post(EngineHarness e, String base, Bundle b) throws Exception {
    return e.call("POST", base, reader(), FhirContext.forR4Cached().newJsonParser().encodeResourceToString(b),
        "application/fhir+json");
  }

  private static List<String> statuses(String body) throws Exception {
    List<String> out = new ArrayList<>();
    for (JsonNode n : InterceptorTest.JSON.readTree(body).get("entry")) {
      out.add(n.get("response").get("status").asText());
    }
    return out;
  }

  private static String family(String body, int entry) throws Exception {
    return InterceptorTest.JSON.readTree(body).get("entry").get(entry).get("resource").get("name").get(0)
        .get("family").asText();
  }

  // ---- positive controls: same-partition entries still work ---------------------------------

  @Test
  void sameBaseEntriesStillSucceedAtEveryBaseAndReachOnlyThatPartition() throws Exception {
    // BREAKS when: the guard refuses an entry that stays in the bundle's own partition (false refusal; status 403
    // instead of 200/201), or an entry is resolved to another partition (wrong family: OwnA vs OwnDefault vs SecretB).
    String[][] bases = {{"/facility-a", "OwnA", "1"}, {"/", "OwnDefault", "0"}, {"/DEFAULT", "OwnDefault", "0"}};
    for (Bundle.BundleType type : List.of(Bundle.BundleType.BATCH, Bundle.BundleType.TRANSACTION)) {
      for (String[] b : bases) {
        try (Eng g = engine()) {
          Bundle bundle = bundle(type, Bundle.HTTPVerb.GET, "Patient/p1", "Patient?identifier=" + (b[2].equals("1") ? "A1" : "D1"));
          entry(bundle, Bundle.HTTPVerb.POST, "Patient");
          String[] r = post(g.e(), b[0], bundle);
          String ctx = type + " at " + b[0] + ": " + r[1];
          assertEquals("200", r[0], ctx);
          assertEquals(List.of("200", "200", "201"), statuses(r[1]), ctx);
          assertEquals(b[1], family(r[1], 0), ctx);
          assertEquals(List.of("READ|" + b[2] + "|Patient/p1", "SEARCH|" + b[2] + "|Patient", "WRITE|" + b[2] + "|Patient/new1"),
              g.jpa().access, ctx);
          g.e().drainAndClear();
        }
      }
    }
  }

  @Test
  void theBundleRequestFiresPreHandledOnceAndEveryEntryFiresPartitionSelected() throws Exception {
    // This is the evidence for the choice of hook, not a behaviour test of the guard.
    // BREAKS when: HAPI starts routing entries through RestfulServer.handleRequest (preHandled would exceed 1: then
    // SERVER_INCOMING_REQUEST_PRE_HANDLED would cover entries too), or STORAGE_PARTITION_SELECTED stops firing with
    // the entry's own RequestDetails (selected would lose the sub=true rows, and the guard would see nothing).
    try (Eng g = engine()) {
      Bundle b = bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "Patient/p1", "Patient?identifier=A1");
      entry(b, Bundle.HTTPVerb.POST, "Patient");
      assertEquals("200", post(g.e(), "/facility-a", b)[0]);
      assertEquals(List.of("facility-a|sub=false"), g.rec().preHandled, "one PRE_HANDLED, for the bundle only");
      // HAPI fires it more than once for a create (measured on 8.12.0: 6 rows for these 3 entries), so assert "at least
      // one per entry" and "every one carries a sub-request", not an exact count.
      assertTrue(g.rec().selected.size() >= 3, "STORAGE_PARTITION_SELECTED rows: " + g.rec().selected);
      assertTrue(g.rec().selected.stream().allMatch("facility-a|sub=true"::equals),
          "every STORAGE_PARTITION_SELECTED carries the entry's own sub-request: " + g.rec().selected);
      // System-level row: system history and a system op name no resource type. HAPI 9.0.0 (hapi-fhir #8387) fires
      // SELECTED for them too (8.12.0 did not). BREAKS when HAPI stops doing so (no new rows) or fires it without the
      // entry's own sub-request (a row without sub=true).
      int before = g.rec().selected.size();
      Bundle sys = bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "facility-a/_history", "facility-a/$export");
      assertEquals("200", post(g.e(), "/facility-a", sys)[0]);
      assertTrue(g.rec().selected.size() >= before + 2, "SELECTED for both typeless entries: " + g.rec().selected);
      assertTrue(g.rec().selected.stream().allMatch("facility-a|sub=true"::equals),
          "typeless rows carry the entry's own sub-request: " + g.rec().selected);
      assertEquals(2, g.rec().preHandled.size(), "still one PRE_HANDLED per bundle request: " + g.rec().preHandled);
      g.e().drainAndClear();
    }
  }

  // ---- the refusal ---------------------------------------------------------------------------

  /** {base, entry url, the partition that url addresses}. Every row names a partition OTHER than the base's. */
  static final String[][] FOREIGN = {
      {"/facility-a", "facility-b/Patient/p1", "2"},
      {"/", "facility-b/Patient/p1", "2"},
      {"/DEFAULT", "facility-b/Patient/p1", "2"},
      {"/facility-a", "DEFAULT/Patient/p1", "0"}, // reverse: a named facility reaching DEFAULT
      {"/", "facility-a/Patient/p1", "1"}, // reverse: DEFAULT reaching a named facility
      {"/facility-a", "facility-b/Patient?identifier=B1", "2"}, // a search entry
  };

  @Test
  void aBatchEntryAddressingAnotherPartitionIsRefusedPerEntryAndNothingIsTouched() throws Exception {
    // BREAKS when: the guard is not registered or does not compare tenants: the entry is 200 and its family is
    // SecretB / OwnA / OwnDefault of ANOTHER partition, and jpa.access names that partition. A guard that throws for
    // every entry would fail sameBaseEntriesStillSucceed..., so this test cannot be satisfied by refusing everything.
    for (String[] c : FOREIGN) {
      try (Eng g = engine()) {
        String[] r = post(g.e(), c[0], bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, c[1]));
        String ctx = "batch at " + c[0] + " entry " + c[1] + ": " + r[1];
        assertEquals("200", r[0], ctx);
        assertEquals(List.of("403"), statuses(r[1]), ctx);
        assertEquals(List.of(), g.jpa().access, "the stand-in must not have touched ANY row: " + ctx);
        assertFalse(r[1].contains("SecretB") || r[1].contains("OwnA") || r[1].contains("OwnDefault"), "leak: " + ctx);
        assertTrue(r[1].contains("may not switch partition"), "the refusal says why: " + ctx);
        g.e().drainAndClear();
      }
    }
  }

  @Test
  void aTransactionGetEntryAddressingAnotherPartitionIsRefusedOnTheEntry() throws Exception {
    // BREAKS when: as above, for a transaction's GET entries (HAPI reports those per entry, status 403 here).
    for (String[] c : FOREIGN) {
      try (Eng g = engine()) {
        String[] r = post(g.e(), c[0], bundle(Bundle.BundleType.TRANSACTION, Bundle.HTTPVerb.GET, c[1]));
        String ctx = "transaction at " + c[0] + " entry " + c[1] + ": " + r[1];
        assertEquals(List.of("403"), statuses(r[1]), ctx);
        assertEquals(List.of(), g.jpa().access, ctx);
        assertFalse(r[1].contains("SecretB") || r[1].contains("OwnA") || r[1].contains("OwnDefault"), "leak: " + ctx);
        g.e().drainAndClear();
      }
    }
  }

  @Test
  void entriesWithNoResourceTypeAreRefusedToo_systemHistoryAndSystemOperations() throws Exception {
    // BREAKS when: the check lives only at STORAGE_PARTITION_SELECTED, which HAPI 8.12.0 fired only when a resource
    // type is named: facility-b's whole history (SecretB) comes back with status 200 and access holds HISTORY|2.
    String[][] cases = {
        {"/facility-a", "facility-b/_history"}, {"/", "facility-b/_history"}, {"/DEFAULT", "facility-b/_history"},
        {"/facility-a", "facility-b/$export"}, {"/", "facility-b/$export"}, {"/facility-a", "DEFAULT/_history"},
    };
    for (Bundle.BundleType type : List.of(Bundle.BundleType.BATCH, Bundle.BundleType.TRANSACTION)) {
      for (String[] c : cases) {
        try (Eng g = engine()) {
          String[] r = post(g.e(), c[0], bundle(type, Bundle.HTTPVerb.GET, c[1]));
          String ctx = type + " at " + c[0] + " entry " + c[1] + ": " + r[1];
          assertEquals(List.of("403"), statuses(r[1]), ctx);
          assertEquals(List.of(), g.jpa().access, "nothing read from any partition: " + ctx);
          assertFalse(r[1].contains("SecretB") || r[1].contains("OwnDefault") || r[1].contains("OwnA"), "leak: " + ctx);
          g.e().drainAndClear();
        }
      }
    }
  }

  @Test
  void sameBaseNoResourceTypeEntriesStillSucceed() throws Exception {
    // BREAKS when: the IDENTIFY_ANY check refuses a same-partition system history / system op (403), or resolves it
    // to another partition (access names a pid other than 1 / 0). Positive pair for the test above.
    try (Eng g = engine()) {
      String[] r = post(g.e(), "/facility-a", bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "facility-a/_history", "facility-a/$export"));
      assertEquals(List.of("200", "200"), statuses(r[1]), r[1]);
      assertEquals(List.of("HISTORY|1", "GENERIC|1"), g.jpa().access, r[1]);
      assertTrue(r[1].contains("OwnA") && !r[1].contains("SecretB"), r[1]);
      g.e().drainAndClear();
    }
    try (Eng g = engine()) {
      String[] r = post(g.e(), "/DEFAULT", bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "DEFAULT/_history"));
      assertEquals(List.of("200"), statuses(r[1]), r[1]);
      assertEquals(List.of("HISTORY|0"), g.jpa().access, r[1]);
      g.e().drainAndClear();
    }
  }

  @Test
  void aWriteEntryAddressingAnotherPartitionAbortsTheWholeTransactionWith403AndWritesNothing() throws Exception {
    // BREAKS when: the guard is absent: HTTP 200, and facility-b's Patient/p1 is overwritten ("Written") or a
    // facility-b row is created, and the earlier same-partition POST is committed (its row would exist).
    String[][] writes = {
        {"/facility-a", "PUT", "facility-b/Patient/p1"},
        {"/facility-a", "POST", "facility-b/Patient"},
        {"/", "PUT", "facility-b/Patient/p1"},
        {"/facility-a", "PUT", "DEFAULT/Patient/p1"},
    };
    for (String[] w : writes) {
      try (Eng g = engine()) {
        Bundle b = new Bundle();
        b.setType(Bundle.BundleType.TRANSACTION);
        entry(b, Bundle.HTTPVerb.POST, "Patient"); // a legitimate entry first: must be rolled back with the bundle
        entry(b, Bundle.HTTPVerb.fromCode(w[1]), w[2]);
        String[] r = post(g.e(), w[0], b);
        String ctx = "transaction at " + w[0] + " " + w[1] + " " + w[2] + ": " + r[1];
        assertEquals("403", r[0], ctx);
        OperationOutcome oo = (OperationOutcome) FhirContext.forR4Cached().newJsonParser().parseResource(r[1]);
        assertTrue(oo.getIssueFirstRep().getDiagnostics().contains("may not switch partition"), ctx);
        assertEquals("SecretB", g.jpa().db.get(2).get("Patient/p1").getNameFirstRep().getFamily(), "facility-b untouched: " + ctx);
        assertEquals(1, g.jpa().db.get(2).size(), "no row created in facility-b: " + ctx);
        assertEquals(1, g.jpa().db.get(1).size(), "the same-partition POST was rolled back with the bundle: " + ctx);
        g.e().drainAndClear();
      }
    }
  }

  @Test
  void aRefusedEntryDoesNotPoisonItsNeighboursInABatch() throws Exception {
    // BREAKS when: the refusal aborts or reorders a batch (statuses differ from 200,403,200), or the good entries are
    // served from the wrong partition (family != OwnA).
    try (Eng g = engine()) {
      Bundle b = bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "Patient/p1", "facility-b/Patient/p1", "Patient/p1");
      String[] r = post(g.e(), "/facility-a", b);
      assertEquals(List.of("200", "403", "200"), statuses(r[1]), r[1]);
      assertEquals("OwnA", family(r[1], 0));
      assertEquals("OwnA", family(r[1], 2));
      assertEquals(List.of("READ|1|Patient/p1", "READ|1|Patient/p1"), g.jpa().access);
      g.e().drainAndClear();
    }
  }

  @Test
  void anAbsoluteUrlNamingAnotherPartitionBaseServesNothing() throws Exception {
    // BREAKS when: an absolute entry URL ends up resolved to facility-b and served (SecretB in the body, or a READ|2
    // row). HAPI 8.12.0 reads "https:" as the first path token, so this fails closed before or at the guard: this
    // asserts the OUTCOME (nothing served, nothing touched, entry not 200), not which layer stopped it.
    try (Eng g = engine()) {
      String url = g.e().base + "/facility-b/Patient/p1";
      String[] r = post(g.e(), "/facility-a", bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, url));
      assertFalse(r[1].contains("SecretB"), r[1]);
      assertEquals(List.of(), g.jpa().access, r[1]);
      String outcome = r[0].equals("200") ? statuses(r[1]).get(0) : r[0];
      assertNotEquals("200", outcome, "an absolute URL was served: " + r[1]);
      g.e().drainAndClear();
    }
  }

  @Test
  void anEntryThatSelectsAPartitionThroughTheHeaderExtensionIsRefused() throws Exception {
    // BREAKS when: the header comparison is removed: the entry with the extension is served (200). Positive pair: the
    // SAME entry without the extension is 200, so the refusal is caused by the extension and not by the URL.
    try (Eng g = engine()) {
      Bundle b = bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.GET, "Patient/p1", "Patient/p1");
      b.getEntry().get(1).getRequest().addExtension(HapiExtensions.EXTENSION_TRANSACTION_ENTRY_PARTITION_IDS,
          new StringType("2"));
      String[] r = post(g.e(), "/facility-a", b);
      assertEquals(List.of("200", "403"), statuses(r[1]), r[1]);
      assertTrue(r[1].contains("X-Request-Partition-IDs"), r[1]);
      assertEquals(List.of("READ|1|Patient/p1"), g.jpa().access);
      g.e().drainAndClear();
    }
  }

  @Test
  void aBlankUrlPostKeepsTheBundlesPartitionInsteadOfFallingToDefault() throws Exception {
    // BREAKS when: LoomTenantIdentificationStrategy resolves an empty entry path to DEFAULT (it did before #5497):
    // the entry would then switch partition, and the guard would refuse a legitimate same-facility POST (403).
    try (Eng g = engine()) {
      String[] r = post(g.e(), "/facility-a", bundle(Bundle.BundleType.BATCH, Bundle.HTTPVerb.POST, ""));
      assertEquals(List.of("201"), statuses(r[1]), r[1]);
      assertEquals(List.of("WRITE|1|Patient/new1"), g.jpa().access, r[1]);
      g.e().drainAndClear();
    }
  }

  // ---- the guard itself, without the server -------------------------------------------------

  @Test
  void theGuardRefusesAnUnrememberedSubRequestButNotAPlainRequest() {
    // BREAKS when: a sub-request with no remembered parent is let through (cannot-establish must fail closed), or a
    // request that never came through the REST layer (a job) is refused (it has no parent to differ from).
    BundlePartitionGuardInterceptor guard = new BundlePartitionGuardInterceptor();
    RequestPartitionId any = RequestPartitionId.fromPartitionName("facility-a");
    ServletRequestDetails parent = new ServletRequestDetails((ca.uhn.fhir.interceptor.api.IInterceptorBroadcaster) null);
    parent.setTenantId("facility-a");
    ServletSubRequestDetails sub = new ServletSubRequestDetails(parent);
    sub.setTenantId("facility-a");
    ForbiddenOperationException e = assertThrows(ForbiddenOperationException.class, () -> guard.refuseForeignPartition(any, sub));
    assertTrue(e.getMessage().contains("could not be established"), e.getMessage());
    guard.refuseForeignPartition(any, parent); // plain request, nothing remembered: not a bundle entry
    guard.remember(parent);
    guard.refuseForeignPartition(any, sub); // remembered and equal: positive control
    sub.setTenantId("facility-b");
    assertThrows(ForbiddenOperationException.class, () -> guard.refuseForeignPartition(any, sub));
  }
}
