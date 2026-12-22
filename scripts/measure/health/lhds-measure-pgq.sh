#!/bin/sh
# One PostgreSQL step of the LHDS measurement session (ADR-007 A2). Mounted from a ConfigMap into a one-shot Job by lhds-measure.sh and run as
# `sh /tpl/pgq.sh`; the SQL is /tpl/q.sql. The Job's ServiceAccount is the stamp PG administrator (lhds-pg-admin) or the tenant's own identity (dcm-<tenant>).
# The Entra token comes from the workload-identity federated token (the pattern of fhir-engine-host.ts pgJobScript) and is never printed.
# The SQL prints `MEASURE <q> <key>=<value>` lines; lhds-measure.sh forwards only those, plus the first SQLSTATE of any error.
set -u
AUTH="${AZURE_AUTHORITY_HOST%/}"
RESP=$(wget -q -O - --post-data "client_id=${AZURE_CLIENT_ID}&grant_type=client_credentials&scope=${LOOM_PG_SCOPE_ENC}&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion=$(cat "$AZURE_FEDERATED_TOKEN_FILE")" "$AUTH/$AZURE_TENANT_ID/oauth2/v2.0/token") || { echo "PGQ token=failed"; exit 0; }
TOKEN=$(printf '%s' "$RESP" | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
[ -n "$TOKEN" ] || { echo "PGQ token=empty"; exit 0; }
export PGPASSWORD="$TOKEN"
# ON_ERROR_STOP=0: a refused statement (the privilege checks of Q6 expect some) must not hide the statements after it. VERBOSITY=sqlstate: an error prints
# only `ERROR:  <5-char SQLSTATE>`, so no object name or value reaches the log.
psql -X -q -At -v ON_ERROR_STOP=0 -v VERBOSITY=sqlstate -v "role=${LOOM_ROLE:-none}" -d "$PGDATABASE" -f /tpl/q.sql 2>&1
echo "PGQ done=1"
exit 0
