package ai.loom.health.fhir.outbox;

import ai.loom.health.fhir.pdp.PluginConfig;
import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Interceptor;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import javax.sql.DataSource;
import org.hl7.fhir.instance.model.api.IBaseResource;
import org.springframework.beans.factory.annotation.Autowired;

/**
 * ADR-007 transactional outbox for the FHIR engine (LHDS W2-4). One row per committed create,
 * update and delete, written in the SAME database transaction (the {@code STORAGE_PRECOMMIT_*}
 * pointcuts run before commit). A failed insert throws, so the resource write rolls back: the
 * outbox can never be missing a committed write.
 *
 * <p>The row has no payload. Only the SHA-256 of the resource JSON is recorded.
 */
@Interceptor
public class LoomOutboxInterceptor {
  private final PluginConfig config;
  private volatile OutboxWriter writer;

  /** Instantiated by the HAPI starter from {@code hapi.fhir.custom-interceptor-classes}. */
  public LoomOutboxInterceptor() {
    this.config = PluginConfig.fromEnv(System.getenv());
  }

  public LoomOutboxInterceptor(OutboxWriter writer, PluginConfig config) {
    this.writer = writer;
    this.config = config;
  }

  /** Spring injects the engine's DataSource when the starter builds this bean; the schema is ensured once. */
  @Autowired(required = false)
  public void setDataSource(DataSource dataSource) {
    if (this.writer == null && dataSource != null) {
      JdbcOutboxWriter w = new JdbcOutboxWriter(dataSource);
      w.ensureSchema();
      this.writer = w;
    }
  }

  @Hook(Pointcut.STORAGE_PRECOMMIT_RESOURCE_CREATED)
  public void created(IBaseResource resource, RequestDetails rd) {
    record(resource, rd, "create");
  }

  @Hook(Pointcut.STORAGE_PRECOMMIT_RESOURCE_UPDATED)
  public void updated(IBaseResource oldResource, IBaseResource resource, RequestDetails rd) {
    record(resource, rd, "update");
  }

  @Hook(Pointcut.STORAGE_PRECOMMIT_RESOURCE_DELETED)
  public void deleted(IBaseResource resource, RequestDetails rd) {
    record(resource, rd, "delete");
  }

  private void record(IBaseResource resource, RequestDetails rd, String op) {
    OutboxWriter w = writer;
    if (w == null) {
      // Fail closed: an engine that cannot record a change must not accept the write.
      throw new IllegalStateException("outbox writer is not configured");
    }
    String tenant = config.fixedTenant();
    if (tenant == null || tenant.isEmpty()) {
      throw new IllegalStateException("LOOM_HEALTH_TENANT is not set; outbox row has no tenant");
    }
    String json = rd.getFhirContext().newJsonParser().encodeResourceToString(resource);
    String version = resource.getIdElement().getVersionIdPart();
    w.write(new OutboxRow(
        tenant,
        "fhir",
        resource.fhirType(),
        resource.getIdElement().getIdPart(),
        version == null ? "" : version,
        op,
        sha256Hex(json)));
  }

  static String sha256Hex(String s) {
    try {
      return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }
}
