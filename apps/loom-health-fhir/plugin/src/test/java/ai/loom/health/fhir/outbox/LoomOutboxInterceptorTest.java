package ai.loom.health.fhir.outbox;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.loom.health.fhir.pdp.PluginConfig;
import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.rest.server.servlet.ServletRequestDetails;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.hl7.fhir.r4.model.Patient;
import org.junit.jupiter.api.Test;

/** Every assertion names the input that breaks it ("BREAKS when"). */
class LoomOutboxInterceptorTest {
  static final FhirContext CTX = FhirContext.forR4Cached();
  // A distinctive, obviously synthetic surname so a leak into a row is findable.
  static final String SURNAME = "Zzsynthetic-Surname-Marker";

  static PluginConfig cfg(String tenant) {
    return new PluginConfig("http://pdp.invalid", Duration.ofMillis(100), tenant, "", false);
  }

  static ServletRequestDetails rd() {
    // ServletRequestDetails has no setter for the context; override the getter the interceptor reads.
    return new ServletRequestDetails() {
      @Override
      public FhirContext getFhirContext() {
        return CTX;
      }
    };
  }

  static Patient patient(String id, String version) {
    Patient p = new Patient();
    p.setId("Patient/" + id + "/_history/" + version);
    p.addName().setFamily(SURNAME);
    return p;
  }

  @Test
  void oneRowPerWriteWithTheRightOp() {
    // BREAKS when: a pointcut is not hooked (fewer rows than writes) or an op label is swapped.
    List<OutboxRow> rows = new ArrayList<>();
    LoomOutboxInterceptor i = new LoomOutboxInterceptor(rows::add, cfg("t-one"));
    i.created(patient("a", "1"), rd());
    i.updated(patient("a", "1"), patient("a", "2"), rd());
    i.deleted(patient("a", "3"), rd());
    assertEquals(List.of("create", "update", "delete"), rows.stream().map(OutboxRow::op).toList());
    assertEquals(List.of("1", "2", "3"), rows.stream().map(OutboxRow::versionId).toList());
    assertTrue(rows.stream().allMatch(r -> r.tenant().equals("t-one") && r.kind().equals("fhir")
        && r.resourceType().equals("Patient") && r.id().equals("a")));
  }

  @Test
  void rowCarriesNoPayload() {
    // BREAKS when: any field of the row embeds resource content. The value that fails it: the surname "Zzsynthetic-Surname-Marker" appearing anywhere in OutboxRow.toString().
    List<OutboxRow> rows = new ArrayList<>();
    new LoomOutboxInterceptor(rows::add, cfg("t-one")).created(patient("a", "1"), rd());
    assertEquals(1, rows.size());
    assertFalse(rows.get(0).toString().contains(SURNAME), rows.get(0).toString());
    assertEquals(64, rows.get(0).hash().length());
  }

  @Test
  void hashChangesWhenTheBodyChanges() {
    // BREAKS when: the hash is computed from id/version only, so two bodies at one version collide.
    List<OutboxRow> rows = new ArrayList<>();
    LoomOutboxInterceptor i = new LoomOutboxInterceptor(rows::add, cfg("t-one"));
    Patient other = patient("a", "1");
    other.getNameFirstRep().setFamily("Zzsynthetic-Other-Marker");
    i.created(patient("a", "1"), rd());
    i.created(other, rd());
    assertTrue(!rows.get(0).hash().equals(rows.get(1).hash()));
  }

  @Test
  void writerFailurePropagatesSoTheTransactionRollsBack() {
    // BREAKS when: the interceptor swallows the writer's exception (the resource would commit with no row).
    LoomOutboxInterceptor i = new LoomOutboxInterceptor(r -> { throw new IllegalStateException("db down"); }, cfg("t-one"));
    assertThrows(IllegalStateException.class, () -> i.created(patient("a", "1"), rd()));
  }

  @Test
  void noTenantFailsClosed() {
    // BREAKS when: a blank LOOM_HEALTH_TENANT writes a row under an empty tenant instead of refusing.
    List<OutboxRow> rows = new ArrayList<>();
    LoomOutboxInterceptor i = new LoomOutboxInterceptor(rows::add, cfg(""));
    assertThrows(IllegalStateException.class, () -> i.created(patient("a", "1"), rd()));
    assertEquals(0, rows.size());
  }

  @Test
  void noWriterFailsClosed() {
    // BREAKS when: a missing DataSource silently skips the row.
    LoomOutboxInterceptor i = new LoomOutboxInterceptor(null, cfg("t-one"));
    assertThrows(IllegalStateException.class, () -> i.created(patient("a", "1"), rd()));
  }
}
