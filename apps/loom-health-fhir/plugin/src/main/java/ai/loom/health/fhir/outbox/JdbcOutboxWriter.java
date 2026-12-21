package ai.loom.health.fhir.outbox;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import javax.sql.DataSource;
import org.springframework.jdbc.datasource.DataSourceUtils;

/**
 * Writes the row on the connection bound to the current Spring transaction
 * ({@link DataSourceUtils#getConnection}), so it commits or rolls back with the resource.
 * Outside a transaction it would auto-commit on its own connection, which is why the interceptor
 * only calls it from the STORAGE_PRECOMMIT pointcuts.
 */
public final class JdbcOutboxWriter implements OutboxWriter {
  private static final String INSERT =
      "INSERT INTO loom_outbox (tenant, kind, resource_type, id, version_id, op, hash) VALUES (?,?,?,?,?,?,?)";

  private final DataSource dataSource;

  public JdbcOutboxWriter(DataSource dataSource) {
    this.dataSource = dataSource;
  }

  /** Idempotent DDL (the table is additive, ADR-007 reversal cost low). Call once at startup. */
  public void ensureSchema() {
    Connection c = DataSourceUtils.getConnection(dataSource);
    try (InputStream in = JdbcOutboxWriter.class.getResourceAsStream("outbox.sql")) {
      if (in == null) {
        throw new IllegalStateException("outbox.sql resource missing from the plugin jar");
      }
      String sql = new String(in.readAllBytes(), StandardCharsets.UTF_8);
      try (Statement s = c.createStatement()) {
        s.execute(sql);
      }
    } catch (IOException | SQLException e) {
      throw new IllegalStateException("outbox schema could not be ensured", e);
    } finally {
      DataSourceUtils.releaseConnection(c, dataSource);
    }
  }

  @Override
  public void write(OutboxRow r) {
    Connection c = DataSourceUtils.getConnection(dataSource);
    try (PreparedStatement ps = c.prepareStatement(INSERT)) {
      ps.setString(1, r.tenant());
      ps.setString(2, r.kind());
      ps.setString(3, r.resourceType());
      ps.setString(4, r.id());
      ps.setString(5, r.versionId());
      ps.setString(6, r.op());
      ps.setString(7, r.hash());
      ps.executeUpdate();
    } catch (SQLException e) {
      // Message carries no row content: only that the insert failed.
      throw new IllegalStateException("outbox insert failed (sqlstate " + e.getSQLState() + ")", e);
    } finally {
      DataSourceUtils.releaseConnection(c, dataSource);
    }
  }
}
