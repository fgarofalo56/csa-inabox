#!/bin/sh
# Live check of the Entra JDBC auth layer in the built archive image (LHDS W3-4 slice 2). Needs docker only.
#   verify-jdbc-auth.sh <arc-image>
# Compiles jdbc-auth-probe/JdbcAuthProbe.java INSIDE the image, runs it as a JBoss module that depends on org.postgresql, and
# loads the plugin through pgjdbc's own class loader. It does not reach Azure or PostgreSQL: it proves wiring
# (class visible from the org.postgresql module loader, implements pgjdbc's AuthenticationPlugin, an HTTP client provider is found),
# not a token exchange. The token exchange is the on-stamp receipt.
# Mutation arm: LHDS_VERIFY_SKIP_MODULE_EDGE=1 deletes the azure-identity-extensions resource-root from org.postgresql first; the probe must FAIL.
set -eu
ARC="$1"
export MSYS_NO_PATHCONV=1
HERE=$(cd "$(dirname "$0")/../jdbc-auth-probe" && pwd)
case "$(uname -s)" in MINGW*|MSYS*) HP=$(cd "$HERE" && pwd -W) ;; *) HP="$HERE" ;; esac
PLUGIN="com.azure.identity.extensions.jdbc.postgresql.AzurePostgresqlAuthenticationPlugin"
MUT="${LHDS_VERIFY_SKIP_MODULE_EDGE:-0}"
docker run --rm --user root --entrypoint sh -v "$HP:/probe-src:ro" -e PLUGIN="$PLUGIN" -e MUT="$MUT" "$ARC" -c '
set -eu
M=/opt/wildfly/modules
[ "$MUT" = 1 ] && sed -i "/azure-identity-extensions-/d" $M/org/postgresql/main/module.xml
mkdir -p /tmp/probe/classes $M/ai/loom/probe/main
PGJAR=$M/org/postgresql/main/postgresql-42.7.3.jar
javac -d /tmp/probe/classes -cp "$PGJAR" /probe-src/JdbcAuthProbe.java
cp -r /tmp/probe/classes/. $M/ai/loom/probe/main/
cat > $M/ai/loom/probe/main/module.xml <<XML
<module xmlns="urn:jboss:module:1.1" name="ai.loom.probe">
  <main-class name="JdbcAuthProbe"/>
  <resources><resource-root path="."/></resources>
  <dependencies><module name="org.postgresql"/><module name="java.se"/></dependencies>
</module>
XML
java -jar /opt/wildfly/jboss-modules.jar -mp $M ai.loom.probe "$PLUGIN"
'
