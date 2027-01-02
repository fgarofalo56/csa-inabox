"""Snowflake SQL REST API client and the read-only operations Loom runs over it.

Loom browses a customer's Snowflake account with this module. Every call is a
statement against ``/api/v2/statements``. The contract (ops, params, response
shapes) is in ``../README.md``.

Three rules the code holds to:
  * The bearer goes only to an https host under ``.snowflakecomputing.com``.
  * A statement that is running, failed or only partly read is never reported as
    an empty or complete success. A bounded read says ``truncated`` and
    ``cappedBy``.
  * ``query`` is refused before any network call unless it is one read statement.

Transport is the credential-safe stdlib opener in ``connectors.py``.
"""

from __future__ import annotations

import gzip
import http.client
import io
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Protocol

from . import connectors
from .redact import redact

HOST_SUFFIX = ".snowflakecomputing.com"
TOKEN_TYPES = ("KEYPAIR_JWT", "OAUTH", "PROGRAMMATIC_ACCESS_TOKEN")

QUERY_ROWS_DEFAULT = 1_000
QUERY_ROWS_CEILING = 10_000
METADATA_MAX_ROWS = 10_000
ENUMERATE_MAX_ROWS = 100_000
#: Snowflake's own ceiling on the rows a SHOW command returns.
SHOW_LIMIT = 10_000
MAX_BYTES = 32 * 1024 * 1024
MAX_PARTITIONS = 64
#: Wall-clock budget for one operation, all of its statements included.
DEADLINE_SECONDS = 55.0
STATEMENT_TIMEOUT_SECONDS = 50
MAX_SQL_CHARS = 100_000
#: Bounds on the view definitions one inventory carries.
DEFINITION_MAX_VIEWS = 2_000
DEFINITION_MAX_CHARS = MAX_SQL_CHARS
DEFINITIONS_MAX_TOTAL_CHARS = 2_000_000
#: One inventory reads tables and then definitions; the Console waits 60 s.
ENUMERATE_DEADLINE_SECONDS = 50.0

_HANDLE = re.compile(r"[A-Za-z0-9-]{1,128}")
_TOKEN = re.compile(r"[\x21-\x7e]+")


class SnowflakeError(connectors.ConnectorError):
    """A request or statement that did not produce a result."""

    def __init__(self, message: str, status: int = 502, code: str = "snowflake_error") -> None:
        super().__init__(message, status=status)
        self.code = code
        #: The status Snowflake answered with, when it answered with an error.
        self.http_status: int | None = None


# ── where the bearer may go ───────────────────────────────────────────────────


def snowflake_base(host: str) -> str:
    """``https://<account>.snowflakecomputing.com``, or a refusal.

    The suffix is compared on the PARSED host, on a label boundary. userinfo,
    ports, paths, queries and non-https schemes are refused outright.
    """
    raw = (host or "").strip().rstrip("/")
    if "://" not in raw:
        raw = f"https://{raw}"
    refused = SnowflakeError(
        f"The Snowflake host must be https://<account>{HOST_SUFFIX} with no user, port or path.",
        status=400,
        code="invalid_host",
    )
    if not re.fullmatch(r"[\x21-\x7e]+", raw) or "\\" in raw:
        raise refused
    try:
        parts = urllib.parse.urlsplit(raw)
        netloc = parts.netloc.lower()
    except ValueError as exc:
        raise refused from exc
    # netloc, not hostname: a userinfo or port shows up here and fails the match.
    label = r"[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?"
    if parts.scheme.lower() != "https" or parts.path or parts.query or parts.fragment:
        raise refused
    if not re.fullmatch(rf"(?:{label}\.)+snowflakecomputing\.com", netloc):
        raise refused
    return f"https://{netloc}"


def quote_identifier(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


# ── the read-only guard ───────────────────────────────────────────────────────


def _refuse(reason: str) -> SnowflakeError:
    return SnowflakeError(f"Statement refused: {reason}", status=400, code="refused_statement")


def _refuse_bare_cr(sql: str, start: int, end: int) -> None:
    """Refuse a CR with no LF after it in ``sql[start:end]``: it may or may not end a line."""
    # One character past `end` is kept, so a CR in last place can still see its LF.
    found = re.search(r"\r(?!\n)", sql[start : end + 1])
    if found and found.start() < end - start:
        raise _refuse("it has a carriage return with no line feed outside a string.")


def _mask(sql: str) -> tuple[str, list[str], list[str]]:
    """``sql`` with comments removed and quoted text blanked.

    Returns (masked, string literals, quoted identifiers). An unterminated
    quote or comment is refused, because what follows it cannot be classified.
    So is input Snowflake might split differently from this scan, because a
    wrong mask can hide code.
    """
    out: list[str] = []
    strings: list[str] = []
    identifiers: list[str] = []
    i, n = 0, len(sql)
    # True from an `@` until the unquoted stage path it starts has ended.
    in_stage_path = False
    while i < n:
        ch = sql[i]
        two = sql[i : i + 2]
        if in_stage_path:
            if ch.isspace() or ch in ";,()":
                in_stage_path = False
            elif ch == "'" or two in ("--", "//", "/*", "$$"):
                raise _refuse("a stage path runs into a comment or quote marker; quote the path or add a space.")
        if two in ("--", "//"):
            while i < n and sql[i] not in "\r\n":
                i += 1
            out.append(" ")
        elif two == "/*":
            end = sql.find("*/", i + 2)
            if end < 0:
                raise _refuse("a block comment is not closed.")
            if "/*" in sql[i + 2 : end]:
                raise _refuse("a block comment contains another /*.")
            _refuse_bare_cr(sql, i, end)
            i = end + 2
            out.append(" ")
        elif two == "$$":
            # `$` is legal inside an unquoted identifier, so what `a$$` means is not clear here.
            if i and (sql[i - 1].isalnum() or sql[i - 1] in "_$"):
                raise _refuse("$$ directly follows a name or number; add a space.")
            end = sql.find("$$", i + 2)
            if end < 0:
                raise _refuse("a $$ string is not closed.")
            strings.append(sql[i + 2 : end])
            i = end + 2
            out.append(" '' ")
        elif ch in "'\"":
            j = i + 1
            while True:
                if j >= n:
                    raise _refuse("a quoted string or identifier is not closed.")
                if ch == "'" and sql[j] == "\\":
                    j += 2
                elif sql[j] == ch:
                    if sql[j + 1 : j + 2] != ch:
                        break
                    j += 2
                else:
                    j += 1
            if ch == '"':
                _refuse_bare_cr(sql, i, j)
            (strings if ch == "'" else identifiers).append(sql[i + 1 : j])
            out.append(" '' " if ch == "'" else ' "_" ')
            i = j + 1
        else:
            _refuse_bare_cr(sql, i, i + 1)
            in_stage_path = in_stage_path or ch == "@"
            out.append(ch)
            i += 1
    return "".join(out), strings, identifiers


def assert_read_only(sql: str) -> str:
    """Return ``sql`` if it is ONE read statement, else raise. No network."""
    if not sql or not sql.strip():
        raise _refuse("it is empty.")
    if len(sql) > MAX_SQL_CHARS:
        raise _refuse(f"it is longer than {MAX_SQL_CHARS} characters.")
    masked, _strings, identifiers = _mask(sql)
    body = masked.strip()
    if body.endswith(";"):
        body = body[:-1].rstrip()
    if ";" in body or "->>" in body:
        raise _refuse("only one statement is allowed.")
    first = re.match(r"(SELECT|WITH|SHOW|DESCRIBE|DESC)(?![A-Za-z0-9_$])", body, re.IGNORECASE)
    if not first:
        raise _refuse("it must start with SELECT, WITH, SHOW or DESCRIBE.")
    upper = body.upper()
    quoted = [name.upper() for name in identifiers]
    if "SYSTEM$" in upper or any(name.startswith("SYSTEM$") for name in quoted):
        raise _refuse("SYSTEM$ functions are not allowed.")
    # IDENTIFIER('...') names a function from a string, and Snowflake decodes
    # \x24, \u0024 and \044 in strings to `$`, so the text cannot be checked.
    # It always takes parentheses, so a column named `identifier` is allowed.
    # https://docs.snowflake.com/en/sql-reference/identifier-literal
    # https://docs.snowflake.com/en/sql-reference/data-types-text
    if re.search(r"(?<![A-Z0-9_$])IDENTIFIER\s*\(", upper):
        raise _refuse("IDENTIFIER() is not allowed; write the name itself.")
    if re.search(r"\b(GET)?NEXTVAL\b", upper) or {"NEXTVAL", "GETNEXTVAL"} & set(quoted):
        raise _refuse("advancing a sequence changes it.")
    if first.group(1).upper() == "WITH":
        # `WITH p AS PROCEDURE ... CALL p()` runs arbitrary code.
        if re.search(r"\b(CALL|PROCEDURE|INSERT|UPDATE|DELETE|MERGE)\b", upper):
            raise _refuse("a WITH statement may only feed a SELECT.")
        if not re.search(r"\bSELECT\b", upper):
            raise _refuse("a WITH statement may only feed a SELECT.")
    return sql


# ── the statements API ────────────────────────────────────────────────────────


@dataclass
class Result:
    columns: list[dict[str, Any]]
    rows: list[list[Any]]
    capped_by: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {"columns": self.columns, "rows": self.rows}


def _inflate(raw: bytes) -> bytes | None:
    """``raw``, gunzipped if it is gzip. None when it expands past MAX_BYTES."""
    if raw[:2] == b"\x1f\x8b":
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
            raw = stream.read(MAX_BYTES + 1)
    return None if len(raw) > MAX_BYTES else raw


class _TooLargeError(Exception):
    pass


class Readable(Protocol):
    def read(self, size: int = ..., /) -> bytes: ...


class _Prefixed:
    """A response with the bytes already taken from it put back in front."""

    def __init__(self, head: bytes, rest: Any) -> None:
        self.head = head
        self.rest = rest

    def read(self, size: int = -1) -> bytes:
        if size < 0:
            head, self.head = self.head, b""
            return head + bytes(self.rest.read())
        head, self.head = self.head[:size], self.head[size:]
        if len(head) == size:
            return head
        return head + bytes(self.rest.read(size - len(head)))


class Client:
    """One Snowflake account + bearer, for the life of one operation."""

    def __init__(self, conn: dict[str, Any], deadline_seconds: float = DEADLINE_SECONDS) -> None:
        host = str(conn.get("host") or "").strip()
        account = str(conn.get("account") or "").strip()
        if not host and account:
            host = account if account.lower().endswith(HOST_SUFFIX) else f"{account}{HOST_SUFFIX}"
        token = str(conn.get("token") or "").strip()
        if not host or not token:
            raise connectors.ConnectorGateError(
                ["host", "token"],
                "Provide the Snowflake account URL (host) and a bearer token (token).",
            )
        self.base = snowflake_base(host)
        # http.client quotes a bad header value in its ValueError, token and all.
        if not _TOKEN.fullmatch(token):
            raise SnowflakeError("The token contains whitespace or control characters.", 400, "invalid_token")
        self.token = token
        self.token_type = str(conn.get("tokenType") or "").strip().upper()
        if self.token_type and self.token_type not in TOKEN_TYPES:
            raise SnowflakeError(f"tokenType must be one of: {', '.join(TOKEN_TYPES)}.", 400, "invalid_token_type")
        self.context = {k: str(conn[k]) for k in ("warehouse", "role") if conn.get(k)}
        self.deadline = time.monotonic() + deadline_seconds

    def _remaining(self) -> float:
        return self.deadline - time.monotonic()

    def _error(self, message: str, status: int = 502, code: str = "snowflake_error") -> SnowflakeError:
        return SnowflakeError(redact(message, {"token": self.token}), status, code)

    def _build(self, method: str, path: str, payload: dict[str, Any] | None = None) -> urllib.request.Request:
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            "Accept-Encoding": "gzip",
            "User-Agent": "loom-migrate/1.0",
        }
        if self.token_type:
            headers["X-Snowflake-Authorization-Token-Type"] = self.token_type
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        return urllib.request.Request(f"{self.base}{path}", data=data, headers=headers, method=method)

    @contextmanager
    def stream(self, path: str) -> Iterator[tuple[int, Readable]]:
        """GET ``path`` and yield the status and the gunzipped body, unread.

        For a caller that parses a body too large to hold. It applies no size cap of its own.
        """
        timeout = max(1.0, min(45.0, self._remaining()))
        try:
            with connectors._OPENER.open(self._build("GET", path), timeout=timeout) as resp:
                head = resp.read(2)
                body: Readable = _Prefixed(head, resp)
                if head == b"\x1f\x8b":
                    body = gzip.GzipFile(fileobj=body)  # type: ignore[call-overload]
                yield int(resp.status), body
        except urllib.error.HTTPError as exc:
            raise self._http_error(exc) from exc
        except (OSError, EOFError, zlib.error, http.client.HTTPException) as exc:
            raise self._error(f"The request to Snowflake did not complete: {exc}", code="unreachable") from exc

    def _request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> tuple[int, Any]:
        req = self._build(method, path, payload)
        timeout = max(1.0, min(45.0, self._remaining()))
        try:
            with connectors._OPENER.open(req, timeout=timeout) as resp:
                status = int(resp.status)
                raw = _inflate(resp.read(MAX_BYTES + 1))
        except urllib.error.HTTPError as exc:
            raise self._http_error(exc) from exc
        except (OSError, EOFError, http.client.HTTPException) as exc:
            raise self._error(f"The request to Snowflake did not complete: {exc}", code="unreachable") from exc
        if raw is None:
            raise _TooLargeError
        try:
            return status, json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            raise self._error(f"Snowflake answered HTTP {status} with a body that is not JSON.") from exc

    def _http_error(self, exc: urllib.error.HTTPError) -> SnowflakeError:
        """Quote what came back. No cause is inferred from the status."""
        raw = b""
        try:
            raw = _inflate(exc.read(MAX_BYTES + 1)) or b"" if exc.fp else b""
        except (OSError, EOFError, http.client.HTTPException):
            raw = b""
        text = raw.decode("utf-8", "replace")
        try:
            doc = json.loads(text)
        except ValueError:
            doc = None
        facts = [f"HTTP {exc.code}"]
        message = ""
        if isinstance(doc, dict):
            message = str(doc.get("message") or "")
            if doc.get("code"):
                facts.append(f"code {doc['code']}")
            if doc.get("sqlState"):
                facts.append(f"SQLSTATE {doc['sqlState']}")
        message = message or text.strip() or str(exc.msg)
        # Redact BEFORE cutting, so a cut cannot leave part of an echoed token.
        message = redact(message, {"token": self.token})[:1000]
        error = self._error(f"Snowflake returned an error ({', '.join(facts)}): {message}")
        error.http_status = exc.code
        return error

    def _cancel(self, handle: str) -> str:
        try:
            self.deadline = time.monotonic() + 5
            self._request("POST", f"/api/v2/statements/{handle}/cancel", {})
        except (SnowflakeError, _TooLargeError):
            return "A cancel request was not confirmed."
        return "Snowflake accepted a cancel request."

    def execute(
        self,
        sql: str,
        *,
        max_rows: int = METADATA_MAX_ROWS,
        bindings: list[str | int] | None = None,
        database: str | None = None,
        schema: str | None = None,
    ) -> Result:
        """Run one statement and read its result, up to ``max_rows``."""
        if self._remaining() <= 0:
            raise self._error("The time budget ran out before this statement was sent.", 504, "deadline")
        payload: dict[str, Any] = {
            "statement": sql,
            "timeout": STATEMENT_TIMEOUT_SECONDS,
            "parameters": {"MULTI_STATEMENT_COUNT": "1"},
            **self.context,
        }
        if database:
            payload["database"] = database
        if schema:
            payload["schema"] = schema
        if bindings:
            payload["bindings"] = {
                str(i): {"type": "FIXED" if isinstance(v, int) else "TEXT", "value": str(v)}
                for i, v in enumerate(bindings, start=1)
            }
        try:
            # Without async=true Snowflake holds the request for up to 45 s before
            # it answers 202, so a slow statement times out here and is never polled.
            # https://docs.snowflake.com/en/developer-guide/sql-api/reference
            status, doc = self._request("POST", "/api/v2/statements?async=true", payload)
            handle = str(doc.get("statementHandle") or "") if isinstance(doc, dict) else ""
            delay = 0.5
            throttled = False
            while status == 202:
                if not _HANDLE.fullmatch(handle):
                    raise self._error("Snowflake said the statement is running but gave no usable handle.")
                if self._remaining() <= 0 and throttled:
                    raise self._error(
                        "Snowflake was still answering HTTP 429 (too many requests) to status checks when the "
                        f"time budget ran out (handle {handle}). No result was read. {self._cancel(handle)}",
                        429,
                        "rate_limited",
                    )
                if self._remaining() <= 0:
                    raise self._error(
                        f"The statement was still running when the time budget ran out (handle {handle}). "
                        f"No result was read. {self._cancel(handle)}",
                        504,
                        "still_running",
                    )
                time.sleep(min(delay, max(0.0, self._remaining())))
                delay = min(delay * 2, 3.0)
                # A 429 on a status check means wait and ask again.
                # https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses
                try:
                    status, doc = self._request("GET", f"/api/v2/statements/{handle}")
                    throttled = False
                except SnowflakeError as exc:
                    if exc.http_status != 429:
                        raise
                    throttled = True
            meta = doc.get("resultSetMetaData") if isinstance(doc, dict) else None
            data = doc.get("data") if isinstance(doc, dict) else None
            if status != 200 or not isinstance(meta, dict) or not isinstance(data, list):
                said = str(doc.get("message") or "") if isinstance(doc, dict) else ""
                raise self._error(f"Snowflake answered HTTP {status} without a result set. {said[:500]}".strip())
        except _TooLargeError:
            raise self._error(f"The first part of the result is larger than {MAX_BYTES} bytes.") from None
        # Read the first word past any comment, or `-- x` then SHOW skips the SHOW row limit.
        is_show = _mask(sql)[0].lstrip()[:4].upper() == "SHOW"
        return self._collect(meta, data, handle, max_rows, is_show=is_show)

    def _collect(self, meta: dict[str, Any], data: list[Any], handle: str, max_rows: int, *, is_show: bool) -> Result:
        columns = [{"name": c.get("name"), "type": c.get("type")} for c in meta.get("rowType") or []]
        partitions = meta.get("partitionInfo") or [{}]
        total = meta.get("numRows")
        if not isinstance(total, int):
            counts = [p.get("rowCount") for p in partitions]
            if not all(isinstance(c, int) for c in counts):
                raise self._error("Snowflake did not say how many rows the result has.")
            total = sum(counts)
        rows = list(data)
        size = sum(int(p.get("uncompressedSize") or 0) for p in partitions[:1])
        capped: str | None = None
        for index in range(1, len(partitions)):
            if len(rows) >= max_rows:
                break
            size += int(partitions[index].get("uncompressedSize") or 0)
            if index >= MAX_PARTITIONS:
                capped = "maxPartitions"
            elif size > MAX_BYTES:
                capped = "maxBytes"
            elif self._remaining() <= 0:
                capped = "timeBudget"
            if capped:
                break
            if not _HANDLE.fullmatch(handle):
                raise self._error("The result has more partitions but no usable statement handle.")
            try:
                status, doc = self._request("GET", f"/api/v2/statements/{handle}?partition={index}")
            except _TooLargeError:
                capped = "maxBytes"
                break
            part = doc.get("data") if isinstance(doc, dict) else None
            if status != 200 or not isinstance(part, list):
                raise self._error(f"Partition {index} of the result could not be read (HTTP {status}).")
            rows.extend(part)
        if len(rows) > max_rows:
            rows = rows[:max_rows]
            capped = "maxRows"
        elif capped is None and total > len(rows):
            if len(rows) < max_rows:
                raise self._error(f"Snowflake reported {total} rows but {len(rows)} were read.")
            capped = "maxRows"
        if capped is None and is_show and len(rows) >= SHOW_LIMIT:
            capped = "showLimit"
        return Result(columns, rows, capped)


# ── operations ────────────────────────────────────────────────────────────────


def _name(params: dict[str, Any], key: str, default: str | None = None) -> str:
    value = params.get(key) or default
    if not isinstance(value, str) or not value or len(value) > 255 or any(ord(c) < 32 for c in value):
        raise SnowflakeError(f"params.{key} is required (a Snowflake name).", 400, "invalid_params")
    return value


def _optional_name(params: dict[str, Any], key: str) -> str | None:
    return _name(params, key) if params.get(key) else None


def _int(params: dict[str, Any], key: str, default: int, ceiling: int) -> int:
    value = params.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise SnowflakeError(f"params.{key} must be a positive whole number.", 400, "invalid_params")
    return min(value, ceiling)


def _envelope(data: dict[str, Any], capped_by: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"ok": True, "data": data, "truncated": capped_by is not None}
    if capped_by:
        out["cappedBy"] = capped_by
    return out


def _single(result: Result, **extra: Any) -> dict[str, Any]:
    return _envelope({**result.to_json(), **extra}, result.capped_by)


Statement = tuple[str, list[str | int]]


def _sections(client: Client, statements: dict[str, Statement]) -> dict[str, Any]:
    """Run each statement on its own, so one refused view does not hide the rest.

    A failed section carries only Snowflake's words, never empty rows.
    """
    sections: dict[str, Any] = {}
    capped: str | None = None
    errors: list[str] = []
    for key, (sql, bindings) in statements.items():
        try:
            result = client.execute(sql, bindings=bindings)
        except SnowflakeError as exc:
            sections[key] = {"ok": False, "error": str(exc)}
            errors.append(f"{key}: {exc}")
            continue
        sections[key] = {"ok": True, **result.to_json(), "truncated": result.capped_by is not None}
        if result.capped_by:
            sections[key]["cappedBy"] = result.capped_by
            capped = capped or result.capped_by
    out = _envelope({"sections": sections}, capped)
    if len(errors) == len(statements):
        out.update(ok=False, error="; ".join(errors), code="snowflake_error")
    return out


def _scope(database: str | None) -> str:
    return f"IN DATABASE {quote_identifier(database)}" if database else "IN ACCOUNT"


def _tables(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _name(params, "database", default_db)
    schema = _optional_name(params, "schema")

    def sql(iceberg: str) -> str:
        return (
            f"SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE{iceberg}, ROW_COUNT, BYTES, COMMENT "
            f"FROM {quote_identifier(database)}.INFORMATION_SCHEMA.TABLES "
            "WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA'"
            f"{' AND TABLE_SCHEMA = ?' if schema else ''} ORDER BY TABLE_SCHEMA, TABLE_NAME"
        )

    bindings: list[str | int] = [schema] if schema else []
    try:
        return _single(client.execute(sql(", IS_ICEBERG"), bindings=bindings), icebergKnown=True)
    except SnowflakeError as exc:
        # Only when Snowflake names the column is it retried without it.
        if "IS_ICEBERG" not in str(exc).upper():
            raise
    return _single(client.execute(sql(""), bindings=bindings), icebergKnown=False)


def _describe(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _name(params, "database", default_db)
    schema, table = _name(params, "schema"), _name(params, "table")
    result = client.execute(
        "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION, "
        "CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE, COMMENT "
        f"FROM {quote_identifier(database)}.INFORMATION_SCHEMA.COLUMNS "
        "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
        bindings=[schema, table],
    )
    if not result.rows:
        raise SnowflakeError(
            f"INFORMATION_SCHEMA.COLUMNS returned no columns for {database}.{schema}.{table}. "
            "The object may not exist, or this role may not see it.",
            404,
            "not_found",
        )
    return _single(result)


def argument_types(signature: str) -> list[str]:
    """``(A NUMBER(38,0), B VARCHAR)`` -> ``["NUMBER(38,0)", "VARCHAR"]``."""
    inner = signature.strip()
    if inner.startswith("(") and inner.endswith(")"):
        inner = inner[1:-1]
    parts: list[str] = []
    depth, current = 0, ""
    for ch in inner:
        depth += {"(": 1, ")": -1}.get(ch, 0)
        if ch == "," and depth == 0:
            parts.append(current)
            current = ""
        else:
            current += ch
    parts.append(current)
    types = []
    for part in parts:
        match = re.match(r'\s*("(?:[^"]|"")*"|\S+)\s+(.+)', part)
        if match:
            types.append(match.group(2).strip())
    return types


def _routines(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _name(params, "database", default_db)
    info = f"{quote_identifier(database)}.INFORMATION_SCHEMA"
    out = _sections(
        client,
        {
            key: (
                (
                    f"SELECT {kind}_SCHEMA, {kind}_NAME, ARGUMENT_SIGNATURE, DATA_TYPE, {kind}_LANGUAGE "
                    f"FROM {info}.{kind}S ORDER BY 1, 2"
                ),
                [],
            )
            for key, kind in (("procedures", "PROCEDURE"), ("functions", "FUNCTION"))
        },
    )
    for section in out["data"]["sections"].values():
        if section["ok"]:
            section["columns"].append({"name": "ARG_TYPES", "type": "array"})
            section["rows"] = [[*row, argument_types(str(row[2] or ""))] for row in section["rows"]]
    return out


_DDL_TYPES = ("TABLE", "VIEW", "PROCEDURE", "FUNCTION", "SCHEMA")
_ARG_TYPE = re.compile(r"[A-Za-z_][A-Za-z0-9_ ]*(\(\s*\d+\s*(,\s*\d+\s*)?\))?")


def _definition(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    kind = str(params.get("objectType") or "").upper()
    if kind not in _DDL_TYPES:
        raise SnowflakeError(f"params.objectType must be one of: {', '.join(_DDL_TYPES)}.", 400, "invalid_params")
    parts = [_name(params, "database", default_db), _name(params, "schema")]
    if kind != "SCHEMA":
        parts.append(_name(params, "name"))
    qualified = ".".join(quote_identifier(p) for p in parts)
    if kind in ("PROCEDURE", "FUNCTION"):
        types = params.get("argTypes", [])
        if not isinstance(types, list) or not all(isinstance(t, str) and _ARG_TYPE.fullmatch(t) for t in types):
            raise SnowflakeError("params.argTypes must be a list of SQL type names.", 400, "invalid_params")
        qualified += f"({', '.join(types)})"
    return _single(client.execute("SELECT GET_DDL(?, ?)", bindings=[kind, qualified]))


def _grants(client: Client, params: dict[str, Any], _default_db: str | None) -> dict[str, Any]:
    return _single(client.execute(f"SHOW GRANTS TO ROLE {quote_identifier(_name(params, 'role'))}"))


def _policies(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _optional_name(params, "database") or default_db
    where = " WHERE REF_DATABASE_NAME = ?" if database else ""
    return _sections(
        client,
        {
            "maskingPolicies": (f"SHOW MASKING POLICIES {_scope(database)}", []),
            "rowAccessPolicies": (f"SHOW ROW ACCESS POLICIES {_scope(database)}", []),
            "policyReferences": (
                (
                    "SELECT POLICY_DB, POLICY_SCHEMA, POLICY_NAME, POLICY_KIND, REF_DATABASE_NAME, REF_SCHEMA_NAME, "
                    f"REF_ENTITY_NAME, REF_COLUMN_NAME FROM SNOWFLAKE.ACCOUNT_USAGE.POLICY_REFERENCES{where}"
                ),
                [database] if database else [],
            ),
        },
    )


def _tags(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _optional_name(params, "database") or default_db
    where = " AND OBJECT_DATABASE = ?" if database else ""
    return _sections(
        client,
        {
            "tags": (f"SHOW TAGS {_scope(database)}", []),
            "tagReferences": (
                (
                    "SELECT TAG_DATABASE, TAG_SCHEMA, TAG_NAME, TAG_VALUE, OBJECT_DATABASE, OBJECT_SCHEMA, "
                    "OBJECT_NAME, COLUMN_NAME, DOMAIN FROM SNOWFLAKE.ACCOUNT_USAGE.TAG_REFERENCES "
                    f"WHERE OBJECT_DELETED IS NULL{where}"
                ),
                [database] if database else [],
            ),
        },
    )


def _dependencies(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    database = _optional_name(params, "database") or default_db
    where = " WHERE REFERENCED_DATABASE = ? OR REFERENCING_DATABASE = ?" if database else ""
    sql = (
        "SELECT REFERENCED_DATABASE, REFERENCED_SCHEMA, REFERENCED_OBJECT_NAME, REFERENCED_OBJECT_DOMAIN, "
        "REFERENCING_DATABASE, REFERENCING_SCHEMA, REFERENCING_OBJECT_NAME, REFERENCING_OBJECT_DOMAIN, "
        f"DEPENDENCY_TYPE FROM SNOWFLAKE.ACCOUNT_USAGE.OBJECT_DEPENDENCIES{where}"
    )
    return _sections(client, {"objectDependencies": (sql, [database, database] if database else [])})


def _access_history(client: Client, params: dict[str, Any], _default_db: str | None) -> dict[str, Any]:
    days = _int(params, "days", 7, 365)
    limit = _int(params, "maxRows", QUERY_ROWS_DEFAULT, QUERY_ROWS_CEILING)
    # One row over the limit is asked for, so a cut result can be told apart.
    sql = (
        "SELECT QUERY_ID, QUERY_START_TIME, USER_NAME, DIRECT_OBJECTS_ACCESSED, BASE_OBJECTS_ACCESSED, "
        "OBJECTS_MODIFIED FROM SNOWFLAKE.ACCOUNT_USAGE.ACCESS_HISTORY "
        f"WHERE QUERY_START_TIME >= DATEADD(day, ?, CURRENT_TIMESTAMP()) ORDER BY QUERY_START_TIME DESC LIMIT {limit + 1}"
    )
    out = _sections(client, {"accessHistory": (sql, [-days])})
    section = out["data"]["sections"]["accessHistory"]
    if section["ok"] and len(section["rows"]) > limit:
        section.update(rows=section["rows"][:limit], truncated=True, cappedBy="maxRows")
        out.update(truncated=True, cappedBy="maxRows")
    return out


def _query(client: Client, params: dict[str, Any], default_db: str | None) -> dict[str, Any]:
    result = client.execute(
        str(params.get("sql") or ""),
        max_rows=_int(params, "maxRows", QUERY_ROWS_DEFAULT, QUERY_ROWS_CEILING),
        database=_optional_name(params, "database") or default_db,
        schema=_optional_name(params, "schema"),
    )
    return _single(result)


OPERATIONS = {
    "databases": lambda c, _p, _d: _single(c.execute("SHOW DATABASES")),
    "schemas": lambda c, p, d: _single(
        c.execute(f"SHOW SCHEMAS IN DATABASE {quote_identifier(_name(p, 'database', d))}")
    ),
    "tables": _tables,
    "describe": _describe,
    "routines": _routines,
    "definition": _definition,
    "warehouses": lambda c, _p, _d: _single(c.execute("SHOW WAREHOUSES")),
    "roles": lambda c, _p, _d: _single(c.execute("SHOW ROLES")),
    "grants": _grants,
    "policies": _policies,
    "tags": _tags,
    "dependencies": _dependencies,
    "accessHistory": _access_history,
    "query": _query,
}


def run_operation(op: str, conn: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
    """The response body for one operation."""
    handler = OPERATIONS.get(op)
    if handler is None:
        raise SnowflakeError(f"op must be one of: {', '.join(OPERATIONS)}.", 400, "invalid_op")
    if op == "query":
        # Before the client exists, so a refused statement reaches no network.
        assert_read_only(str(params.get("sql") or ""))
    default_db = str(conn.get("database") or "") or None
    return handler(Client(conn), params, default_db)


def list_tables(conn: dict[str, Any], database: str, client: Client | None = None) -> list[list[Any]]:
    """``[schema, name, type]`` rows for the ``/enumerate`` inventory.

    A partial object list would be counted as the whole estate, so a capped
    read is an error.
    """
    result = (client or Client(conn)).execute(
        f"SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM {quote_identifier(database)}.INFORMATION_SCHEMA.TABLES "
        "WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME",
        max_rows=ENUMERATE_MAX_ROWS,
    )
    if result.capped_by:
        raise SnowflakeError(
            f"The table list was cut off ({result.capped_by}) after {len(result.rows)} rows, "
            "so no inventory is returned."
        )
    return result.rows


@dataclass
class ViewDefinition:
    """One view's definition, or the reason there is none. Never an empty text."""

    secure: bool = False
    text: str | None = None
    missing: str | None = None


@dataclass
class Definitions:
    views: dict[tuple[str, str], ViewDefinition]
    #: Why a view that is not in ``views`` has no definition.
    absent: str
    #: Set when the read failed or was bounded. Shown with the inventory.
    note: str | None = None


def view_definitions(client: Client, database: str) -> Definitions:
    """Every view definition in ``database``, read in one statement.

    A failed or bounded read is not an error for the inventory: each view it
    did not cover says why. Snowflake shows a secure view's definition only to
    a role that is granted the role that owns it.
    https://docs.snowflake.com/en/user-guide/views-secure
    """
    try:
        result = client.execute(
            "SELECT TABLE_SCHEMA, TABLE_NAME, IS_SECURE, VIEW_DEFINITION "
            f"FROM {quote_identifier(database)}.INFORMATION_SCHEMA.VIEWS "
            "WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME",
            max_rows=DEFINITION_MAX_VIEWS,
        )
    except SnowflakeError as exc:
        why = f"The read of INFORMATION_SCHEMA.VIEWS failed: {str(exc)[:300]}"
        return Definitions({}, why, why)

    views: dict[tuple[str, str], ViewDefinition] = {}
    total = 0
    over_budget = False
    for row in result.rows:
        if not isinstance(row, list) or len(row) < 4:
            continue
        view = ViewDefinition(secure=str(row[2] or "").upper() in ("YES", "TRUE"))
        text = row[3] if isinstance(row[3], str) else ""
        if not text.strip():
            view.missing = (
                "It is a secure view, and Snowflake shows its definition only to a role that is granted the "
                "role that owns it."
                if view.secure
                else "Snowflake returned no definition text for this view."
            )
        elif len(text) > DEFINITION_MAX_CHARS:
            view.missing = (
                f"The definition is longer than {DEFINITION_MAX_CHARS:,} characters, so Loom did not read it."
            )
        elif total + len(text) > DEFINITIONS_MAX_TOTAL_CHARS:
            over_budget = True
            view.missing = (
                f"Loom reads at most {DEFINITIONS_MAX_TOTAL_CHARS:,} characters of definitions in one assessment, "
                "and this view is past that limit."
            )
        else:
            view.text = text
            total += len(text)
        views[(str(row[0]), str(row[1]))] = view

    absent = "INFORMATION_SCHEMA.VIEWS listed no row for this view."
    limits = []
    if result.capped_by:
        absent = f"The definition read stopped at a limit ({result.capped_by}) before it reached this view."
        limits.append(f"it stopped at a limit ({result.capped_by}) after {len(result.rows):,} views")
    if over_budget:
        limits.append(f"it reached {DEFINITIONS_MAX_TOTAL_CHARS:,} characters of definition text")
    note = f"Not every view definition was read: {' and '.join(limits)}." if limits else None
    return Definitions(views, absent, note)


def read_inventory(conn: dict[str, Any], database: str) -> tuple[list[list[Any]], Definitions | None]:
    """The tables and views of ``database``, and the definitions of its views."""
    client = Client(conn, ENUMERATE_DEADLINE_SECONDS)
    rows = list_tables(conn, database, client)
    has_views = any(isinstance(r, list) and len(r) > 2 and "VIEW" in str(r[2] or "").upper() for r in rows)
    return rows, view_definitions(client, database) if has_views else None
