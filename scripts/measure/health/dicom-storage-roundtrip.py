#!/usr/bin/env python
"""LHDS W3-2 on-stamp probe: STOW one DICOM file, WADO it back, compare sha256.

Used by `dicom-engine-ops.sh storage`. Stdlib only. Prints key=value lines, exits 0 only when the
returned bytes are byte-equal to the file sent.

Env (all read from the environment; the token is never printed):
  LHDS_DICOM_BASE_URL  DICOMweb base (the gateway /v1 root, no trailing slash)
  LHDS_DICOM_TOKEN     bearer token for the gateway
  LHDS_DICOM_FILE      path of the .dcm to send
  LHDS_STUDY_UID LHDS_SERIES_UID LHDS_SOP_UID   the UIDs inside that file

Value that breaks it: any byte difference between the file and the WADO part (sha256 differs), a STOW that is
not 200/202, or a WADO that is not 200.
"""

import hashlib
import os
import sys
import urllib.parse
import urllib.request

BOUNDARY = "loomw32boundary7f3a9c"


def need(name: str) -> str:
    v = os.environ.get(name, "").strip()
    if not v:
        print(f"ERROR: {name} is required", file=sys.stderr)
        sys.exit(2)
    return v


def part_bytes(body: bytes, content_type: str) -> bytes:
    """The first part's payload of a multipart/related response (boundary from the header)."""
    marker = "boundary="
    if marker not in content_type:
        return body  # a single-part response: the body is the instance
    boundary = content_type.split(marker, 1)[1].split(";")[0].strip().strip('"').encode()
    delim = b"--" + boundary
    first = body.split(delim)[1]
    _head, _, payload = first.partition(b"\r\n\r\n")
    if payload.endswith(b"\r\n"):
        payload = payload[:-2]
    return payload


def main() -> int:
    base = need("LHDS_DICOM_BASE_URL").rstrip("/")
    # Only http(s) to a named host: urlopen would otherwise follow file:/ or custom schemes (bandit B310).
    # http is allowed because the in-cluster gateway Service is plain http behind its NetworkPolicy.
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        print("ERROR: LHDS_DICOM_BASE_URL must be an http(s) URL with a host", file=sys.stderr)
        return 2
    token = need("LHDS_DICOM_TOKEN")
    path = need("LHDS_DICOM_FILE")
    study, series, sop = need("LHDS_STUDY_UID"), need("LHDS_SERIES_UID"), need("LHDS_SOP_UID")
    # An operator-supplied path for a local probe: still refuse anything that is not a plain .dcm file.
    real = os.path.realpath(path)
    if not real.lower().endswith(".dcm") or not os.path.isfile(real):
        print("ERROR: LHDS_DICOM_FILE must name an existing .dcm file", file=sys.stderr)
        return 2
    with open(real, "rb") as fh:
        sent = fh.read()
    want = hashlib.sha256(sent).hexdigest()

    body = (
        (f"--{BOUNDARY}\r\nContent-Type: application/dicom\r\n\r\n").encode()
        + sent
        + f"\r\n--{BOUNDARY}--\r\n".encode()
    )
    req = urllib.request.Request(
        f"{base}/studies",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": f'multipart/related; type="application/dicom"; boundary={BOUNDARY}',
            "Accept": "application/dicom+json",
        },
    )
    with urllib.request.urlopen(req, timeout=300) as r:  # nosec B310
        stow = r.status
    print(f"stow_status={stow}")
    if stow not in (200, 202):
        return 1

    get = urllib.request.Request(
        f"{base}/studies/{study}/series/{series}/instances/{sop}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": 'multipart/related; type="application/dicom"; transfer-syntax=*',
        },
    )
    with urllib.request.urlopen(get, timeout=300) as r:  # nosec B310
        wado = r.status
        got = part_bytes(r.read(), r.headers.get("Content-Type", ""))
    have = hashlib.sha256(got).hexdigest()
    print(f"wado_status={wado}")
    print(f"sha256_sent={want}")
    print(f"sha256_wado={have}")
    print(f"bytes_sent={len(sent)}")
    print(f"bytes_wado={len(got)}")
    print(f"byte_equal={'true' if want == have else 'false'}")
    return 0 if wado == 200 and want == have else 1


if __name__ == "__main__":
    sys.exit(main())
