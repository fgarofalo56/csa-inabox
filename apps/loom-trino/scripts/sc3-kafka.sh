#!/bin/sh
# CSA Loom -- loom-trino SC3 hardening (Trivy CRITICAL gate), kafka-clients layer.
#
# CVE-2026-111108 and CVE-2026-111115, both CRITICAL, org.apache.kafka:kafka-clients.
# Fixed in 4.3.2 on this line. trinodb/trino:483 carries three byte-identical
# 4.3.1 copies, in the kafka, kafka-event-listener and ranger plugins. Trivy
# prints one of them, so the swap is driven off the image's own file list.
#
# trinodb/trino:484 was checked first: it ships the same 4.3.1 jar in the same
# three plugins, so a base bump does not fix these (checked 2026-12-25).
#
# Same method as sc2-httpclient5.sh. Runs from a FILE: ACR Tasks' classic builder
# cannot parse Dockerfile heredocs.

set -eu

PLUGINS=/usr/lib/trino/plugin
OLD_JAR=org.apache.kafka_kafka-clients-4.3.1.jar
NEW_JAR=org.apache.kafka_kafka-clients-4.3.2.jar
EXPECTED_COPIES=3
# sha256 of the Maven Central artifact; its sha1 matched the published sidecar
# (2026-12-25).
NEW_SHA256=edaf0818414a61a98d1d2e58d6966be8c9f780cef6ded2ffbab10dd841b2bfb8
# The base image's own 4.3.1 copy, so a re-pushed :483 is caught.
OLD_SHA256=52501b7b47510c66f898871adaf6d2968ab7246561d44ced43643a8a587f0b36

WORK=/tmp/loom-sc3-kafka

echo "== SC3 loom-trino kafka-clients 4.3.1 -> 4.3.2 =="
[ -d "$PLUGINS" ] || { echo "FATAL: ${PLUGINS} missing -- base image layout changed." >&2; exit 1; }

rm -rf "$WORK"
mkdir -p "$WORK"

find "$PLUGINS" -type f -name '*_kafka-clients-*.jar' | sort > "${WORK}/targets.txt"
FOUND="$(wc -l < "${WORK}/targets.txt" | tr -d ' ')"
if [ "$FOUND" -ne "$EXPECTED_COPIES" ]; then
  echo "FATAL: expected ${EXPECTED_COPIES} kafka-clients jars, found ${FOUND}. The pinned base moved." >&2
  cat "${WORK}/targets.txt" >&2
  exit 1
fi
while IFS= read -r jar; do
  [ "${jar##*/}" = "$OLD_JAR" ] || { echo "FATAL: unexpected kafka-clients jar ${jar}." >&2; exit 1; }
  echo "${OLD_SHA256}  ${jar}" | sha256sum -c - > /dev/null \
    || { echo "FATAL: base-image drift: ${jar}" >&2; exit 1; }
done < "${WORK}/targets.txt"

curl -fsSL -o "${WORK}/${NEW_JAR}" \
  "https://repo1.maven.org/maven2/org/apache/kafka/kafka-clients/4.3.2/kafka-clients-4.3.2.jar"
echo "${NEW_SHA256}  ${WORK}/${NEW_JAR}" | sha256sum -c -

# Swap, preserving the upstream ownership.
while IFS= read -r jar; do
  dir="$(dirname "$jar")"
  install -m 0644 "${WORK}/${NEW_JAR}" "${dir}/${NEW_JAR}"
  chown --reference="$jar" "${dir}/${NEW_JAR}"
  rm -f "$jar"
  echo "  ${dir##*/}: ${OLD_JAR} -> ${NEW_JAR}"
done < "${WORK}/targets.txt"

LEFT="$(find "$PLUGINS" -type f -name "$OLD_JAR" | wc -l | tr -d ' ')"
[ "$LEFT" -eq 0 ] || { echo "FATAL: ${LEFT} copies of ${OLD_JAR} survived." >&2; exit 1; }
NEWC="$(find "$PLUGINS" -type f -name "$NEW_JAR" | wc -l | tr -d ' ')"
[ "$NEWC" -eq "$EXPECTED_COPIES" ] || { echo "FATAL: expected ${EXPECTED_COPIES} copies of ${NEW_JAR}, found ${NEWC}." >&2; exit 1; }
echo "assertions passed (${NEWC} kafka-clients copies patched)"

rm -rf "$WORK"
echo "== SC3 loom-trino kafka-clients hardening complete =="
