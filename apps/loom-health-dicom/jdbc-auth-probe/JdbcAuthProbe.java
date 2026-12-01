// Proves the Entra JDBC auth plugin is reachable the way the archive reaches it: through the class loader of
// pgjdbc (JBoss module org.postgresql), not through any class path. Run by scripts/verify-jdbc-auth.sh.
// Prints one JSON line; exit 1 on any failed step.
import java.util.Properties;
import java.util.ServiceLoader;

public class JdbcAuthProbe {
  public static void main(String[] args) throws Exception {
    String plugin = args[0];
    ClassLoader pg = org.postgresql.Driver.class.getClassLoader();
    // Same lookup pgjdbc performs for authenticationPluginClassName.
    Class<?> c = Class.forName(plugin, true, pg);
    boolean implementsPgPlugin = org.postgresql.plugin.AuthenticationPlugin.class.isAssignableFrom(c);
    Object inst = c.getConstructor(Properties.class).newInstance(new Properties());
    // azure-core picks its HTTP client by ServiceLoader on its own loader; it must find the JDK one.
    ClassLoader azure = Class.forName("com.azure.core.http.HttpClient", true, pg).getClassLoader();
    boolean httpProvider = false;
    String providers = "";
    for (Object p : ServiceLoader.load(Class.forName("com.azure.core.http.HttpClientProvider", true, pg).asSubclass(Object.class), azure)) {
      httpProvider = true;
      providers += (providers.isEmpty() ? "" : ",") + p.getClass().getName();
    }
    // Create the REAL client inside the module loader: finding the provider is not enough, building the JDK client
    // links java.net.http and can still die with NoClassDefFoundError if the module does not see it.
    Object client = Class.forName("com.azure.core.http.HttpClient", true, pg).getMethod("createDefault").invoke(null);
    String clientClass = client.getClass().getName();
    if (!clientClass.startsWith("com.azure.core.http.jdk.httpclient.")) {
      System.out.println("{\"loadable\":true,\"httpClient\":\"" + clientClass + "\",\"error\":\"not the JDK client\"}");
      System.exit(1);
    }
    System.out.println("{\"httpClient\":\"" + clientClass + "\",\"loadable\":true,\"implementsAuthenticationPlugin\":" + implementsPgPlugin
        + ",\"instantiated\":" + (inst != null) + ",\"httpClientProvider\":" + httpProvider + ",\"providers\":\"" + providers + "\"}");
    if (!implementsPgPlugin || !httpProvider) System.exit(1);
  }
}
