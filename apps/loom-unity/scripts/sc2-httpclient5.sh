#!/bin/sh
# CSA Loom -- loom-unity SC2 hardening (Trivy CRITICAL gate), httpclient5 layer.
#
# CVE-2026-71290, CRITICAL, org.apache.httpcomponents.client5:httpclient5
# (server impersonation via improper TLS hostname verification), fixed in 5.6.4.
# unitycatalog/unitycatalog:v0.5.0 resolves httpclient5 5.4.3 onto the SERVER
# classpath (exactly one copy; the other seven classpath files do not name it,
# and no other jar in the image carries the package -- measured 2026-12-22 by
# enumerating every httpclient5*/httpcore5* file and every classpath file).
#
# httpclient5 5.6.4 declares httpcore.version 5.4.3 (httpclient5-parent 5.6.4
# pom), the image carries httpcore5 + httpcore5-h2 5.3.4, so the pair is lifted
# with it: a 5.6 client on a 5.3 core is the unsupported direction.
#
# Same method as sc1-netty.sh: digest-pinned fetch to the CANONICAL coursier path
# of the new version (never new bytes under the old filename), every classpath
# file repointed, old artifacts deleted, assertions that fail the build. It runs
# BEFORE sc1-prune-cache.sh so the prune derives its keep-set from the new paths.
#
# Runs from a FILE: ACR Tasks' classic builder cannot parse Dockerfile heredocs.

set -eu

UC_HOME="${UC_HOME:-/home/unitycatalog}"
BASE="${UC_HOME}/.cache/coursier/https/maven-proxy.cloud.databricks.com/org/apache/httpcomponents"
SERVER_CP="${UC_HOME}/server/target/classpath"
MAVEN=https://repo1.maven.org/maven2/org/apache/httpcomponents

# name | group-dir | artifact | old | new | old sha256 | new sha256
# New digests verified 2026-12-22 against the published .jar.sha1 sidecars. The
# two httpcore5 5.4.3 digests are the ones the trinodb/trino:483 image ships.
TABLE="client5|httpclient5|5.4.3|5.6.4|739e035679c68e15efa93b44c808a453bc98eaac1722e5a80cab15c026223022|bdef5f8841145cd76c4c605ff301bc840eea0d5292332b7b892a93316c0d8ee1
core5|httpcore5|5.3.4|5.4.3|f2b2fd7a0164e8c3120cd8437bc9fea439239e165c17262b3e907daa7e979f80|18bfbbabb478dfb67f31aeaf428c387f3c3df654582e1309f708ee1f3086830a
core5|httpcore5-h2|5.3.4|5.4.3|1fb4f34e4b612e7c127ad693335583587850b17ce9b1c366f9de1ca49fe2c781|c7db7026b8e2dea39132b04a6069f6671e2858309b20a146ec5c7dd6ed73a0b6"

WORK=/tmp/loom-sc2-httpclient5
rm -rf "$WORK"
mkdir -p "$WORK"

echo "== SC2 loom-unity httpclient5 5.4.3 -> 5.6.4 (+ httpcore5 5.3.4 -> 5.4.3) =="
[ -f "$SERVER_CP" ] || { echo "FATAL: ${SERVER_CP} not found." >&2; exit 1; }

# 1) Preconditions + fetch, for all three artifacts, before anything is touched.
echo "$TABLE" | while IFS='|' read -r grp art old new osha nsha; do
  oj="${BASE}/${grp}/${art}/${old}/${art}-${old}.jar"
  [ -f "$oj" ] || { echo "FATAL: ${oj} not found -- upstream resolution changed." >&2; exit 1; }
  GOT="$(sha256sum "$oj" | cut -d' ' -f1)"
  [ "$GOT" = "$osha" ] || { echo "FATAL: base-image drift: ${oj} hashes ${GOT}, expected ${osha}." >&2; exit 1; }
  curl -fsSL -o "${WORK}/${art}-${new}.jar" "${MAVEN}/${grp}/${art}/${new}/${art}-${new}.jar"
  echo "${nsha}  ${WORK}/${art}-${new}.jar" | sha256sum -c -
done

# 2) Install at the canonical path, repoint EVERY classpath file, delete the old.
echo "$TABLE" | while IFS='|' read -r grp art old new osha nsha; do
  oj="${BASE}/${grp}/${art}/${old}/${art}-${old}.jar"
  nd="${BASE}/${grp}/${art}/${new}"
  nj="${nd}/${art}-${new}.jar"
  mkdir -p "$nd"
  cp "${WORK}/${art}-${new}.jar" "$nj"
  # BusyBox has no `chown --reference`; read with stat and apply explicitly.
  chown "$(stat -c '%u:%g' "$oj")" "$nj"
  chmod "$(stat -c '%a' "$oj")" "$nj"
  chown "$(stat -c '%u:%g' "$(dirname "$oj")")" "$nd"
  chmod "$(stat -c '%a' "$(dirname "$oj")")" "$nd"
  TOUCHED=0
  for CP_FILE in $(find "$UC_HOME" -type f -name classpath); do
    if grep -qF "$oj" "$CP_FILE"; then
      sed "s|${oj}|${nj}|g" "$CP_FILE" > "${WORK}/cp.new"
      # printf of a command substitution: no trailing newline (it would
      # word-split the java -cp argument), and `cat >` keeps owner and mode.
      printf '%s' "$(cat "${WORK}/cp.new")" > "${WORK}/cp.final"
      cat "${WORK}/cp.final" > "$CP_FILE"
      rm -f "${WORK}/cp.new" "${WORK}/cp.final"
      TOUCHED=$((TOUCHED + 1))
      echo "  repointed ${CP_FILE} (${art})"
    fi
  done
  [ "$TOUCHED" -ge 1 ] || { echo "FATAL: no classpath file named ${art}-${old}.jar -- refusing a swap nothing loads." >&2; exit 1; }
  rm -rf "$(dirname "$oj")"
done

# 3) Assertions. Absence of every old jar + presence/pin of every new one + the
#    server classpath names the new ones and every entry it names still exists.
echo "== SC2 assertions =="
echo "$TABLE" | while IFS='|' read -r grp art old new osha nsha; do
  LEFT="$(find "$UC_HOME" -type f -name "${art}-${old}.jar" | wc -l | tr -d ' ')"
  [ "$LEFT" -eq 0 ] || { echo "FATAL: ${LEFT} copies of ${art}-${old}.jar survived" >&2; exit 1; }
  nj="${BASE}/${grp}/${art}/${new}/${art}-${new}.jar"
  GOT="$(sha256sum "$nj" | cut -d' ' -f1)"
  [ "$GOT" = "$nsha" ] || { echo "FATAL: ${nj} hashes ${GOT}, expected ${nsha}" >&2; exit 1; }
  grep -qF "$nj" "$SERVER_CP" || { echo "FATAL: ${SERVER_CP} does not name ${nj}" >&2; exit 1; }
  if grep -qF "${art}-${old}.jar" "$SERVER_CP"; then
    echo "FATAL: ${SERVER_CP} still names ${art}-${old}.jar" >&2
    exit 1
  fi
done
MISSING=0
for e in $(tr ':' '\n' < "$SERVER_CP"); do
  [ -e "$e" ] || { echo "FATAL: server classpath entry missing: $e" >&2; MISSING=$((MISSING + 1)); }
done
[ "$MISSING" -eq 0 ] || exit 1

rm -rf "$WORK"
echo "== SC2 loom-unity httpclient5 hardening complete =="
