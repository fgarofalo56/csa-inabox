package ai.loom.health.fhir.pdp;

import ca.uhn.fhir.context.FhirContext;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.hl7.fhir.instance.model.api.IBaseResource;
import org.hl7.fhir.r4.model.Bundle;

/**
 * Turns one entry of a batch/transaction into the PDP input a STANDALONE request for that entry would
 * produce (W08a, #5563). Same field names, same interaction vocabulary ({@link LoomPdpInterceptor#interactionOf}),
 * same compartment/category resolution ({@link LoomPdpInterceptor#resolveFacts}): the PDP cannot tell a bundle
 * entry from the request it stands for, so no bundle can be wider than the scopes the token holds.
 *
 * <p>Fail closed: an entry this class cannot map to exactly one interaction is REFUSED, never guessed. That covers an
 * absolute URL, an encoded path, a first segment that is not a resource type (which includes a partition prefix such as
 * {@code facility-b/Patient/p1}: {@code BundlePartitionGuardInterceptor} would refuse it later, this refuses it first),
 * a method outside GET/POST/PUT/PATCH/DELETE, a write with no resource, and a body whose type differs from the URL's.
 */
final class BundleEntries {
  private static final Pattern ID = Pattern.compile("[A-Za-z0-9.-]{1,64}");

  /**
   * Most entries one bundle may carry. No bundle-size setting exists in this repo's engine config
   * (HAPI's maximumTransactionBundleSize defaults to unlimited); the only bound there is max_page_size 200
   * (apps/loom-health-fhir/config/application.yaml), so this is half of it.
   */
  static final int MAX_ENTRIES = 100;

  /**
   * Operations decided inside a bundle. EMPTY on purpose: no in-repo caller sends one (the CRUD probe and the console
   * send read, search, create, update, delete only), and HAPI 8.12.0 runs only $meta-add/$meta-delete in a transaction.
   * Add a name here only with a test that proves the engine routes it by URL.
   */
  static final Set<String> OPERATION_ALLOWLIST = Set.of();

  private BundleEntries() {}

  /** One decided-about entry. {@code request} is the full PDP input; {@code interaction} repeats its interaction. */
  record Entry(int index, String interaction, Map<String, Object> request) {}

  /** Thrown for an entry (or bundle) the interceptor cannot map; the interceptor turns it into a 403. */
  static final class Unmappable extends RuntimeException {
    private final int index;

    Unmappable(int index, String why) {
      super(why);
      this.index = index;
    }

    int index() {
      return index;
    }
  }

  /**
   * @param envelope the PDP input already sent for the bundle envelope: tenant, base and partition are inherited from
   *     it, never taken from the entry
   */
  static List<Entry> entriesOf(FhirContext ctx, Bundle bundle, Map<String, Object> envelope) {
    if (bundle.getEntry().size() > MAX_ENTRIES) {
      // Checked before ANY entry is mapped or sent to the PDP: one PDP round trip per distinct entry is the cost being capped.
      throw new Unmappable(-1, "bundle-too-large:" + bundle.getEntry().size());
    }
    List<Entry> out = new ArrayList<>();
    int i = 0;
    for (Bundle.BundleEntryComponent e : bundle.getEntry()) {
      out.add(entryOf(ctx, i, e, envelope));
      i++;
    }
    return out;
  }

  static Entry entryOf(FhirContext ctx, int index, Bundle.BundleEntryComponent e, Map<String, Object> envelope) {
    if (e.getRequest() == null || !e.getRequest().hasMethod() || !e.getRequest().hasUrl()) {
      throw new Unmappable(index, "entry-no-request");
    }
    String method = e.getRequest().getMethod().toCode();
    String url = e.getRequest().getUrl();
    int q = url.indexOf('?');
    String path = q < 0 ? url : url.substring(0, q);
    // an absolute URL names a server, not an entry this engine can decide; only the PATH is tested (a query may
    // legitimately carry a URL, e.g. _profile=http://...)
    if (path.startsWith("//") || path.contains("://")) {
      throw new Unmappable(index, "entry-url-unsupported");
    }
    if (path.startsWith("/")) {
      path = path.substring(1);
    }
    Map<String, String[]> params = q < 0 ? Map.of() : parseQuery(index, url.substring(q + 1));
    String[] seg = path.isEmpty() ? new String[0] : path.split("/", -1);
    for (String s : seg) {
      if (s.isEmpty() || s.equals(".") || s.equals("..") || s.indexOf('%') >= 0 || s.indexOf('\\') >= 0) {
        throw new Unmappable(index, "entry-url-unsupported");
      }
    }
    // HAPI keeps a leading partition segment on an entry URL and the sub-request then runs in THAT partition. The
    // bundle's own partition name is the only prefix this engine may drop; any other leading segment must be a resource
    // type, so "facility-b/Patient/p1" in a bundle sent to facility-a falls through to entry-type-unknown below.
    if (seg.length > 1 && envelope.get("partition") instanceof String own && seg[0].equals(own)) {
      seg = java.util.Arrays.copyOfRange(seg, 1, seg.length);
    }

    String interaction;
    String type = "";
    String id = "";
    String op = "";
    if (seg.length == 0) {
      if (!method.equals("GET")) {
        throw new Unmappable(index, "entry-url-unsupported");
      }
      interaction = "search"; // system-level search: only a wildcard-type scope can cover it
    } else if (seg[0].startsWith("$")) {
      if (seg.length != 1 || !(method.equals("GET") || method.equals("POST"))) {
        throw new Unmappable(index, "entry-url-unsupported");
      }
      interaction = "operation";
      op = seg[0];
    } else if (seg[0].equals("_history")) {
      if (seg.length != 1 || !method.equals("GET")) {
        throw new Unmappable(index, "entry-url-unsupported");
      }
      interaction = "history";
    } else {
      type = seg[0];
      try {
        // HAPI's getResourceDefinition is case-insensitive ("patient" resolves), and so is the engine's own entry
        // routing; the PDP compares types by exact string. Only the canonical spelling is decided, never a lowercase alias.
        if (!ctx.getResourceDefinition(type).getName().equals(type)) {
          throw new Unmappable(index, "entry-type-not-canonical");
        }
      } catch (Unmappable u) {
        throw u;
      } catch (RuntimeException notAResourceType) {
        // includes "<partition>/Type/id": a bundle may not name another partition
        throw new Unmappable(index, "entry-type-unknown");
      }
      if (seg.length == 1) {
        interaction = switch (method) {
          case "GET" -> "search";
          case "POST" -> "create";
          case "PUT" -> "update"; // conditional update (Type?query)
          case "PATCH" -> "patch"; // conditional patch
          case "DELETE" -> "delete"; // conditional delete
          default -> throw new Unmappable(index, "entry-method-unsupported");
        };
      } else if (seg[1].startsWith("$")) {
        if (seg.length != 2 || !(method.equals("GET") || method.equals("POST"))) {
          throw new Unmappable(index, "entry-url-unsupported");
        }
        interaction = "operation";
        op = seg[1];
      } else if (seg[1].equals("_history")) {
        if (seg.length != 2 || !method.equals("GET")) {
          throw new Unmappable(index, "entry-url-unsupported");
        }
        interaction = "history";
      } else if (seg[1].equals("_search")) {
        if (seg.length != 2 || !(method.equals("GET") || method.equals("POST"))) {
          throw new Unmappable(index, "entry-url-unsupported");
        }
        interaction = "search";
      } else {
        if (!ID.matcher(seg[1]).matches()) {
          throw new Unmappable(index, "entry-id-invalid");
        }
        id = seg[1];
        if (seg.length == 2) {
          interaction = switch (method) {
            case "GET" -> "read";
            case "PUT" -> "update";
            case "PATCH" -> "patch";
            case "DELETE" -> "delete";
            default -> throw new Unmappable(index, "entry-method-unsupported");
          };
        } else if (seg.length == 3 && seg[2].startsWith("$") && (method.equals("GET") || method.equals("POST"))) {
          interaction = "operation";
          op = seg[2];
        } else if (seg.length == 3 && seg[2].equals("_history") && method.equals("GET")) {
          interaction = "history";
        } else if (seg.length == 4 && seg[2].equals("_history") && method.equals("GET") && ID.matcher(seg[3]).matches()) {
          interaction = "vread";
        } else {
          throw new Unmappable(index, "entry-url-unsupported");
        }
      }
    }

    if (!op.isEmpty()) {
      // HAPI 8.12.0 BaseTransactionProcessor (POST case): parseUrlForOperationInvocation recognises ONLY
      // <Type>/<id>/$meta-add and $meta-delete. A POST to "$batch", "$transaction" or "Patient/$x" is NOT an operation
      // there: it falls through to a CREATE whose DAO comes from the BODY's class (res.getClass()), URL type ignored.
      // So an operation-shaped URL can never be decided as an operation. Nested bundles are named for the diagnostic.
      if (op.equals("$batch") || op.equals("$transaction")) {
        throw new Unmappable(index, "entry-nested-bundle");
      }
      if (!OPERATION_ALLOWLIST.contains(op)) {
        throw new Unmappable(index, "entry-operation-not-allowed");
      }
    }

    IBaseResource body = e.getResource();
    boolean carriesResource = interaction.equals("create") || interaction.equals("update");
    if (carriesResource) {
      // the engine picks the DAO of a create from the BODY's class, so the body's type MUST be the URL's type.
      if (body == null || !ctx.getResourceType(body).equals(type)) {
        throw new Unmappable(index, "entry-resource-mismatch");
      }
    } else if (body != null) {
      // A GET/DELETE/search carries no resource. A PATCH carries the patch document (Parameters or Binary), never a
      // resource of the URL's type; anything else is refused, as is any other interaction with a body.
      String bt = ctx.getResourceType(body);
      boolean patchDoc = interaction.equals("patch") && (bt.equals("Parameters") || bt.equals("Binary"));
      if (!patchDoc) {
        throw new Unmappable(index, "entry-resource-unexpected");
      }
    }

    Map<String, String[]> allParams = params;
    String ifNoneExist = e.getRequest().getIfNoneExist();
    if (interaction.equals("create") && ifNoneExist != null && !ifNoneExist.isEmpty()) {
      // A conditional create RUNS this search. Its patient/subject terms join the compartment, so a caller cannot
      // probe another patient's resources through it; a body for p1 with ifNoneExist subject=Patient/p2 is
      // a two-compartment request and a patient/ scope refuses it.
      String ine = ifNoneExist.startsWith("?") ? ifNoneExist.substring(1) : ifNoneExist;
      allParams = new LinkedHashMap<>(params);
      allParams.putAll(parseQuery(index, ine));
    }

    Set<String> compartment = new LinkedHashSet<>();
    Set<String> categories = new LinkedHashSet<>();
    LoomPdpInterceptor.resolveFacts(ctx, type, id, allParams, carriesResource ? body : null, compartment, categories);

    Map<String, Object> request = new LinkedHashMap<>();
    request.put("service", "fhir");
    request.put("interaction", interaction);
    request.put("tenant", envelope.get("tenant"));
    request.put("base", envelope.get("base"));
    request.put("resource_type", type.isEmpty() ? "*" : type);
    if (!id.isEmpty()) {
      request.put("resource_id", id);
    }
    if (envelope.containsKey("partition")) {
      request.put("partition", envelope.get("partition"));
    }
    if (!op.isEmpty()) {
      request.put("op", op);
    }
    request.put("patient_compartment", new ArrayList<>(compartment));
    request.put("categories", new ArrayList<>(categories));
    return new Entry(index, interaction, request);
  }

  /** application/x-www-form-urlencoded query, multi-valued; an undecodable query refuses the entry's bundle. */
  static Map<String, String[]> parseQuery(int index, String query) {
    Map<String, List<String>> acc = new LinkedHashMap<>();
    for (String pair : query.split("&")) {
      if (pair.isEmpty()) {
        continue;
      }
      int eq = pair.indexOf('=');
      String k = eq < 0 ? pair : pair.substring(0, eq);
      String v = eq < 0 ? "" : pair.substring(eq + 1);
      try {
        acc.computeIfAbsent(URLDecoder.decode(k, StandardCharsets.UTF_8), x -> new ArrayList<>())
            .add(URLDecoder.decode(v, StandardCharsets.UTF_8));
      } catch (IllegalArgumentException bad) {
        throw new Unmappable(index, "entry-query-undecodable");
      }
    }
    Map<String, String[]> out = new LinkedHashMap<>();
    acc.forEach((k, v) -> out.put(k, v.toArray(new String[0])));
    return out;
  }
}
