package ai.loom.health.fhir.outbox;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

/**
 * The wiring the starter depends on: it takes the interceptor from the Spring context when a bean exists and builds it by
 * reflection (no writer) otherwise. The real starter is exercised by config/probe/engine-config-probe.sh C12.
 */
class LoomOutboxConfigurationTest {
  static final String NAME = LoomOutboxInterceptor.class.getName();

  /** A DataSource whose statements record their SQL, so "the schema was ensured" is observable. */
  static DataSource recording(List<String> sql) {
    Statement statement = proxy(Statement.class, (method, args) -> {
      if (method.equals("execute")) {
        sql.add((String) args[0]);
      }
      return method.equals("execute") ? Boolean.FALSE : null;
    });
    Connection connection = proxy(Connection.class, (method, args) -> method.equals("createStatement") ? statement : null);
    return proxy(DataSource.class, (method, args) -> method.equals("getConnection") ? connection : null);
  }

  interface Answer {
    Object answer(String method, Object[] args);
  }

  static <T> T proxy(Class<T> type, Answer a) {
    return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, (p, m, args) -> {
      if (m.getName().equals("hashCode")) {
        return System.identityHashCode(p);
      }
      if (m.getName().equals("equals")) {
        return p == args[0];
      }
      return a.answer(m.getName(), args);
    }));
  }

  static AnnotationConfigApplicationContext context(Map<String, Object> props, List<String> sql) {
    AnnotationConfigApplicationContext c = new AnnotationConfigApplicationContext();
    c.getEnvironment().getPropertySources().addFirst(new MapPropertySource("test", props));
    c.registerBean(DataSource.class, () -> recording(sql));
    c.register(LoomOutboxConfiguration.class);
    c.refresh();
    return c;
  }

  @Test
  void listedInterceptorIsABeanWithItsSchemaEnsured() {
    // BREAKS when: no bean is declared (the starter then builds the class itself, with no writer), or the bean is
    // declared without setDataSource (no CREATE TABLE is recorded).
    List<String> sql = new ArrayList<>();
    try (AnnotationConfigApplicationContext c = context(Map.of(LoomOutboxConfiguration.LIST_KEY, "a.B, " + NAME), sql)) {
      assertEquals(1, c.getBeanNamesForType(LoomOutboxInterceptor.class).length);
      assertEquals(1, sql.size());
      assertTrue(sql.get(0).contains("CREATE TABLE IF NOT EXISTS loom_outbox"), sql.get(0));
    }
  }

  @Test
  void anEngineThatDoesNotListItGetsNoBeanAndNoTable() {
    // BREAKS when: the condition is removed. The list below is the one the control plane renders today.
    List<String> sql = new ArrayList<>();
    String rendered = "ai.loom.health.fhir.pdp.LoomPdpInterceptor,ai.loom.health.fhir.audit.LoomAuditInterceptor";
    try (AnnotationConfigApplicationContext c = context(Map.of(LoomOutboxConfiguration.LIST_KEY, rendered), sql)) {
      assertEquals(0, c.getBeanNamesForType(LoomOutboxInterceptor.class).length);
      assertTrue(sql.isEmpty(), sql.toString());
    }
  }

  @Test
  void theListIsReadCommaSeparatedAndIndexed() {
    // BREAKS when: the indexed form (a YAML list) is ignored, or a name is matched by substring.
    assertTrue(LoomOutboxConfiguration.listed(env(Map.of(LoomOutboxConfiguration.LIST_KEY + "[0]", "a.B",
        LoomOutboxConfiguration.LIST_KEY + "[1]", NAME))));
    assertTrue(LoomOutboxConfiguration.listed(env(Map.of(LoomOutboxConfiguration.LIST_KEY, NAME))));
    assertFalse(LoomOutboxConfiguration.listed(env(Map.of(LoomOutboxConfiguration.LIST_KEY, NAME + "Disabled"))));
    assertFalse(LoomOutboxConfiguration.listed(env(Map.of())));
  }

  static StandardEnvironment env(Map<String, Object> props) {
    StandardEnvironment e = new StandardEnvironment();
    e.getPropertySources().addFirst(new MapPropertySource("test", props));
    return e;
  }

  @Test
  void theStarterFindsTheConfiguration() throws Exception {
    // BREAKS when: the class is dropped from the auto-configuration imports file (no bean in the running engine).
    String imports = "/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports";
    try (InputStream in = LoomOutboxConfiguration.class.getResourceAsStream(imports)) {
      String text = new String(in.readAllBytes(), StandardCharsets.UTF_8);
      assertTrue(text.lines().anyMatch(l -> l.trim().equals(LoomOutboxConfiguration.class.getName())), text);
    }
  }
}
