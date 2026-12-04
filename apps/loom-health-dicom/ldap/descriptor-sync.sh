#!/bin/sh
# Blob storage descriptor + bearer-token refresher for dcm4chee-arc-light (LHDS W3-4, ADR-002).
#
# jclouds 2.7.0 has no managed-identity flow, shared key is refused by tenant policy, and the one working mode is
# `azureAd` with a STATIC Entra bearer token (89 minutes, no refresh). So Loom owns the credential: this script
# writes the tenant's storage descriptor into the archive's LDAP configuration store and, on every later run,
# rewrites ONLY the descriptor's `credential` before the token it holds expires. It runs as a Kubernetes Job
# (once, at delivery) and as a CronJob (every REFRESH_MINUTES) from the SAME pod template; an initContainer has
# already fetched the token with the pod's workload identity and left it in TOKEN_FILE (never in an env var,
# never on a command line, never printed).
#
# It prints markers only, never the token or any part of it:
#   LOOM_DESCRIPTOR=created|refreshed      created = the entry did not exist: the archive must restart once to bind it
#   LOOM_CREDENTIAL_READBACK=1             an LDAP read-back shows exactly the credential just written
#   LOOM_AE_BOUND=1                        the archive AE points at the descriptor
#
#   LOOM_PATH_FORMAT=1                     the descriptor's dcmStoragePathFormat reads back as written (ADR-004 layout)
#   LOOM_RELOAD=done|skipped_created|skipped_delivery       after a refresh the archive's configuration was reloaded (POST /ctrl/reload)
#
# That a reload makes a RUNNING archive use the rewritten credential is established from the dcm4chee-arc-light 5.35.2 source (see the
# reload block below), not yet measured live: the ADR-002 kill criterion (two token expiries under STOW load, zero failed STOWs) or Fallback B.
#
# Env (all required unless a default is shown):
#   LDAP_URL (ldap://ldap:389)  LDAP_ROOTPASS  AE_TITLE (DCM4CHEE)  STORAGE_ID (azure1)
#   BLOB_ACCOUNT  BLOB_ENDPOINT  STORAGE_SUFFIX (this cloud storage suffix, from the control plane per-cloud table)  BLOB_CONTAINER
#   BLOB_ENDPOINT must EQUAL https://$BLOB_ACCOUNT.blob.$STORAGE_SUFFIX (one trailing slash allowed): the archive sends Entra storage
#   tokens to whatever host it names, so a lookalike host is refused (exit 2).
#   AZURE_TENANT_ID  TOKEN_FILE (/work/token)
#   STORAGE_PATH_FORMAT (dcm4chee AttributesFormat, from the control plane: dicomStoragePathFormat)
#   ARCHIVE_RELOAD_URL (http://<archive service>:8080/dcm4chee-arc/ctrl/reload)  RELOAD_TRIES (5)  RELOAD_SLEEP (6 s)
#   LOOM_DESCRIPTOR_RELOAD (always)  never = the DELIVERY one-shot (ensure-engine): the archive has not started yet, so there is nothing to
#     reload and the script never contacts it, on a first run AND on a retry of that Job (a retry sees "refreshed"). always = the
#     refresher CronJob against a RUNNING archive: strict, fails closed (exit 4). Set by the control plane renderer, not inferred.
#   LDAP_WAIT_TRIES (120)  LDAP_WAIT_SLEEP (2 s): bounded wait for LDAP to answer before EVERY ldap operation.
# shellcheck disable=SC2086  # $AUTH is a deliberate word-split option string (same as harden.sh)
set -eu
LDAP_URL="${LDAP_URL:-ldap://ldap:389}"
: "${LDAP_ROOTPASS:?LDAP_ROOTPASS is required}"
AE_TITLE="${AE_TITLE:-DCM4CHEE}"
STORAGE_ID="${STORAGE_ID:-azure1}"
: "${BLOB_ACCOUNT:?BLOB_ACCOUNT is required}"
: "${BLOB_ENDPOINT:?BLOB_ENDPOINT is required}"
: "${STORAGE_SUFFIX:?STORAGE_SUFFIX is required}"
: "${BLOB_CONTAINER:?BLOB_CONTAINER is required}"
: "${AZURE_TENANT_ID:?AZURE_TENANT_ID is required}"
: "${STORAGE_PATH_FORMAT:?STORAGE_PATH_FORMAT is required}"
: "${ARCHIVE_RELOAD_URL:?ARCHIVE_RELOAD_URL is required}"
LOOM_DESCRIPTOR_RELOAD="${LOOM_DESCRIPTOR_RELOAD:-always}"
case "$LOOM_DESCRIPTOR_RELOAD" in never|always) ;; *) echo "FAIL LOOM_DESCRIPTOR_RELOAD must be never or always" >&2; exit 2 ;; esac
LDAP_WAIT_TRIES="${LDAP_WAIT_TRIES:-120}"
LDAP_WAIT_SLEEP="${LDAP_WAIT_SLEEP:-2}"
RELOAD_TRIES="${RELOAD_TRIES:-5}"
RELOAD_SLEEP="${RELOAD_SLEEP:-6}"
TOKEN_FILE="${TOKEN_FILE:-/work/token}"
# The path format reaches LDAP verbatim: only the AttributesFormat alphabet the control plane renders is accepted.
case "$STORAGE_PATH_FORMAT" in *[!A-Za-z0-9{},./-]*|"") echo "FAIL STORAGE_PATH_FORMAT holds characters outside [A-Za-z0-9{},./-]; nothing was written" >&2; exit 2 ;; esac
case "$ARCHIVE_RELOAD_URL" in http://*/dcm4chee-arc/ctrl/reload) ;; *) echo "FAIL ARCHIVE_RELOAD_URL is not http://<host>/dcm4chee-arc/ctrl/reload" >&2; exit 2 ;; esac
WANT="https://${BLOB_ACCOUNT}.blob.${STORAGE_SUFFIX}"
case "$BLOB_ENDPOINT" in "$WANT"|"$WANT"/) ;; *) echo "FAIL BLOB_ENDPOINT is not exactly https://<BLOB_ACCOUNT>.blob.<STORAGE_SUFFIX>" >&2; exit 2 ;; esac
BLOB_ENDPOINT="${BLOB_ENDPOINT%/}"
[ -s "$TOKEN_FILE" ] || { echo "FAIL no token in TOKEN_FILE (the token initContainer produced nothing)" >&2; exit 3; }
TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
# A bearer token is three dot-separated base64url segments. Anything else (an error body, an HTML page) is refused
# BEFORE it is written into the configuration store.
case "$TOKEN" in
  eyJ*.*.*) ;;
  *) echo "FAIL the token file does not hold a JWT; nothing was written" >&2; exit 3 ;;
esac
case "$TOKEN" in *[!A-Za-z0-9._-]*) echo "FAIL the token holds characters outside base64url; nothing was written" >&2; exit 3 ;; esac

BASE="cn=Devices,cn=DICOM Configuration,dc=dcm4che,dc=org"
DEV="dicomDeviceName=dcm4chee-arc,$BASE"
AEDN="dicomAETitle=$AE_TITLE,$DEV"
SDN="dcmStorageID=$STORAGE_ID,$DEV"
AUTH="-x -H $LDAP_URL -D cn=admin,dc=dcm4che,dc=org -y /tmp/.rootpw"
umask 077
printf '%s' "$LDAP_ROOTPASS" > /tmp/.rootpw
trap 'rm -f /tmp/.rootpw /tmp/descriptor.ldif' EXIT

# LDAP can be briefly unreachable mid-run (measured: "Can't contact LDAP server" after the write, probe 47407995974). Every ldap
# operation is preceded by this bounded wait, so one blip is not a failed Job; a server that never answers still fails (exit 1).
ldap_up() {
  i=0
  until ldapsearch -LLL $AUTH -b "$AEDN" -s base dn 2>/dev/null | grep -q '^dn:'; do
    i=$((i + 1)); [ "$i" -le "$LDAP_WAIT_TRIES" ] || { echo "FAIL LDAP did not return $AEDN after $LDAP_WAIT_TRIES attempts" >&2; exit 1; }
    sleep "$LDAP_WAIT_SLEEP"
  done
}
ldap_up

props() {
  # CloudStorage (dcm4chee-arc-light 5.35.2) hands `credential` to jclouds ONLY when `identity` is set, so without this line the
  # bearer token below is never used. W0 ran with identity=<account name>.
  echo "dcmProperty: identity=$BLOB_ACCOUNT"
  echo "dcmProperty: container=$BLOB_CONTAINER"
  echo "dcmProperty: containerExists=true"
  echo "dcmProperty: jclouds.azureblob.auth=azureAd"
  echo "dcmProperty: jclouds.azureblob.account=$BLOB_ACCOUNT"
  echo "dcmProperty: jclouds.azureblob.tenantId=$AZURE_TENANT_ID"
  echo "dcmProperty: jclouds.oauth.credential-type=bearerTokenCredentials"
  echo "dcmProperty: jclouds.oauth.resource=https://storage.azure.com"
  echo "dcmProperty: credential=$TOKEN"
}

# Existence is decided by the search RESULT CODE: 32 (no such object) is "absent"; any other failure aborts, so a
# broken LDAP never reads as "absent" and never leads to an add over a live entry.
rc=0
ldap_up
ldapsearch -LLL $AUTH -b "$SDN" -s base dn > /dev/null 2>&1 || rc=$?
if [ "$rc" -eq 0 ]; then
  MODE=refreshed
  {
    echo "dn: $SDN"; echo "changetype: modify"
    echo "replace: dcmURI"; echo "dcmURI: jclouds:azureblob:$BLOB_ENDPOINT"
    echo "-"
    echo "replace: dcmStoragePathFormat"; echo "dcmStoragePathFormat: $STORAGE_PATH_FORMAT"
    echo "-"
    echo "replace: dcmProperty"; props
    echo
  } > /tmp/descriptor.ldif
elif [ "$rc" -eq 32 ]; then
  MODE=created
  {
    echo "dn: $SDN"; echo "changetype: add"
    echo "objectClass: dcmStorage"
    echo "dcmStorageID: $STORAGE_ID"
    echo "dcmURI: jclouds:azureblob:$BLOB_ENDPOINT"
    echo "dcmDigestAlgorithm: MD5"
    echo "dcmStoragePathFormat: $STORAGE_PATH_FORMAT"
    props
    echo
  } > /tmp/descriptor.ldif
else
  echo "FAIL ldapsearch for the descriptor exited $rc (not 0 and not 32); nothing was written" >&2; exit 1
fi
{
  echo "dn: $AEDN"; echo "changetype: modify"
  echo "replace: dcmObjectStorageID"; echo "dcmObjectStorageID: $STORAGE_ID"
  echo
} >> /tmp/descriptor.ldif
ldap_up
ldapmodify $AUTH -f /tmp/descriptor.ldif > /dev/null
echo "LOOM_DESCRIPTOR=$MODE"

# Read back, never report a state that was not observed. A failed search is a failed read-back.
ldap_up
if ! got="$(ldapsearch -LLL -o ldif-wrap=no $AUTH -b "$SDN" -s base dcmProperty)"; then
  echo "FAIL ldapsearch exited non-zero reading dcmProperty from $SDN" >&2; exit 1
fi
printf '%s\n' "$got" | grep -qxF "dcmProperty: credential=$TOKEN" || { echo "FAIL the credential read back from LDAP is not the one just written" >&2; exit 1; }
echo "LOOM_CREDENTIAL_READBACK=1"
ldap_up
if ! ae="$(ldapsearch -LLL -o ldif-wrap=no $AUTH -b "$AEDN" -s base dcmObjectStorageID)"; then
  echo "FAIL ldapsearch exited non-zero reading dcmObjectStorageID from $AEDN" >&2; exit 1
fi
printf '%s\n' "$ae" | grep -qxF "dcmObjectStorageID: $STORAGE_ID" || { echo "FAIL the archive AE $AE_TITLE does not point at $STORAGE_ID" >&2; exit 1; }
echo "LOOM_AE_BOUND=1"
ldap_up
if ! pf="$(ldapsearch -LLL -o ldif-wrap=no $AUTH -b "$SDN" -s base dcmStoragePathFormat)"; then
  echo "FAIL ldapsearch exited non-zero reading dcmStoragePathFormat from $SDN" >&2; exit 1
fi
printf '%s\n' "$pf" | grep -qxF "dcmStoragePathFormat: $STORAGE_PATH_FORMAT" || { echo "FAIL the storage path format read back from LDAP is not the one just written" >&2; exit 1; }
echo "LOOM_PATH_FORMAT=1"

# Bounded reload. The archive keeps the device configuration (descriptors included) in memory, loaded at start; a Storage is built from
# that descriptor once per store/retrieve session (StoreSessionImpl.getStorage / RetrieveServiceImpl.getStorage, dcm4chee-arc-light 5.35.2),
# so a reload (POST /ctrl/reload -> ArchiveServiceImpl.reload -> device.reconfigure from LDAP) makes the NEXT session use the new credential.
# A just-created entry is bound by the archive's restart instead (LOOM_DESCRIPTOR=created above). On a refresh the reload runs EVERY time,
# not only when the stored token differs: Entra returns the same cached token while it is still valid, so "unchanged in LDAP" does not mean
# "loaded by the archive" (a failed reload on the previous run would be skipped for ever). Reload is idempotent.
# Fail closed: RELOAD_TRIES attempts, RELOAD_SLEEP seconds apart, then exit 4 (the Job fails and is visible).
if [ "$LOOM_DESCRIPTOR_RELOAD" = never ]; then
  echo "LOOM_RELOAD=skipped_delivery"
elif [ "$MODE" = created ]; then
  echo "LOOM_RELOAD=skipped_created"
else
  n=0
  until werr="$(wget -q -T 20 -O /dev/null --post-data= "$ARCHIVE_RELOAD_URL" 2>&1)"; do
    n=$((n + 1))
    [ "$n" -lt "$RELOAD_TRIES" ] || { echo "FAIL the archive configuration reload did not succeed after $RELOAD_TRIES attempts (last wget output: ${werr:-none}); the archive may still hold the previous credential" >&2; exit 4; }
    sleep "$RELOAD_SLEEP"
  done
  echo "LOOM_RELOAD=done"
fi
