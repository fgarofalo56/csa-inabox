#!/bin/sh
# CSA Loom -- loom-trino SC2 hardening (Trivy CRITICAL gate), httpclient5 layer.
#
# CVE-2026-71290, CRITICAL, org.apache.httpcomponents.client5:httpclient5
# (server impersonation via improper TLS hostname verification). Fixed in 5.6.4.
# trinodb/trino:483 carries it in TWO shapes, and Trivy printed `Total: 2`:
#
#   1. SIXTEEN byte-identical plugin copies of
#      org.apache.httpcomponents.client5_httpclient5-5.6.2.jar (Trino gives every
#      plugin its own classloader and jar set). Trivy de-duplicates per
#      (package, version) and prints ONE path, so patching only the printed path
#      would leave fifteen vulnerable copies. The loop treats every directory and
#      ASSERTS the count.
#   2. httpclient5 5.4.4 SHADED (relocated to com.clickhouse.client.internal.*)
#      inside plugin/clickhouse/com.clickhouse_clickhouse-jdbc-0.9.8-all.jar. A
#      shaded copy cannot be swapped by jar name. clickhouse-jdbc 0.11.3-all is
#      the first release on Maven Central whose all-jar shades httpclient5 5.6.4
#      (0.9.9 and 0.10.0 still shade 5.4.4), so the whole driver jar is replaced.
#      Measured against 0.9.8 / 0.9.9 / 0.10.0 / 0.11.3 pom.properties inside the
#      all-jars on 2026-12-22.
#
# httpcore5 / httpcore5-h2 stay at 5.4.3: httpclient5 5.6.4 declares
# httpcore.version 5.4.3 in its parent pom (same as 5.6.2), and the existing
# core jars hash to the Maven Central 5.4.3 artifacts.
#
# Same method as sc1-netty.sh (digest-pinned fetch, every copy, asserted counts,
# base-drift check). Runs from a FILE: ACR Tasks' classic builder cannot parse
# Dockerfile heredocs.

set -eu

PLUGINS=/usr/lib/trino/plugin
OLD_JAR=org.apache.httpcomponents.client5_httpclient5-5.6.2.jar
NEW_JAR=org.apache.httpcomponents.client5_httpclient5-5.6.4.jar
EXPECTED_COPIES=16
# Verified 2026-12-22: sha256 of the Maven Central artifact; its sha1 matched the
# published .jar.sha1 sidecar (2a8ff1366303ac253e0ea64dab1e5abb5b7687bd).
NEW_SHA256=bdef5f8841145cd76c4c605ff301bc840eea0d5292332b7b892a93316c0d8ee1
# The base image's own 5.6.2 copy, so a re-pushed :483 is caught, not patched over.
OLD_SHA256=f3bf571b04dffe005ff29b965b9e3a88846aac6e63f24eae38a86d1979ea49a3

CH_DIR="${PLUGINS}/clickhouse"
CH_OLD=com.clickhouse_clickhouse-jdbc-0.9.8-all.jar
CH_NEW=com.clickhouse_clickhouse-jdbc-0.11.3-all.jar
CH_NEW_SHA256=23ec70e651d69b6e761a1a3fed2fcff749c99a97c39696087d7ca8177ef2a2a2
CH_OLD_SHA256=9dbe9fd70388b67429be7942f53b7984a4b71fd0f2f727f17339f20e27ecf564

WORK=/tmp/loom-sc2-httpclient5

echo "== SC2 loom-trino httpclient5 5.6.2 -> 5.6.4, clickhouse-jdbc 0.9.8 -> 0.11.3 =="
[ -d "$PLUGINS" ] || { echo "FATAL: ${PLUGINS} missing -- base image layout changed." >&2; exit 1; }

rm -rf "$WORK"
mkdir -p "$WORK"

find "$PLUGINS" -type f -name "$OLD_JAR" | sort > "${WORK}/targets.txt"
FOUND="$(wc -l < "${WORK}/targets.txt" | tr -d ' ')"
echo "plugin directories carrying ${OLD_JAR}: ${FOUND}"
if [ "$FOUND" -ne "$EXPECTED_COPIES" ]; then
  echo "FATAL: expected ${EXPECTED_COPIES} copies of ${OLD_JAR}, found ${FOUND}. The pinned base moved;" >&2
  echo "       re-derive the swap and update EXPECTED_COPIES." >&2
  cat "${WORK}/targets.txt" >&2
  exit 1
fi
while IFS= read -r jar; do
  GOT="$(sha256sum "$jar" | cut -d' ' -f1)"
  [ "$GOT" = "$OLD_SHA256" ] || { echo "FATAL: base-image drift: ${jar} hashes ${GOT}, expected ${OLD_SHA256}." >&2; exit 1; }
done < "${WORK}/targets.txt"
[ -f "${CH_DIR}/${CH_OLD}" ] || { echo "FATAL: ${CH_DIR}/${CH_OLD} not found -- base image changed." >&2; exit 1; }
GOT="$(sha256sum "${CH_DIR}/${CH_OLD}" | cut -d' ' -f1)"
[ "$GOT" = "$CH_OLD_SHA256" ] || { echo "FATAL: base-image drift: ${CH_OLD} hashes ${GOT}, expected ${CH_OLD_SHA256}." >&2; exit 1; }

curl -fsSL -o "${WORK}/${NEW_JAR}" \
  "https://repo1.maven.org/maven2/org/apache/httpcomponents/client5/httpclient5/5.6.4/httpclient5-5.6.4.jar"
echo "${NEW_SHA256}  ${WORK}/${NEW_JAR}" | sha256sum -c -
curl -fsSL -o "${WORK}/${CH_NEW}" \
  "https://repo1.maven.org/maven2/com/clickhouse/clickhouse-jdbc/0.11.3/clickhouse-jdbc-0.11.3-all.jar"
echo "${CH_NEW_SHA256}  ${WORK}/${CH_NEW}" | sha256sum -c -

# Swap, preserving the upstream ownership/mode.
while IFS= read -r jar; do
  dir="$(dirname "$jar")"
  install -m 0644 "${WORK}/${NEW_JAR}" "${dir}/${NEW_JAR}"
  chown --reference="$jar" "${dir}/${NEW_JAR}"
  rm -f "$jar"
  echo "  ${dir##*/}: ${OLD_JAR} -> ${NEW_JAR}"
done < "${WORK}/targets.txt"
install -m 0644 "${WORK}/${CH_NEW}" "${CH_DIR}/${CH_NEW}"
chown --reference="${CH_DIR}/${CH_OLD}" "${CH_DIR}/${CH_NEW}"
rm -f "${CH_DIR}/${CH_OLD}"

echo "== SC2 assertions =="
LEFT="$(find "$PLUGINS" -type f -name "$OLD_JAR" | wc -l | tr -d ' ')"
[ "$LEFT" -eq 0 ] || { echo "FATAL: ${LEFT} copies of ${OLD_JAR} survived." >&2; exit 1; }
NEWC="$(find "$PLUGINS" -type f -name "$NEW_JAR" | wc -l | tr -d ' ')"
[ "$NEWC" -eq "$EXPECTED_COPIES" ] || { echo "FATAL: expected ${EXPECTED_COPIES} copies of ${NEW_JAR}, found ${NEWC}." >&2; exit 1; }
[ ! -e "${CH_DIR}/${CH_OLD}" ] || { echo "FATAL: ${CH_OLD} survived." >&2; exit 1; }
[ -s "${CH_DIR}/${CH_NEW}" ] || { echo "FATAL: ${CH_NEW} missing or empty." >&2; exit 1; }
CHC="$(find "$PLUGINS" -type f -name 'com.clickhouse_clickhouse-jdbc-*' | wc -l | tr -d ' ')"
[ "$CHC" -eq 1 ] || { echo "FATAL: expected exactly 1 clickhouse-jdbc jar, found ${CHC}." >&2; exit 1; }
echo "assertions passed (${NEWC} httpclient5 copies + 1 clickhouse driver patched)"

rm -rf "$WORK"
echo "== SC2 loom-trino httpclient5 hardening complete =="
