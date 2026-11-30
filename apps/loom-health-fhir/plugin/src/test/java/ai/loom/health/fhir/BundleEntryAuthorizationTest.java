package ai.loom.health.fhir;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.interceptor.api.Pointcut;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.hl7.fhir.r4.model.Bundle;
import org.hl7.fhir.r4.model.Observation;
import org.hl7.fhir.r4.model.OperationOutcome;
import org.hl7.fhir.r4.model.Patient;
import org.hl7.fhir.r4.model.Reference;
import org.hl7.fhir.r4.model.Resource;
import org.hl7.fhir.r4.model.StringType;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * W08a (#5563): every entry of a batch/transaction is decided by the PDP with the input a standalone request for that
 * entry would carry, and one denied or undecidable entry refuses the whole bundle. The engine is a real HAPI
 * RestfulServer; its transaction processor is a stand-in that only COUNTS (handlerCalls) and can be told what to
 * answer, so "the engine did no work" is measurable. The PDP is {@link FakePdp}: it applies the real role map for the
 * envelope ($batch/$transaction) and the scope-letter/type/compartment rules for entries. These tests prove the
 * INTERCEPTOR's behaviour against the contract, not the Rego (authz_test.rego covers that).
 */
class BundleEntryAuthorizationTest {
  static final ObjectMapper JSON = new ObjectMapper();
  static final FhirContext FHIR = FhirContext.forR4Cached();
  static final Path ROOT = Path.of(System.getProperty("loom.repo.root", "../../.."));
  static final String MARKER = "SECRET-MARKER-7f3a";
  static FakePdp pdp;
  static EngineHarness engine;

  @BeforeAll
  static void up() throws Exception {
    pdp = new FakePdp(ROOT.resolve("apps/loom-health-pdp/policies/lhds/interactions/data.json"));
    engine = new EngineHarness(EngineHarness.clientFor(pdp, 300), true);
  }

  @AfterAll
  static void down() throws Exception {
    engine.close();
    pdp.close();
  }

  @BeforeEach
  void reset() throws InterruptedException {
    engine.drainAndClear();
    pdp.reset(FakePdp.Mode.NORMAL);
  }

  static String tok(String scope, String patient, String... roles) throws Exception {
    var e = Base64.getUrlEncoder().withoutPadding();
    String h = e.encodeToString("{\"alg\":\"none\"}".getBytes(StandardCharsets.UTF_8));
    String p = e.encodeToString(JSON.writeValueAsBytes(Map.of(
        "tenant", "acme", "scope", scope, "patient", patient, "sub", "u-1", "client_id", "c-1",
        "lhds_roles", List.of(roles))));
    return h + "." + p + ".sig";
  }

  static String reader() throws Exception {
    return tok("user/*.rs", "", "fhir-data-reader");
  }

  static String writer() throws Exception {
    return tok("user/*.cruds", "", "fhir-data-writer");
  }

  static String patientWriter(String patient) throws Exception {
    return tok("patient/*.cruds", patient, "fhir-data-writer");
  }

  static Bundle bundle(Bundle.BundleType type, Bundle.BundleEntryComponent... entries) {
    Bundle b = new Bundle();
    b.setType(type);
    for (Bundle.BundleEntryComponent e : entries) {
      b.addEntry(e);
    }
    return b;
  }

  static Bundle.BundleEntryComponent entry(Bundle.HTTPVerb method, String url, Resource body) {
    Bundle.BundleEntryComponent e = new Bundle.BundleEntryComponent();
    e.getRequest().setMethod(method).setUrl(url);
    e.setResource(body);
    return e;
  }

  static Observation obsFor(String patient) {
    Observation o = EngineHarness.obs("new-" + patient, patient, "vital-signs");
    o.setId((String) null); // a create carries no id
    o.setValue(new StringType(MARKER));
    return o;
  }

  static String[] post(String token, Bundle b) throws Exception {
    return engine.call("POST", "/", token, FHIR.newJsonParser().encodeResourceToString(b), "application/fhir+json");
  }

  /** The PDP inputs after the first (the envelope): one per DISTINCT entry question. */
  static List<JsonNode> entryInputs() {
    List<JsonNode> out = new ArrayList<>();
    for (int i = 1; i < pdp.inputs.size(); i++) {
      out.add(pdp.inputs.get(i).get("request"));
    }
    return out;
  }

  // ---- reader + write entry -----------------------------------------------------------------

  @Test
  void aReaderTransactionHoldingOneWriteEntryIs403NamingTheEntryAndNeverReachesTheEngine() throws Exception {
    // BREAKS when: the per-entry loop is skipped or an entry's interaction is read as "read" for a POST: the envelope
    // permit (reader role lists $transaction) would then let the bundle through (200, handlerCalls 1), or the
    // index would be wrong. Entry 1 is the write; entry 0 is a read the reader may do.
    Bundle b = bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.GET, "Patient/p1", null),
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")));
    String[] r = post(reader(), b);
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get(), "a refused bundle must do no work, not even its permitted entries");
    assertTrue(r[1].contains("bundle entry 1"), "the OperationOutcome names the entry index: " + r[1]);
    assertFalse(r[1].contains(MARKER), "the refusal never echoes resource content: " + r[1]);
    List<JsonNode> in = entryInputs();
    assertEquals(2, in.size(), "envelope + entry 0 + entry 1 are the only questions");
    assertEquals("read", in.get(0).get("interaction").asText());
    assertEquals("create", in.get(1).get("interaction").asText());
    engine.awaitAudits(1);
    assertEquals("deny", engine.audits.get(0).decision());
    assertEquals("bundle-entry[1]:create:scope-denied", engine.audits.get(0).reason());
    assertFalse(r[1].contains("scope-denied"), "the client learns no rule name");

    // positive control: the SAME reader token with only the read entry is allowed through.
    reset();
    String[] ok = post(reader(), bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.GET, "Patient/p1", null)));
    assertEquals("200", ok[0], ok[1]);
    assertEquals(1, engine.handlerCalls.get());
  }

  // ---- writer, same partition ---------------------------------------------------------------

  @Test
  void aWriterBundleOfAllowedEntriesIs200AndEachEntryAsksWhatItsStandaloneRequestAsks() throws Exception {
    // BREAKS when: an entry is not decided (inputs shorter than 4 entries), is decided with the wrong interaction
    // (create/update/read/delete are asserted in order), or its input differs from the standalone request's
    // (the JsonNode equality below compares every field, including tenant, base-less partition and the lists).
    Observation upd = EngineHarness.obs("o1", "p1", "vital-signs");
    Bundle b = bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")),
        entry(Bundle.HTTPVerb.PUT, "Observation/o1", upd),
        entry(Bundle.HTTPVerb.GET, "Patient/p1", null),
        entry(Bundle.HTTPVerb.DELETE, "Observation/o3", null));
    String[] r = post(writer(), b);
    assertEquals("200", r[0], r[1]);
    assertEquals(1, engine.handlerCalls.get());
    List<JsonNode> in = entryInputs();
    assertEquals(List.of("create", "update", "read", "delete"),
        in.stream().map(n -> n.get("interaction").asText()).toList());
    assertEquals(List.of("Observation", "Observation", "Patient", "Observation"),
        in.stream().map(n -> n.get("resource_type").asText()).toList());
    assertEquals("o1", in.get(1).get("resource_id").asText());
    assertEquals("p1", in.get(0).get("patient_compartment").get(0).asText(), "a create's compartment comes from its body");

    // Same input shape as the standalone request: GET /Patient/p1 with the same token.
    JsonNode entryRead = in.get(2);
    reset();
    String[] solo = engine.call("GET", "/Patient/p1", writer(), null, null);
    assertEquals("200", solo[0], solo[1]);
    assertEquals(pdp.inputs.get(0).get("request"), entryRead,
        "the entry's PDP input must equal the standalone request's, field for field");
  }

  // ---- cross partition / cross patient ------------------------------------------------------

  @Test
  void aForeignPartitionEntryAmongAllowedOnesRefusesTheWholeBundle() throws Exception {
    // BREAKS when: an entry whose URL carries another facility prefix is treated as a plain type (the bundle would be
    // 200) or only that entry is skipped (handlerCalls 1). Entry 1 is the foreign one; entries 0 and 2 are fine.
    Bundle b = bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.GET, "Patient/p1", null),
        entry(Bundle.HTTPVerb.GET, "facility-b/Patient/p1", null),
        entry(Bundle.HTTPVerb.GET, "Patient/p2", null));
    String[] r = post(writer(), b);
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    assertTrue(r[1].contains("bundle entry 1"), r[1]);
    assertEquals(0, entryInputs().size(),
        "the whole bundle is mapped before any entry is asked: entries 0 and 2 get no PDP question either");
    engine.awaitAudits(1);
    assertEquals("bundle-entry[1]:entry-type-unknown", engine.audits.get(0).reason());

    // control: without the foreign entry the same bundle is 200.
    reset();
    String[] ok = post(writer(), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.GET, "Patient/p1", null), entry(Bundle.HTTPVerb.GET, "Patient/p2", null)));
    assertEquals("200", ok[0], ok[1]);
  }

  @Test
  void aCrossPatientEntryAmongAllowedOnesRefusesTheWholeBundleAndAllowedSiblingsDoNothing() throws Exception {
    // BREAKS when: the per-entry PDP answer is not enforced for a later entry: entry 1 writes for p2 with a p1 token.
    Bundle b = bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")),
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p2")),
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")));
    String[] r = post(patientWriter("p1"), b);
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    assertTrue(r[1].contains("bundle entry 1"), r[1]);
    assertEquals("p2", entryInputs().get(1).get("patient_compartment").get(0).asText());

    reset();
    String[] ok = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")),
        entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1"))));
    assertEquals("200", ok[0], ok[1]);
    assertEquals(1, entryInputs().size(), "two identical entries cost one PDP question");
  }

  // ---- PDP failure ---------------------------------------------------------------------------

  @Test
  void aPdpErrorOnAnEntryRefusesTheBundleNeverAllowsIt() throws Exception {
    // BREAKS when: an exception from the entry's PDP call is swallowed into allow (status 200, handlerCalls 1) or
    // mislabelled as a deny/permit in the audit. The PDP answers the envelope (call 1) and fails every call after it.
    pdp.http500AfterCalls = 1;
    String[] r = post(writer(), bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.GET, "Patient/p1", null)));
    assertEquals("503", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    engine.awaitAudits(1);
    assertEquals("error", engine.audits.get(0).decision());
    assertEquals("bundle-entry[0]:pdp-status", engine.audits.get(0).reason());
    assertEquals(503, engine.audits.get(0).status());
  }

  @Test
  void aSlowPdpOnAnEntryIsATimeoutNotAnAllow() throws Exception {
    // BREAKS when: a timeout on an entry's decision is allowed. The PDP answers the envelope at once, then sleeps
    // 1500 ms against the client's 300 ms bound on the entry's call.
    pdp.slowMs = 1500;
    pdp.slowAfterCalls = 1;
    String[] r = post(writer(), bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.GET, "Patient/p1", null)));
    assertEquals("503", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    engine.awaitAudits(1);
    assertEquals("bundle-entry[0]:pdp-timeout", engine.audits.get(0).reason());
  }

  // ---- references, conditionals, malformed ----------------------------------------------------

  @Test
  void aUrnUuidReferenceIsDecidedAsAnUnboundEntryAndAPatientScopeRefusesIt() throws Exception {
    // BREAKS when: an entry that points at a not-yet-created Patient (urn:uuid) is waved through for a patient/ token
    // (200) because it names no compartment: it must be an UNBOUND request, which a patient/ scope never covers.
    Patient newP = new Patient();
    newP.addName().setFamily("Doe");
    Observation o = new Observation();
    o.setSubject(new Reference("urn:uuid:11111111-1111-1111-1111-111111111111"));
    Bundle.BundleEntryComponent pe = entry(Bundle.HTTPVerb.POST, "Patient", newP);
    pe.setFullUrl("urn:uuid:11111111-1111-1111-1111-111111111111");
    Bundle b = bundle(Bundle.BundleType.TRANSACTION, pe, entry(Bundle.HTTPVerb.POST, "Observation", o));

    String[] denied = post(patientWriter("p1"), b);
    assertEquals("403", denied[0], denied[1]);
    assertEquals(0, engine.handlerCalls.get());
    assertTrue(denied[1].contains("bundle entry 0"), "the Patient create is itself unbound for a patient/ token: " + denied[1]);

    reset();
    String[] ok = post(writer(), b);
    assertEquals("200", ok[0], ok[1]);
    List<JsonNode> in = entryInputs();
    assertEquals(2, in.size(), "both entries are decided separately");
    assertEquals(0, in.get(1).get("patient_compartment").size(), "a urn:uuid subject names no patient: unbound");
  }

  @Test
  void aConditionalCreateSearchCannotReachAnotherPatientsCompartment() throws Exception {
    // BREAKS when: ifNoneExist is ignored: the create for p1 whose If-None-Exist searches p2's resources would be
    // decided as a p1-only request (200) and probe p2's data.
    Bundle.BundleEntryComponent e = entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1"));
    e.getRequest().setIfNoneExist("subject=Patient/p2");
    String[] r = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION, e));
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    Set<String> comp = new HashSet<>();
    entryInputs().get(0).get("patient_compartment").forEach(n -> comp.add(n.asText()));
    assertEquals(Set.of("p1", "p2"), comp, "the entry's compartment is its body's AND its search's");

    reset();
    Bundle.BundleEntryComponent same = entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1"));
    same.getRequest().setIfNoneExist("subject=Patient/p1");
    String[] ok = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION, same));
    assertEquals("200", ok[0], ok[1]);
  }

  @Test
  void aConditionalUpdateIsDecidedByItsSearchCriteria() throws Exception {
    // BREAKS when: a conditional PUT (Observation?subject=...) is decided with no compartment from the query: the p2
    // search would be allowed for a p1 token. Interaction is update with NO resource_id.
    String[] r = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.PUT, "Observation?subject=Patient/p2", EngineHarness.obs("x", "p1", "vital-signs"))));
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    JsonNode req = entryInputs().get(0);
    assertEquals("update", req.get("interaction").asText());
    assertNull(req.get("resource_id"), "a conditional update names no id");

    reset();
    String[] ok = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.PUT, "Observation?subject=Patient/p1", EngineHarness.obs("x", "p1", "vital-signs"))));
    assertEquals("200", ok[0], ok[1]);
  }

  @Test
  void anEntryTheEngineCannotMapIsRefusedNotGuessed() throws Exception {
    // BREAKS when: any of these is waved through: an absolute URL (names another server), a resource whose type is not
    // the URL's, a path with traversal, a method with no interaction (HEAD), an entry with no request at all.
    String[][] cases = {
        {"GET", "http://evil.example/Patient/p1", ""},
        {"GET", "Patient/../Observation/o1", ""},
        {"HEAD", "Patient/p1", ""},
        {"POST", "Observation", "patient-body"},
    };
    for (String[] c : cases) {
      reset();
      Resource body = c[2].isEmpty() ? null : EngineHarness.patient("p1");
      String[] r = post(writer(), bundle(Bundle.BundleType.TRANSACTION,
          entry(Bundle.HTTPVerb.fromCode(c[0]), c[1], body)));
      assertEquals("403", r[0], String.join(" ", c) + " " + r[1]);
      assertEquals(0, engine.handlerCalls.get(), String.join(" ", c));
      assertEquals(0, entryInputs().size(), "an unmappable entry costs no PDP question: " + String.join(" ", c));
    }
    reset();
    Bundle noRequest = new Bundle();
    noRequest.setType(Bundle.BundleType.TRANSACTION);
    noRequest.addEntry().setResource(EngineHarness.patient("p1"));
    String[] r = post(writer(), noRequest);
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
  }

  @Test
  void anOperationShapedUrlWithABodyCannotSmuggleACreateOfAnotherPatientsResource() throws Exception {
    // HAPI 8.12.0 BaseTransactionProcessor runs a POST whose URL is not Type/id/$meta-add|$meta-delete as a CREATE
    // chosen by the BODY's class (res.getClass()), URL ignored. BREAKS when: "$batch" / "Patient/$transaction" is
    // decided as an OPERATION: the reader role lists both ops and the token has a data scope, so the PDP permits it and
    // the Observation for p2 is created by a patient/*.rs token for p1 (200, handlerCalls 1, a PDP question for it).
    String token = tok("patient/*.rs", "p1", "fhir-data-reader");
    Observation forP2 = EngineHarness.obs("x", "p2", "vital-signs");
    for (String url : List.of("$batch", "$transaction", "Patient/$transaction", "Observation/$batch", "$export",
        "Patient/p1/$everything")) {
      reset();
      String[] r = post(token, bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.POST, url, forP2)));
      assertEquals("403", r[0], url + " " + r[1]);
      assertEquals(0, engine.handlerCalls.get(), url);
      assertTrue(r[1].contains("bundle entry 0"), url + " " + r[1]);
      assertEquals(0, entryInputs().size(), "an operation-shaped entry is refused before any PDP question: " + url);
      engine.awaitAudits(1);
      assertTrue(engine.audits.get(0).reason().matches("bundle-entry\\[0\\]:entry-(nested-bundle|operation-not-allowed)"),
          url + " " + engine.audits.get(0).reason());
    }
    // the same two entries as plain GET operations are refused too (the allow-list is empty), never decided as reads.
    reset();
    String[] g = post(token, bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.GET, "Patient/p1/$everything", null)));
    assertEquals("403", g[0], g[1]);
  }

  @Test
  void aBodyMustBeOfTheUrlsTypeAndOnlyWhereTheInteractionCarriesOne() throws Exception {
    // BREAKS when: any of these is decided: a GET or DELETE that carries a resource (200, handlerCalls 1), a create whose
    // body is another type than the URL (HAPI would create the BODY's type), a lowercase type "patient" (HAPI routes it,
    // the PDP compares exact strings, so the entry would be decided as an unknown type). Control: the canonical GET passes.
    Object[][] cases = {
        {Bundle.HTTPVerb.GET, "Patient/p1", EngineHarness.patient("p1")},
        {Bundle.HTTPVerb.DELETE, "Observation/o3", EngineHarness.obs("o3", "p1", "vital-signs")},
        {Bundle.HTTPVerb.POST, "Patient", EngineHarness.obs("x", "p1", "vital-signs")},
        {Bundle.HTTPVerb.PUT, "Observation/o1", EngineHarness.patient("o1")},
        {Bundle.HTTPVerb.GET, "patient/p1", null},
        {Bundle.HTTPVerb.GET, "PATIENT/p1", null},
    };
    for (Object[] c : cases) {
      reset();
      String[] r = post(writer(), bundle(Bundle.BundleType.TRANSACTION,
          entry((Bundle.HTTPVerb) c[0], (String) c[1], (Resource) c[2])));
      String what = c[0] + " " + c[1];
      assertEquals("403", r[0], what + " " + r[1]);
      assertEquals(0, engine.handlerCalls.get(), what);
      assertEquals(0, entryInputs().size(), "refused before any PDP question: " + what);
    }
    reset();
    String[] ok = post(writer(), bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.GET, "Patient/p1", null)));
    assertEquals("200", ok[0], ok[1]);
  }

  @Test
  void aBundleOverTheEntryCapIsRefusedBeforeAnyEntryIsAsked() throws Exception {
    // BREAKS when: the cap is missing or applied after the loop (101 entries would cost PDP questions: inputs > 1) or is off
    // by one (exactly 100 entries must still be allowed: the control below).
    Bundle.BundleEntryComponent[] many = new Bundle.BundleEntryComponent[BundleEntryCap.MAX + 1];
    for (int i = 0; i < many.length; i++) {
      many[i] = entry(Bundle.HTTPVerb.GET, "Patient/p" + i, null);
    }
    String[] r = post(writer(), bundle(Bundle.BundleType.TRANSACTION, many));
    assertEquals("403", r[0], r[1]);
    assertEquals(0, engine.handlerCalls.get());
    assertEquals(0, entryInputs().size(), "no entry was asked");
    assertTrue(r[1].contains("at most " + BundleEntryCap.MAX + " entries"), r[1]);
    reset();
    Bundle.BundleEntryComponent[] exact = java.util.Arrays.copyOf(many, BundleEntryCap.MAX);
    String[] ok = post(writer(), bundle(Bundle.BundleType.TRANSACTION, exact));
    assertEquals("200", ok[0], ok[1]);
    assertEquals(BundleEntryCap.MAX, entryInputs().size());
  }

  /** The cap, pinned LITERALLY (not read from the source) so a silent raise of the constant is a red test. */
  static final class BundleEntryCap {
    static final int MAX = 100;
  }

  @Test
  void anUnparseableBundleBodyIsRefused() throws Exception {
    // BREAKS when: a body nobody could read reaches the engine (handlerCalls 1) or answers 2xx. HAPI itself answers
    // 400 here (the body is parsed for the @TransactionParam after the interceptor hook, which then refuses it with
    // 403 "bundle-unparseable" in the audit if it is the one to see it first); either refusal is correct.
    String[] r = engine.call("POST", "/", writer(), "{\"resourceType\":\"Bundle\",\"type\":\"transaction\",\"entry\":[{{", "application/fhir+json");
    assertTrue(r[0].equals("400") || r[0].equals("403"), r[0] + " " + r[1]);
    assertEquals(0, engine.handlerCalls.get());
  }

  // ---- response filtering ---------------------------------------------------------------------

  static Bundle reply(Bundle.BundleEntryComponent... entries) {
    Bundle b = new Bundle();
    b.setType(Bundle.BundleType.TRANSACTIONRESPONSE);
    for (Bundle.BundleEntryComponent e : entries) {
      b.addEntry(e);
    }
    return b;
  }

  static Bundle.BundleEntryComponent replyEntry(String status, Resource r) {
    Bundle.BundleEntryComponent e = new Bundle.BundleEntryComponent();
    e.getResponse().setStatus(status);
    e.setResource(r);
    return e;
  }

  @Test
  void aReadEntryReplyThatTheScopesDoNotCoverIsRemovedAndTheEntryBecomes403() throws Exception {
    // BREAKS when: filterResponse skips bundle replies (the Practitioner would be returned, 200 with its name) or
    // filters the WHOLE reply instead of the entry (the covered Observation in entry 1 would be lost).
    engine.txHandler = (in, srd) -> reply(
        replyEntry("200", EngineHarness.practitioner("1000")),
        replyEntry("200", EngineHarness.obs("o1", "p1", "vital-signs")));
    String token = tok("user/Patient.rs user/Observation.rs", "", "fhir-data-reader");
    String[] r = post(token, bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.GET, "Patient/p1", null), entry(Bundle.HTTPVerb.GET, "Observation/o1", null)));
    assertEquals("200", r[0], r[1]);
    assertEquals(1, engine.handlerCalls.get());
    assertFalse(r[1].contains("Clinician1000"), "the uncovered resource must not be in the reply: " + r[1]);
    Bundle out = FHIR.newJsonParser().parseResource(Bundle.class, r[1]);
    assertEquals("403 Forbidden", out.getEntry().get(0).getResponse().getStatus());
    assertFalse(out.getEntry().get(0).hasResource());
    assertTrue(out.getEntry().get(0).getResponse().getOutcome() instanceof OperationOutcome);
    assertEquals("o1", out.getEntry().get(1).getResource().getIdElement().getIdPart());
    engine.awaitAudits(1);
  }

  @Test
  void aNestedSearchBundleInTheReplyLosesWhatTheTokenMayNotSee() throws Exception {
    // BREAKS when: the nested searchset is returned as the engine built it (o2 belongs to p2; the over-returning
    // search is what _include/_revinclude leaks look like).
    Bundle search = new Bundle();
    search.setType(Bundle.BundleType.SEARCHSET);
    search.addEntry().setResource(EngineHarness.obs("o1", "p1", "vital-signs"));
    search.addEntry().setResource(EngineHarness.obs("o2", "p2", "vital-signs"));
    engine.txHandler = (in, srd) -> reply(replyEntry("200", search));
    String token = tok("patient/Observation.rs", "p1", "fhir-data-reader");
    String[] r = post(token, bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.GET, "Observation?patient=Patient/p1", null)));
    assertEquals("200", r[0], r[1]);
    Bundle out = FHIR.newJsonParser().parseResource(Bundle.class, r[1]);
    Bundle nested = (Bundle) out.getEntry().get(0).getResource();
    assertEquals(1, nested.getEntry().size(), r[1]);
    assertEquals("o1", nested.getEntry().get(0).getResource().getIdElement().getIdPart());
  }

  @Test
  void whatTheCallerWroteIsEchoedAndAnUnalignedReplyIsFilteredWhole() throws Exception {
    // BREAKS when: write echoes are filtered by read scope (a create-only token would lose its own created resource:
    // entry 0 would have no resource in the aligned case) OR the alignment check is dropped (the extra entry in the
    // second case would keep its Patient although the token cannot read Patients).
    String token = tok("user/Observation.c", "", "fhir-data-writer");
    Bundle sent = bundle(Bundle.BundleType.TRANSACTION, entry(Bundle.HTTPVerb.POST, "Observation", obsFor("p1")));
    engine.txHandler = (in, srd) -> reply(replyEntry("201", EngineHarness.obs("n1", "p1", "vital-signs")));
    String[] r = post(token, sent);
    assertEquals("200", r[0], r[1]);
    Bundle aligned = FHIR.newJsonParser().parseResource(Bundle.class, r[1]);
    assertNotNull(aligned.getEntry().get(0).getResource(), "an aligned write echo is returned: " + r[1]);

    reset();
    engine.txHandler = (in, srd) -> reply(
        replyEntry("201", EngineHarness.obs("n1", "p1", "vital-signs")),
        replyEntry("200", EngineHarness.patient("p1")));
    String[] r2 = post(token, sent);
    assertEquals("200", r2[0], r2[1]);
    Bundle unaligned = FHIR.newJsonParser().parseResource(Bundle.class, r2[1]);
    assertEquals(2, unaligned.getEntry().size());
    assertFalse(unaligned.getEntry().get(0).hasResource(), "position unknown: even the echo is filtered");
    assertFalse(unaligned.getEntry().get(1).hasResource(), "the Patient the token cannot read is removed");
  }

  // ---- the stored-resource re-check inside a bundle -------------------------------------------

  @Test
  void aBundledUpdateIsReCheckedAgainstTheStoredResourceNotTheEnvelope() throws Exception {
    // BREAKS when: authorizeStored re-asks the ENVELOPE's request (interaction=operation, op=$transaction) for the
    // stored resource: the role lists the op, so a p1 token would overwrite p2's Observation o2 (200) with a body that
    // claims subject p1. The processor stand-in fires the real pre-storage hook with o2 (owner p2) as the stored
    // resource, as the JPA layer does for a PUT entry.
    Observation claimsP1 = EngineHarness.obs("o2", "p1", "vital-signs");
    engine.txHandler = (in, srd) -> {
      engine.firePrecommit(Pointcut.STORAGE_PRESTORAGE_RESOURCE_UPDATED,
          EngineHarness.obs("o2", "p2", "vital-signs"), srd);
      return in;
    };
    String[] r = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.PUT, "Observation/o2", claimsP1)));
    assertEquals("403", r[0], r[1]);
    assertEquals(1, engine.handlerCalls.get(), "the entry passed the envelope-time check and reached the processor");
    JsonNode stored = pdp.inputs.get(pdp.inputs.size() - 1).get("request");
    assertEquals("update", stored.get("interaction").asText());
    assertEquals("Observation", stored.get("resource_type").asText());
    assertEquals("p2", stored.get("patient_compartment").get(0).asText());
    assertFalse(stored.has("op"), "the stored check is an update, not the envelope operation");

    // control: the stored resource IS p1's.
    reset();
    engine.txHandler = (in, srd) -> {
      engine.firePrecommit(Pointcut.STORAGE_PRESTORAGE_RESOURCE_UPDATED,
          EngineHarness.obs("o1", "p1", "vital-signs"), srd);
      return in;
    };
    String[] ok = post(patientWriter("p1"), bundle(Bundle.BundleType.TRANSACTION,
        entry(Bundle.HTTPVerb.PUT, "Observation/o1", EngineHarness.obs("o1", "p1", "vital-signs"))));
    assertEquals("200", ok[0], ok[1]);
  }
}
