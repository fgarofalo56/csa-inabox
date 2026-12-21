package ai.loom.health.fhir.outbox;

/**
 * Destination of the outbox row. An implementation MUST write inside the CURRENT database
 * transaction and MUST throw when it could not: the throw rolls the resource write back, so a
 * committed resource always has its row and a failed row never leaves a committed resource.
 */
public interface OutboxWriter {
  void write(OutboxRow row);
}
