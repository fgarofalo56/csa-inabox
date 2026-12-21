package ai.loom.health.fhir.outbox;

/**
 * One ADR-007 outbox row as the engine writes it. There is deliberately no payload field: the event
 * path never carries clinical content (consumers fetch by id and version).
 *
 * @param hash SHA-256 (hex) of the resource's canonical JSON at this version; lets a consumer detect
 *     a changed body without the body travelling.
 */
public record OutboxRow(
    String tenant, String kind, String resourceType, String id, String versionId, String op, String hash) {}
