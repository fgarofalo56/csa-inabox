# Loom Health DICOM engine: dcm4chee-arc-light 5.35.2 (ADR-002), PostgreSQL flavour.
# Digest = the manifest list of dcm4che/dcm4chee-arc-psql:5.35.2 pulled 2026-11-15. The W0 recipe
# (scripts/measure/health/dicom-engine-deploy.sh) used the bare tag; a digest is stricter. >= 5.35.2
# is required (CISA ICSMA-26-288-02 fixed in 5.35.2). Bump version label, digest and
# tests/hardened-defaults.test.mjs together. Hardening is NOT done here: it lives in the LDAP
# configuration store, applied by ldap/harden.sh from the chart (see README.md).
#
# JAR PATCH LAYER (no .trivyignore). Upstream 5.35.2 ships three jars with CRITICAL findings:
#   netty-handler 4.1.136.Final  CVE-2026-75595, fixed in 4.1.137.Final
#   bcprov-jdk18on 1.84          CVE-2026-8763,  fixed in 1.85
#   kafka-clients 4.2.1          CVE-2026-110985, CVE-2026-111108, CVE-2026-111115, fixed in 4.2.2
# All replace the jar inside the WildFly module tree and the module.xml resource-root is
# rewritten to the new name (a stale name makes the module, and so the archive, fail to load).
# Each jar is verified against the sha256 below at BUILD time (Maven Central publishes the .sha1;
# the sha256 was computed from the same bytes and the sha1 cross-checked 2026-11-15).
# The fix versions are asserted by tests/hardened-defaults.test.mjs, lifted from these ARGs.
# bin/client/jboss-client.jar (a remote-client convenience jar that shades the vulnerable netty,
# loaded by neither the server nor the archive) is removed rather than patched.
#
# ENTRA JDBC AUTH LAYER (LHDS W3-4 slice 2, #5555). The stamp PostgreSQL has password auth DISABLED; the
# archive connects as the tenant identity. The WildFly datasource (dcm4chee-arc.xml) takes its URL suffix
# from POSTGRES_JDBC_PARAMS, which the control plane renders with authenticationPluginClassName=
# com.azure.identity.extensions.jdbc.postgresql.AzurePostgresqlAuthenticationPlugin. pgjdbc (module
# org.postgresql) instantiates that class from ITS OWN module class loader, so the plugin cannot just sit on
# a class path: its jars are resource-roots of that module.
# The jar closure is jdbc-auth.lock.tsv (sha256 per jar, checked at BUILD time; Maven Central .sha1
# cross-checked 2026-12-01). It is the FHIR image's plugin version set, with azure-core-http-jdk-httpclient
# in place of azure-core-http-netty so no second netty (and its CVE surface) enters the archive. slf4j comes
# from WildFly's own org.slf4j module. No Node tooling is added to the image.

# ---- fetch stage: download + verify the replacement jars -------------------------------------
FROM debian:13-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS jarpatch
ARG NETTY_HANDLER_VERSION=4.1.137.Final
ARG NETTY_HANDLER_SHA256=d0e4c6ee4779f59f6ab2fb5d388e4f57147c82270164b37945764bb9bda96a44
ARG BCPROV_VERSION=1.85
ARG BCPROV_SHA256=20af26bf6060bb8005cc2389916812c1e0e998dc48d2ced7131b89461b54cff7
ARG KAFKA_CLIENTS_VERSION=4.2.2
ARG KAFKA_JAR_SHA256=109b6c65c134fd65a424563c8377510f4d42e278e9fef0961d0450173e65496a
RUN set -eu; \
    apt-get update -qq; apt-get install -y -qq --no-install-recommends curl ca-certificates > /dev/null; \
    mkdir -p /out; cd /out; \
    curl -fsSL -O "https://repo1.maven.org/maven2/io/netty/netty-handler/${NETTY_HANDLER_VERSION}/netty-handler-${NETTY_HANDLER_VERSION}.jar"; \
    curl -fsSL -O "https://repo1.maven.org/maven2/org/bouncycastle/bcprov-jdk18on/${BCPROV_VERSION}/bcprov-jdk18on-${BCPROV_VERSION}.jar"; \
    curl -fsSL -O "https://repo1.maven.org/maven2/org/apache/kafka/kafka-clients/${KAFKA_CLIENTS_VERSION}/kafka-clients-${KAFKA_CLIENTS_VERSION}.jar"; \
    echo "${KAFKA_JAR_SHA256}  kafka-clients-${KAFKA_CLIENTS_VERSION}.jar" | sha256sum -c -; \
    echo "${NETTY_HANDLER_SHA256}  netty-handler-${NETTY_HANDLER_VERSION}.jar" | sha256sum -c -; \
    echo "${BCPROV_SHA256}  bcprov-jdk18on-${BCPROV_VERSION}.jar" | sha256sum -c -
COPY jdbc-auth.lock.tsv /jdbc-auth.lock.tsv
RUN set -eu; \
    mkdir -p /jdbc-auth; \
    sed 's/[[:cntrl:]]*$//' /jdbc-auth.lock.tsv > /jdbc-auth.lock.lf; \
    N=0; \
    while IFS="$(printf '\t')" read -r _G _A _V FILE SUM URL; do \
      [ -n "$FILE" ] || continue; \
      case "$URL" in https://repo1.maven.org/maven2/*) ;; *) echo "FAIL: jdbc-auth url not Maven Central: $URL"; exit 1 ;; esac; \
      curl -fsSL --retry 3 -o "/jdbc-auth/$FILE" "$URL"; \
      echo "$SUM  /jdbc-auth/$FILE" | sha256sum -c -; \
      N=$((N + 1)); \
    done < /jdbc-auth.lock.lf; \
    [ "$N" -gt 0 ] || { echo "FAIL: jdbc-auth.lock.tsv is empty"; exit 1; }; \
    ls /jdbc-auth | grep -q '^azure-identity-extensions-' || { echo "FAIL: the plugin jar is not in the lock"; exit 1; }

# ---- runtime stage ---------------------------------------------------------------------------
FROM dcm4che/dcm4chee-arc-psql@sha256:eb348a2a1d0eece6dd85b7f047acbd70b6c5b47f59896464d371e9b42313b536
ARG NETTY_HANDLER_VERSION=4.1.137.Final
ARG BCPROV_VERSION=1.85
ARG KAFKA_CLIENTS_VERSION=4.2.2
ARG MODS=/opt/wildfly/modules/system/layers/base
ARG PGMOD_DIR=/opt/wildfly/modules/org/postgresql/main

COPY --from=jarpatch /out/netty-handler-${NETTY_HANDLER_VERSION}.jar ${MODS}/io/netty/netty-handler/main/
COPY --from=jarpatch /out/bcprov-jdk18on-${BCPROV_VERSION}.jar ${MODS}/org/bouncycastle/bcprov/main/
COPY --from=jarpatch /out/kafka-clients-${KAFKA_CLIENTS_VERSION}.jar ${MODS}/org/apache/kafka/client/main/
RUN set -eu; \
    cd "${MODS}"; \
    rm io/netty/netty-handler/main/netty-handler-4.1.136.Final.jar org/bouncycastle/bcprov/main/bcprov-jdk18on-1.84.jar; \
    sed -i "s#netty-handler-4.1.136.Final.jar#netty-handler-${NETTY_HANDLER_VERSION}.jar#" io/netty/netty-handler/main/module.xml; \
    sed -i "s#bcprov-jdk18on-1.84.jar#bcprov-jdk18on-${BCPROV_VERSION}.jar#" org/bouncycastle/bcprov/main/module.xml; \
    grep -q "netty-handler-${NETTY_HANDLER_VERSION}.jar" io/netty/netty-handler/main/module.xml; \
    grep -q "bcprov-jdk18on-${BCPROV_VERSION}.jar" org/bouncycastle/bcprov/main/module.xml; \
    rm org/apache/kafka/client/main/kafka-clients-4.2.1.jar; \
    sed -i "s#kafka-clients-4.2.1.jar#kafka-clients-${KAFKA_CLIENTS_VERSION}.jar#" org/apache/kafka/client/main/module.xml; \
    grep -q "kafka-clients-${KAFKA_CLIENTS_VERSION}.jar" org/apache/kafka/client/main/module.xml; \
    chown wildfly:wildfly io/netty/netty-handler/main/* org/bouncycastle/bcprov/main/* org/apache/kafka/client/main/*; \
    rm -f /opt/wildfly/bin/client/jboss-client.jar

# Entra JDBC auth jars go INTO the org.postgresql module (resource-roots). A separate module would be a dependency
# cycle: the plugin implements pgjdbc's AuthenticationPlugin so it must see pgjdbc, and pgjdbc must see the plugin
# (measured 2026-12-01: a separate module fails with ClassNotFoundException org.postgresql.plugin.AuthenticationPlugin).
COPY --from=jarpatch /jdbc-auth/ ${PGMOD_DIR}/
RUN set -eu; \
    cd "${PGMOD_DIR}"; \
    grep -q '</resources>' module.xml; grep -q '</dependencies>' module.xml; \
    for j in $(ls | grep -E '^(azure|jackson|jna|jspecify|msal4j|reactive-streams|reactor-core)-.*\.jar$'); do \
      sed -i "/<\/resources>/i\\        <resource-root path=\"$j\"/>" module.xml; \
    done; \
    sed -i '/<\/dependencies>/i\        <module name="org.slf4j"/>' module.xml; \
    grep -q 'azure-identity-extensions-' module.xml; grep -q 'module name="org.slf4j"' module.xml; \
    [ "$(grep -c 'resource-root' module.xml)" -eq "$(ls ./*.jar | wc -l)" ]; \
    chown wildfly:wildfly ./*.jar module.xml

# BUILD-TIME PROOF, every build: load the plugin and create azure-core's real HTTP client through pgjdbc's own module
# class loader (the probe is a throwaway module, removed afterwards). A module that cannot link java.net.http, or a plugin
# pgjdbc cannot see, fails the build. scripts/verify-jdbc-auth.sh runs the same probe against a built image.
COPY jdbc-auth-probe/JdbcAuthProbe.java /tmp/probe-src/JdbcAuthProbe.java
RUN set -eu; \
    M=/opt/wildfly/modules; P=$M/ai/loom/probe/main; \
    mkdir -p "$P"; \
    javac -d "$P" -cp "$M/org/postgresql/main/postgresql-42.7.3.jar" /tmp/probe-src/JdbcAuthProbe.java; \
    printf '%s\n' '<module xmlns="urn:jboss:module:1.1" name="ai.loom.probe">' '  <main-class name="JdbcAuthProbe"/>' \
      '  <resources><resource-root path="."/></resources>' \
      '  <dependencies><module name="org.postgresql"/><module name="java.se"/></dependencies>' '</module>' > "$P/module.xml"; \
    java -jar /opt/wildfly/jboss-modules.jar -mp "$M" ai.loom.probe com.azure.identity.extensions.jdbc.postgresql.AzurePostgresqlAuthenticationPlugin | tee /tmp/probe.json; \
    grep -q '"implementsAuthenticationPlugin":true' /tmp/probe.json; grep -q 'JdkHttpClient' /tmp/probe.json; \
    rm -rf "$M/ai" /tmp/probe-src /tmp/probe.json

LABEL org.opencontainers.image.title="Loom Health DICOM Engine (dcm4chee-arc-light)"
LABEL org.opencontainers.image.source="https://github.com/fgarofalo56/csa-inabox"
LABEL org.opencontainers.image.licenses="MPL-1.1 OR LGPL-2.1-or-later"
LABEL ai.loom.health.dcm4chee-version="5.35.2"
LABEL ai.loom.health.patched-jars="netty-handler-4.1.137.Final,bcprov-jdk18on-1.85,kafka-clients-4.2.2"
LABEL ai.loom.health.jdbc-auth="azure-identity-extensions-1.3.1"
