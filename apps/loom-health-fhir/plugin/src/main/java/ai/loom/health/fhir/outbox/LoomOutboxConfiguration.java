package ai.loom.health.fhir.outbox;

import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.context.annotation.Conditional;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.core.type.AnnotatedTypeMetadata;

/**
 * Makes {@link LoomOutboxInterceptor} a Spring bean wired to the engine's own DataSource.
 *
 * <p>The starter's {@code registerCustomInterceptors} asks the context for a bean of each listed class and, when there is
 * none, builds the class by reflection. A reflectively built instance is never injected, so it had no writer and every
 * write failed with "outbox writer is not configured".
 *
 * <p>The bean exists ONLY when {@code hapi.fhir.custom-interceptor-classes} names the interceptor, so an engine that does
 * not enable the outbox gets no table and no bean. The DataSource is a required argument: without one the engine does not
 * start. Registered through META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports.
 */
@Configuration(proxyBeanMethods = false)
public class LoomOutboxConfiguration {
  static final String LIST_KEY = "hapi.fhir.custom-interceptor-classes";

  @Bean
  @Conditional(Listed.class)
  public static LoomOutboxInterceptor loomOutboxInterceptor(DataSource dataSource) {
    LoomOutboxInterceptor interceptor = new LoomOutboxInterceptor();
    interceptor.setDataSource(dataSource);
    return interceptor;
  }

  /** True when the configured interceptor list names the outbox interceptor. */
  static final class Listed implements Condition {
    @Override
    public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
      return listed(context.getEnvironment());
    }
  }

  /** The list arrives either comma separated (environment variable) or indexed (a YAML list). */
  static boolean listed(Environment env) {
    List<String> names = new ArrayList<>();
    String joined = env.getProperty(LIST_KEY);
    if (joined != null) {
      names.addAll(List.of(joined.split(",")));
    }
    for (int i = 0; ; i++) {
      String one = env.getProperty(LIST_KEY + "[" + i + "]");
      if (one == null) {
        break;
      }
      names.add(one);
    }
    return names.stream().anyMatch(n -> n.trim().equals(LoomOutboxInterceptor.class.getName()));
  }
}
