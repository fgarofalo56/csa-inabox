#!/bin/sh
# CSA Loom -- loom-mirroring SC2 hardening (Trivy CRITICAL gate), Apache Kafka layer.
#
# CVE-2026-110985, CVE-2026-111108 and CVE-2026-111115 (all CRITICAL), in
# org.apache.kafka. Fixed in 4.2.2. quay.io/debezium/connect:3.5.2.Final carries:
#
#   * /kafka/libs: the Kafka 4.2.0 distribution (kafka-clients and kafka_2.13 are
#     what Trivy names; the sibling Kafka jars are replaced with them so the
#     runtime stays one version);
#   * one kafka-clients 4.1.2 copy inside each of 13 connector plugin
#     directories. No 4.1.x release fixes these, so they take 4.2.2 as well.
#     Kafka Connect loads org.apache.kafka classes from /kafka/libs and not from
#     the plugin directory, so the runtime client is the /kafka/libs one.
#
# Newer Debezium bases were checked first: 3.8.0.Final still ships a
# kafka-clients 3.9.2 copy, so a base bump does not clear the findings.
#
# scripts/kafka.lock.tsv is the whole swap, one row per jar in the base image:
#   <path in base> TAB <sha256 in base> TAB <replacement> TAB <sha256>
# Each replacement was downloaded from Maven Central and its sha1 matched the
# published sidecar (2026-12-25). Runs from a FILE: ACR Tasks' classic builder
# cannot parse Dockerfile heredocs.

set -eu

LOCK="$(dirname "$0")/kafka.lock.tsv"
NEW_VERSION=4.2.2
WORK=/tmp/loom-sc2-kafka

echo "== SC2 loom-mirroring Apache Kafka -> ${NEW_VERSION} =="
rm -rf "$WORK"
mkdir -p "$WORK"
sed 's/[[:cntrl:]]*$//' "$LOCK" > "${WORK}/lock.tsv"

# 1) The image must hold exactly the jars the lock names: a new copy, a moved one
#    or a re-pushed base stops the build.
cut -f1 "${WORK}/lock.tsv" | sort > "${WORK}/want.txt"
[ -s "${WORK}/want.txt" ] || { echo "FATAL: ${LOCK} is empty." >&2; exit 1; }
{
  ls /kafka/libs/connect-*.jar /kafka/libs/kafka[-_]*.jar /kafka/libs/trogdor-*.jar
  find /kafka /usr -xdev -type f -name 'kafka-clients-*.jar'
} | sort -u > "${WORK}/have.txt"
if ! cmp -s "${WORK}/want.txt" "${WORK}/have.txt"; then
  echo "FATAL: the Kafka jars in this image are not the ones in ${LOCK}:" >&2
  comm -3 "${WORK}/want.txt" "${WORK}/have.txt" >&2
  exit 1
fi

# 2) Verify, fetch, swap.
while IFS="$(printf '\t')" read -r OLD OLD_SHA NEW NEW_SHA; do
  echo "${OLD_SHA}  ${OLD}" | sha256sum -c - > /dev/null \
    || { echo "FATAL: base-image drift: ${OLD}" >&2; exit 1; }
  ART="${NEW%-"${NEW_VERSION}".jar}"
  if [ ! -f "${WORK}/${NEW}" ]; then
    curl -fsSL --retry 3 -o "${WORK}/${NEW}" \
      "https://repo1.maven.org/maven2/org/apache/kafka/${ART}/${NEW_VERSION}/${NEW}"
  fi
  echo "${NEW_SHA}  ${WORK}/${NEW}" | sha256sum -c -
  DIR="$(dirname "$OLD")"
  install -m 0644 "${WORK}/${NEW}" "${DIR}/${NEW}"
  chown --reference="$OLD" "${DIR}/${NEW}"
  rm -f "$OLD"
done < "${WORK}/lock.tsv"

# 3) Assertions.
LEFT="$(find /kafka /usr -xdev -type f \( -name 'kafka*-4.1.*.jar' -o -name 'kafka*-4.2.0.jar' -o -name 'connect-*-4.2.0.jar' \) | wc -l | tr -d ' ')"
[ "$LEFT" -eq 0 ] || { echo "FATAL: ${LEFT} old Kafka jars survived." >&2; exit 1; }
while IFS="$(printf '\t')" read -r OLD OLD_SHA NEW NEW_SHA; do
  [ -s "$(dirname "$OLD")/${NEW}" ] || { echo "FATAL: ${NEW} missing beside ${OLD}." >&2; exit 1; }
done < "${WORK}/lock.tsv"
echo "assertions passed ($(wc -l < "${WORK}/lock.tsv" | tr -d ' ') jars replaced)"

rm -rf "$WORK"
echo "== SC2 loom-mirroring Kafka hardening complete =="
