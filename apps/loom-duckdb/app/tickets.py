"""Short-lived Flight ticket verification (N3, server half).

The Loom BFF mints a Flight ticket from a VERIFIED Entra session
(`lib/azure/flight-sql-client.ts`), audits the issuance, and hands the caller a
compact token that:

  * carries the Entra principal (oid / upn / tid) and the granted scope,
  * expires in minutes (default 5) — never a long-lived credential,
  * is HMAC-SHA256 signed with a key the deployment gives the Console and this
    app, which never leaves the boundary, and
  * is single-audience (`loom-flightsql`), so it cannot be replayed anywhere
    else in the estate.

This module is the SERVER half: verify signature, audience and expiry, and
return the principal so `do_get` can authorize + log the access. It shares the
exact token grammar with the TypeScript minter, and both sides have unit tests
over the same vectors.

The HTTP tier uses the same key and grammar for the Console's own calls
(`verify_console_call`), with its own audience and the hash of the request body.
Without a key neither wire answers.

Grammar (URL-safe base64, no padding):

    v1.<base64url(payload_json)>.<base64url(hmac_sha256(key, "v1." + payload))>
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from dataclasses import dataclass
from typing import Any

TOKEN_VERSION = "v1"
AUDIENCE = "loom-flightsql"
#: Audience and header of the Console's calls to `/query` and `/explain`.
CONSOLE_AUDIENCE = "loom-duckdb-http"
CONSOLE_HEADER = "x-loom-caller"
SECRET_ENV = "LOOM_FLIGHT_TICKET_SECRET"


class TicketInvalidError(ValueError):
    """The presented ticket is missing, malformed, expired or not signed with the key."""


class TicketKeyMissingError(TicketInvalidError):
    """This app has no key, so it cannot check who is calling."""


@dataclass(frozen=True)
class FlightPrincipal:
    """The verified caller behind a Flight ticket."""

    oid: str
    upn: str
    tenant_id: str
    #: Granted scope — the abfss:// prefixes / item ids this ticket may read.
    scope: tuple[str, ...]
    #: Ticket id (jti) — the correlation key shared with the BFF audit row.
    ticket_id: str
    expires_at: int


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def signing_key() -> bytes:
    return (os.environ.get(SECRET_ENV) or "").strip().encode("utf-8")


def _signed_payload(raw: str, audience: str, now: int | None) -> dict[str, Any]:
    """The payload of a token that this deployment signed for `audience` and that has not expired."""
    key = signing_key()
    if not key:
        raise TicketKeyMissingError(
            f"This engine has no signing key ({SECRET_ENV}), so it cannot check the caller and runs nothing. "
            "The deployment sets the key: run full-app-deploy-commercial (Commercial) or "
            "gov-provision-dataplane-images (Government)."
        )
    parts = raw.split(".")
    if len(parts) != 3 or parts[0] != TOKEN_VERSION:
        raise TicketInvalidError("Flight ticket is malformed (expected v1.<payload>.<signature>).")

    _, payload_b64, signature_b64 = parts
    expected = hmac.new(key, f"{TOKEN_VERSION}.{payload_b64}".encode(), hashlib.sha256).digest()
    try:
        presented = _b64url_decode(signature_b64)
    except ValueError as exc:
        raise TicketInvalidError("Flight ticket signature is not readable.") from exc
    if not hmac.compare_digest(expected, presented):
        raise TicketInvalidError("Flight ticket signature does not verify.")

    try:
        payload = json.loads(_b64url_decode(payload_b64))
    except Exception as exc:
        raise TicketInvalidError("Flight ticket payload is not readable JSON.") from exc

    if not isinstance(payload, dict) or payload.get("aud") != audience:
        raise TicketInvalidError("Flight ticket was minted for a different audience.")

    if int(payload.get("exp") or 0) <= int(now if now is not None else time.time()):
        raise TicketInvalidError("Flight ticket expired. Tickets are deliberately short-lived — mint a fresh one.")
    return payload


def verify_console_call(token: str, body: bytes, *, now: int | None = None) -> None:
    """Raise unless the Console signed this exact request body, recently."""
    payload = _signed_payload((token or "").strip(), CONSOLE_AUDIENCE, now)
    digest = hashlib.sha256(body).hexdigest()
    if not hmac.compare_digest(str(payload.get("bsh") or "").encode(), digest.encode()):
        raise TicketInvalidError("The signature is for another request.")


def verify_ticket(token: str, *, now: int | None = None) -> FlightPrincipal:
    """Verify a minted ticket and return its principal."""
    raw = (token or "").strip()
    if raw.lower().startswith("bearer "):
        raw = raw[7:].strip()
    if not raw:
        raise TicketInvalidError(
            "No Flight ticket presented. Mint one from the Loom console "
            "(Connect tab → Generate ticket) — it is valid for minutes, not forever."
        )

    payload = _signed_payload(raw, AUDIENCE, now)
    scope = payload.get("scope") or []
    if isinstance(scope, str):
        scope = [scope]

    return FlightPrincipal(
        oid=str(payload.get("oid") or ""),
        upn=str(payload.get("upn") or ""),
        tenant_id=str(payload.get("tid") or ""),
        scope=tuple(str(s) for s in scope),
        ticket_id=str(payload.get("jti") or ""),
        expires_at=int(payload["exp"]),
    )
