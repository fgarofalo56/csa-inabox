"""Copy one Snowflake table to Parquet files in Azure storage (``POST /copy``).

The Console drives this: each call works for at most ``CALL_SECONDS``, writes
whole result partitions and hands back a cursor. Nothing is kept between calls.

Rules the code holds to:
  * One ``SELECT`` statement per copy. Every partition is read from that one
    statement handle, so the copy is one consistent snapshot.
  * The write goes only to an Azure Blob ``migrations/`` folder (``validate_sink``),
    with the caller's SAS, and never follows a redirect.
  * ``done`` is reported only when the rows written equal Snowflake's count.
  * Neither the bearer nor the SAS reaches a response, a log or an exception text.

The contract is in ``../README.md``.
"""

from __future__ import annotations

import codecs
import hashlib
import http.client
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq

from .redact import secret_forms
from .snowflake import _HANDLE, Client, Readable, SnowflakeError, quote_identifier

#: Largest table copied, in rows and in the uncompressed size of its result.
MAX_ROWS = 10_000_000
MAX_RESULT_BYTES = 4 * 1024**3
#: Largest single result partition. Rows are parsed from the response as it
#: arrives and written out in batches, so memory does not grow with the JSON.
MAX_PARTITION_BYTES = 128 * 1024**2
#: Room for the result metadata that shares the first partition's response.
METADATA_ALLOWANCE = 4 * 1024**2

#: Wall-clock budget for one call.
CALL_SECONDS = 40.0
#: Snowflake cancels the copy's SELECT after this long.
COPY_STATEMENT_TIMEOUT = 3600
#: A partition is expected to take BASE + size / RATE seconds (set from a
#: measurement at 0.5 CPU, with margin).
PARTITION_BASE_SECONDS = 2.0
PARTITION_BYTES_PER_SECOND = 5 * 1024**2
#: The most a call asks for before it starts its first partition.
FIRST_PARTITION_SECONDS = 30.0

BATCH_BYTES = 8 * 1024**2
BATCH_ROWS = 100_000
READ_CHUNK = 1024**2

#: The storage REST version. Directory-scoped user delegation SAS needs 2020-02-10 or later.
STORAGE_VERSION = "2021-08-06"

_CURSOR_KEYS = frozenset({"v", "handle", "next", "rows", "total", "files", "notes", "digest"})
_MAX_NOTES = 20_000
_MAX_NOTE_CHARS = 600
_MAX_PARTS = 100_000

_FOLDER = re.compile(
    r"https://[a-z0-9]{3,24}\.blob\.core\.(?:windows\.net|usgovcloudapi\.net)"
    r"/[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])/migrations(?:/(?:[A-Za-z0-9._~=-]|%[0-9A-Fa-f]{2})+)+"
)
# Encoded slash, backslash, dot, percent and control characters.
_BAD_ESCAPE = re.compile(r"%(?:2[FfEe5]|5[Cc]|[01][0-9A-Fa-f]|7[Ff])")
_SAS = re.compile(r"[A-Za-z0-9%&=._~:+/-]{1,4096}")

#: One copy at a time in a replica: two partitions would not fit its memory.
_SLOT = threading.Semaphore(1)


def _fail(code: str, status: int, message: str) -> SnowflakeError:
    return SnowflakeError(message, status, code)


def _time_left(client: Client) -> float:
    return client._remaining()


# ── the sink ─────────────────────────────────────────────────────────────────


def _sink_opener(https: urllib.request.BaseHandler | None = None) -> urllib.request.OpenerDirector:
    proxies = {k: v for k, v in urllib.request.getproxies().items() if k == "https"}
    # No redirect handler at all: a 3xx from storage is an error, so the SAS and
    # the rows go nowhere else.
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler(proxies),
        https or urllib.request.HTTPSHandler(),
        urllib.request.HTTPErrorProcessor(),
        urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.UnknownHandler(),
    ):
        opener.add_handler(handler)
    return opener


_SINK_OPENER = _sink_opener()


def validate_sink(sink: dict[str, Any]) -> tuple[str, str]:
    """``(folderUrl, sas)``, or ``invalid_sink``. This is the SSRF guard."""
    folder, sas = sink.get("folderUrl"), sink.get("sas")
    refused = _fail(
        "invalid_sink",
        400,
        "sink.folderUrl must be https://<account>.blob.core.windows.net or .blob.core.usgovcloudapi.net, "
        "then /<container>/migrations/<folders>, with no user, port, query, fragment, '..' or empty part; "
        "sink.sas must be a SAS query string with no leading '?'.",
    )
    if not isinstance(folder, str) or len(folder) > 2048 or not _FOLDER.fullmatch(folder):
        raise refused
    if ".." in folder or _BAD_ESCAPE.search(folder) or "." in folder.split("/")[3:]:
        raise refused
    if not isinstance(sas, str) or not _SAS.fullmatch(sas) or not re.search(r"(?:^|&)sig=[^&]+", sas):
        raise refused
    return folder, sas


def secrets_of(connection: dict[str, Any], sink: dict[str, Any]) -> dict[str, str]:
    """Every spelling of every secret in the request, for `redact`."""
    sas = str(sink.get("sas") or "")
    secrets = {"token": str(connection.get("token") or ""), "sas": sas}
    for number, value in enumerate(re.findall(r"(?:^|[?&])sig=([^&]*)", sas)):
        secrets[f"sig{number}"] = value
    return secret_forms(secrets)


def _storage_code(exc: urllib.error.HTTPError) -> str:
    """Storage's error code, and nothing else of what it said."""
    code = str(exc.headers.get("x-ms-error-code") or "") if exc.headers else ""
    if not code and exc.fp:
        try:
            found = re.search(rb"<Code>([A-Za-z0-9]{1,64})</Code>", exc.read(8192))
        except (OSError, http.client.HTTPException):
            found = None
        code = found.group(1).decode() if found else ""
    return code if re.fullmatch(r"[A-Za-z0-9]{1,64}", code) else "none given"


def put_blob(url: str, body: Any, timeout: float) -> None:
    """One Put Blob. Raises with no part of ``url`` or of storage's message."""
    headers = {
        "x-ms-blob-type": "BlockBlob",
        "x-ms-version": STORAGE_VERSION,
        "Content-Type": "application/octet-stream",
        "User-Agent": "loom-migrate/1.0",
    }
    try:
        req = urllib.request.Request(url, data=body, headers=headers, method="PUT")
        with _SINK_OPENER.open(req, timeout=timeout) as resp:
            status = int(resp.status)
    except urllib.error.HTTPError as exc:
        if exc.code >= 500 or exc.code == 408:
            raise _fail("sink_unreachable", 502, f"Storage answered HTTP {exc.code}.") from None
        raise _fail(
            "sink_rejected", 502, f"Storage refused the write: HTTP {exc.code}, code {_storage_code(exc)}."
        ) from None
    except (OSError, ValueError, http.client.HTTPException) as exc:
        # The class only: urllib's text can carry the URL, and the URL carries the SAS.
        raise _fail("sink_unreachable", 502, f"The write to storage did not complete: {type(exc).__name__}.") from None
    if status != 201:
        raise _fail("sink_rejected", 502, f"Storage answered HTTP {status} to the write, not 201.")


# ── the cursor ───────────────────────────────────────────────────────────────


@dataclass
class Cursor:
    handle: str
    next: int = 0
    rows: int = 0
    total: int | None = None
    notes: list[str] = field(default_factory=list)

    def to_json(self, digest: str) -> dict[str, Any]:
        return {
            "v": 1,
            "handle": self.handle,
            "next": self.next,
            "rows": self.rows,
            "total": self.total,
            "files": self.next,
            "notes": list(self.notes),
            "digest": digest,
        }


def _digest(names: tuple[str, str, str], folder: str, handle: str) -> str:
    return hashlib.sha256(json.dumps([*names, folder, handle]).encode()).hexdigest()


def _count(value: Any, ceiling: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= ceiling


def parse_cursor(doc: Any, names: tuple[str, str, str], folder: str) -> Cursor:
    refused = _fail("invalid_cursor", 400, "The cursor is not one this reader issued for this table and folder.")
    if not isinstance(doc, dict) or set(doc) != _CURSOR_KEYS:
        raise refused
    handle, notes, total = doc["handle"], doc["notes"], doc["total"]
    if not (
        type(doc["v"]) is int
        and doc["v"] == 1
        and isinstance(handle, str)
        and _HANDLE.fullmatch(handle)
        and _count(doc["next"], _MAX_PARTS)
        and _count(doc["rows"], MAX_ROWS)
        and (total is None or _count(total, MAX_ROWS))
        and _count(doc["files"], _MAX_PARTS)
        and doc["files"] == doc["next"]
        and (total is not None or (doc["next"] == 0 and doc["rows"] == 0))
        and isinstance(notes, list)
        and len(notes) <= _MAX_NOTES
        and all(isinstance(n, str) and len(n) <= _MAX_NOTE_CHARS for n in notes)
        and doc["digest"] == _digest(names, folder, handle)
    ):
        raise refused
    return Cursor(handle, doc["next"], doc["rows"], total, list(notes))


# ── reading a result response a row at a time ────────────────────────────────


class _JsonBody:
    """One JSON object read from a stream, holding only what is not yet parsed."""

    def __init__(self, stream: Readable, check: Callable[[], None]) -> None:
        self.stream = stream
        self.check = check
        self.text = ""
        self.pos = 0
        self.size = 0
        self.eof = False
        self.utf8 = codecs.getincrementaldecoder("utf-8")()
        self.json = json.JSONDecoder()

    def _bad(self) -> SnowflakeError:
        return _fail("snowflake_error", 502, "Snowflake answered with a body that is not the expected JSON.")

    def _fill(self) -> None:
        if self.eof:
            raise self._bad()
        self.check()
        # Read at least as much as is pending, so a long value is not re-scanned often.
        chunk = self.stream.read(max(READ_CHUNK, len(self.text) - self.pos))
        self.size += len(chunk)
        if self.size > MAX_PARTITION_BYTES + METADATA_ALLOWANCE:
            raise _fail(
                "table_too_large",
                413,
                f"One partition of the result is larger than {MAX_PARTITION_BYTES} bytes, which this reader "
                "cannot hold. Nothing was cut short.",
            )
        self.eof = not chunk
        try:
            self.text = self.text[self.pos :] + self.utf8.decode(chunk, final=self.eof)
        except UnicodeDecodeError:
            raise self._bad() from None
        self.pos = 0

    def _peek(self) -> str:
        while True:
            while self.pos < len(self.text) and self.text[self.pos] in " \t\r\n":
                self.pos += 1
            if self.pos < len(self.text):
                return self.text[self.pos]
            self._fill()

    def _take(self, allowed: str) -> str:
        char = self._peek()
        if char not in allowed:
            raise self._bad()
        self.pos += 1
        return char

    def value(self) -> Any:
        self._peek()
        while True:
            try:
                value, end = self.json.raw_decode(self.text, self.pos)
            except ValueError:
                if self.eof:
                    raise self._bad() from None
            else:
                # A number at the very end of the buffer may be only its first digits.
                if end < len(self.text) or self.eof:
                    self.pos = end
                    return value
            self._fill()

    def top_keys(self) -> Iterator[str]:
        """Each top-level key. The caller reads the value before asking for the next."""
        self._take("{")
        if self._peek() == "}":
            return
        while True:
            key = self.value()
            self._take(":")
            yield str(key)
            if self._take(",}") == "}":
                return

    def items(self) -> Iterator[Any]:
        self._take("[")
        if self._peek() == "]":
            self.pos += 1
            return
        while True:
            yield self.value()
            if self._take(",]") == "]":
                return


# ── Snowflake's strings to typed Parquet ─────────────────────────────────────

_NUMBER = re.compile(r"-?\d+(?:\.\d+)?")
_SECONDS = re.compile(r"(-?)(\d+)(?:\.(\d{1,9}))?")
_BOOLEANS = {"true": True, "false": False, "1": True, "0": False}


def _nanos(text: str) -> int:
    """``"-1.5"`` seconds as integer nanoseconds. No float is involved."""
    match = _SECONDS.fullmatch(text)
    if not match:
        raise ValueError("not a number of seconds")
    sign, whole, fraction = match.groups()
    nanos = int(whole) * 1_000_000_000 + int((fraction or "").ljust(9, "0"))
    return -nanos if sign else nanos


class _Column:
    """One column's Snowflake type, its Parquet type and the conversion between."""

    def __init__(self, meta: dict[str, Any]) -> None:
        self.name = str(meta.get("name") or "")
        self.kind = str(meta.get("type") or "").lower()
        self.notes: set[str] = set()
        precision, scale = meta.get("precision"), meta.get("scale")
        self.precision: int = precision if isinstance(precision, int) else 38
        self.scale: int = scale if isinstance(scale, int) else 0
        kinds: dict[str, pa.DataType] = {
            "real": pa.float64(),
            "boolean": pa.bool_(),
            "date": pa.date32(),
            "timestamp_ntz": pa.timestamp("us"),
            "timestamp_ltz": pa.timestamp("us", tz="UTC"),
            "timestamp_tz": pa.timestamp("us", tz="UTC"),
            "binary": pa.binary(),
        }
        if self.kind != "fixed":
            self.type = kinds.get(self.kind, pa.string())
        elif self.scale == 0 and self.precision <= 18:
            self.type = pa.int64()
        else:
            self.type = pa.decimal128(self.precision, self.scale)

    def _micros(self, text: str) -> int:
        if self.kind == "timestamp_tz":
            text, _, offset = text.partition(" ")
            # The offset is minutes + 1440; 1440 is UTC, which loses nothing.
            if int(offset) != 1440:
                self.notes.add(f"column {self.name}: the time zone offset was not kept; values are UTC instants")
        nanos = _nanos(text)
        if nanos % 1000:
            self.notes.add(f"column {self.name}: digits below a microsecond were dropped")
        return nanos // 1000

    def _time(self, text: str) -> str:
        nanos = _nanos(text)
        if not 0 <= nanos < 86_400 * 1_000_000_000:
            raise ValueError("not a time of day")
        seconds, fraction = divmod(nanos, 1_000_000_000)
        return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}.{fraction:09d}"

    def _decimal(self, text: str) -> Decimal:
        if not _NUMBER.fullmatch(text):
            raise ValueError("not a decimal number")
        return Decimal(text)

    def array(self, values: list[Any]) -> pa.Array:
        """``values`` (strings or None) as this column's Arrow array."""
        convert: Callable[[str], Any] | None = None
        physical = self.type
        if self.kind == "fixed":
            convert = int if pa.types.is_integer(self.type) else self._decimal
        elif self.kind == "real":
            convert = float
        elif self.kind == "boolean":
            convert = _BOOLEANS.__getitem__
        elif self.kind == "date":
            convert, physical = int, pa.int32()
        elif self.kind.startswith("timestamp_"):
            convert, physical = self._micros, pa.int64()
        elif self.kind == "time":
            convert = self._time
        elif self.kind == "binary":
            convert = bytes.fromhex
        try:
            if convert is not None:
                values = [None if v is None else convert(v) for v in values]
            array = pa.array(values, type=physical)
            return array if physical == self.type else array.cast(self.type)
        except (ArithmeticError, KeyError, TypeError, ValueError, pa.ArrowException):
            # `from None`: the cause quotes the value.
            raise _fail(
                "snowflake_error", 502, f"Column {self.name}: a value could not be converted to {self.type}."
            ) from None


def _parquet(columns: list[_Column], body: _JsonBody, rows: Iterator[Any]) -> tuple[memoryview, int]:
    """One Parquet file from ``rows``, converted a batch at a time."""
    schema = pa.schema([pa.field(c.name, c.type) for c in columns])
    sink = pa.BufferOutputStream()
    pending: list[Any] = []
    count, mark = 0, body.size

    with pq.ParquetWriter(sink, schema, compression="snappy") as writer:

        def flush() -> None:
            arrays = [column.array([row[i] for row in pending]) for i, column in enumerate(columns)]
            writer.write_batch(pa.record_batch(arrays, schema=schema))
            pending.clear()

        for row in rows:
            if not isinstance(row, list) or len(row) != len(columns):
                raise _fail("snowflake_error", 502, "A row does not have the result's number of columns.")
            pending.append(row)
            count += 1
            if len(pending) >= BATCH_ROWS or body.size - mark >= BATCH_BYTES:
                mark = body.size
                flush()
        if pending:
            flush()
    return memoryview(sink.getvalue()), count


# ── the statement ────────────────────────────────────────────────────────────


def _name(source: dict[str, Any], key: str) -> str:
    value = source.get(key)
    if not isinstance(value, str) or not value or len(value) > 255 or any(ord(c) < 32 for c in value):
        raise _fail("invalid_params", 400, f"source.{key} is required (a Snowflake name).")
    return value


def _label(names: tuple[str, str, str]) -> str:
    return ".".join(quote_identifier(n) for n in names)


def _too_large(names: tuple[str, str, str], size: str, limit: str) -> SnowflakeError:
    return _fail("table_too_large", 413, f"Table {_label(names)} is too large to copy: {size}. The limit is {limit}.")


def _statement_error(exc: SnowflakeError, names: tuple[str, str, str]) -> SnowflakeError:
    """Name what an error on the copy's statement means, when Snowflake's words say it."""
    # Only what Snowflake itself answered with is read for meaning.
    if exc.http_status is None:
        return exc
    text = str(exc)
    if exc.http_status == 429:
        return _fail("rate_limited", 429, text)
    if exc.http_status in (404, 410) or re.search(
        r"code 000709\b|(?i:\b(?:statement|result)\b.{0,80}\b(?:not found|expired|no longer))", text
    ):
        return _fail(
            "result_expired",
            410,
            f"Snowflake no longer has this copy's result. Start the copy again. {text}",
        )
    # 000904 invalid identifier, 002003 object does not exist: both were there a moment ago.
    if exc.http_status == 422 and re.search(r"code (?:000904|002003)\b", text):
        return _fail("table_changed", 409, f"Table {_label(names)} changed while the copy started. {text}")
    return exc


def _submit(client: Client, names: tuple[str, str, str]) -> str:
    """Check the table, then start its one SELECT. Returns the statement handle."""
    database, schema, table = names
    info = f"{quote_identifier(database)}.INFORMATION_SCHEMA"
    where = "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?"
    found = client.execute(f"SELECT ROW_COUNT, BYTES FROM {info}.TABLES {where}", bindings=[schema, table])
    missing = _fail(
        "not_found",
        404,
        f"Snowflake lists no table {_label(names)}. It may not exist, or this role may not see it.",
    )
    if not found.rows:
        raise missing
    row_count, stored = found.rows[0][0], found.rows[0][1]
    # A view has no ROW_COUNT; its result is checked once it is ready.
    if row_count is not None and int(row_count) > MAX_ROWS:
        raise _too_large(names, f"{int(row_count)} rows ({stored} bytes stored)", f"{MAX_ROWS} rows")
    columns = client.execute(
        f"SELECT COLUMN_NAME FROM {info}.COLUMNS {where} ORDER BY ORDINAL_POSITION", bindings=[schema, table]
    )
    if columns.capped_by:
        raise _fail("table_too_large", 413, f"Table {_label(names)} has more columns than this reader reads.")
    if not columns.rows:
        raise missing
    select = ", ".join(quote_identifier(str(row[0])) for row in columns.rows)
    if _time_left(client) < 3:
        raise _fail("deadline", 504, "The time budget ran out before the copy's statement was sent.")
    payload = {
        "statement": f"SELECT {select} FROM {_label(names)}",
        "timeout": COPY_STATEMENT_TIMEOUT,
        "parameters": {"MULTI_STATEMENT_COUNT": "1"},
        **client.context,
    }
    try:
        _status, doc = client._request("POST", "/api/v2/statements?async=true", payload)
    except SnowflakeError as exc:
        raise _statement_error(exc, names) from None
    handle = str(doc.get("statementHandle") or "") if isinstance(doc, dict) else ""
    if not _HANDLE.fullmatch(handle):
        raise _fail("snowflake_error", 502, "Snowflake accepted the statement but gave no usable handle.")
    return handle


@dataclass
class _Result:
    columns: list[dict[str, Any]]
    total: int
    #: (rows, uncompressed bytes) of each partition.
    parts: list[tuple[int, int]]


def _result(meta: Any, names: tuple[str, str, str], cursor: Cursor) -> _Result:
    """The ready result's metadata, checked against the limits and the cursor."""
    bad = _fail("snowflake_error", 502, "Snowflake's result does not say its columns, rows and partitions.")
    if not isinstance(meta, dict):
        raise bad
    columns, total, info = meta.get("rowType"), meta.get("numRows"), meta.get("partitionInfo") or []
    if not isinstance(columns, list) or not columns or not isinstance(total, int) or not isinstance(info, list):
        raise bad
    parts: list[tuple[int, int]] = []
    for part in info:
        if not isinstance(part, dict) or not isinstance(part.get("rowCount"), int):
            raise bad
        parts.append((part["rowCount"], int(part.get("uncompressedSize") or 0)))
    # An empty result still makes one file, so the columns are kept.
    if total == 0 and not parts:
        parts = [(0, 0)]
    size = sum(p[1] for p in parts)
    if total > MAX_ROWS:
        raise _too_large(names, f"{total} rows ({size} bytes uncompressed)", f"{MAX_ROWS} rows")
    if size > MAX_RESULT_BYTES:
        raise _too_large(names, f"{size} bytes uncompressed ({total} rows)", f"{MAX_RESULT_BYTES} bytes")
    largest = max((p[1] for p in parts), default=0)
    if largest > MAX_PARTITION_BYTES:
        raise _too_large(
            names, f"one result partition is {largest} bytes uncompressed", f"{MAX_PARTITION_BYTES} bytes a partition"
        )
    listed = sum(p[0] for p in parts)
    if listed != total:
        raise _fail("row_count_mismatch", 502, f"Snowflake counted {total} rows but its partitions list {listed}.")
    if cursor.total is not None and (
        cursor.total != total or cursor.next >= len(parts) or cursor.rows != sum(p[0] for p in parts[: cursor.next])
    ):
        raise _fail("invalid_cursor", 400, "The cursor does not match this statement's result.")
    return _Result(columns, total, parts)


# ── the copy ─────────────────────────────────────────────────────────────────


class _Copy:
    def __init__(self, client: Client, names: tuple[str, str, str], folder: str, sas: str, cursor: Cursor) -> None:
        self.client = client
        self.names = names
        self.folder = folder
        self.sas = sas
        self.cursor = cursor
        self.written = 0

    def _check_time(self) -> None:
        if _time_left(self.client) <= 0:
            raise _fail("deadline", 504, "The time budget ran out while a partition was being read.")

    def _fits(self, size: int) -> bool:
        """Whether a partition of ``size`` bytes may be started now."""
        needed = PARTITION_BASE_SECONDS + size / PARTITION_BYTES_PER_SECOND
        if not self.written:
            # A call must make progress, so its first partition asks for less.
            needed = min(needed, FIRST_PARTITION_SECONDS)
        return _time_left(self.client) >= needed

    def _write(self, result: _Result, body: _JsonBody, rows: Iterator[Any]) -> None:
        index = self.cursor.next
        columns = [_Column(meta) for meta in result.columns]
        data, count = _parquet(columns, body, rows)
        if count != result.parts[index][0]:
            raise _fail(
                "row_count_mismatch",
                502,
                f"Partition {index} should hold {result.parts[index][0]} rows but {count} were read.",
            )
        timeout = max(5.0, _time_left(self.client))
        put_blob(f"{self.folder}/part-{index:05d}.parquet?{self.sas}", data, timeout)
        self.written += 1
        self.cursor.next += 1
        self.cursor.rows += count
        for column in columns:
            self.cursor.notes.extend(n[:_MAX_NOTE_CHARS] for n in sorted(column.notes) if n not in self.cursor.notes)

    def _first_response(self) -> _Result | None:
        """The statement's result metadata, writing partition 0 if it is next.

        None while the statement is still running. It is not cancelled.
        """
        path = f"/api/v2/statements/{self.cursor.handle}"
        delay = 0.5
        while True:
            try:
                with self.client.stream(path) as (status, stream):
                    if status == 200:
                        return self._read_first(_JsonBody(stream, self._check_time))
                    if status != 202:
                        raise _fail("snowflake_error", 502, f"Snowflake answered HTTP {status} to a status check.")
            except SnowflakeError as exc:
                # A 429 on a status check means wait and ask again; the handle is kept.
                if exc.http_status != 429:
                    raise _statement_error(exc, self.names) from None
            if _time_left(self.client) <= delay + 1:
                return None
            time.sleep(delay)
            delay = min(delay * 2, 3.0)

    def _read_first(self, body: _JsonBody) -> _Result:
        meta: Any = None
        early: list[Any] | None = None
        for key in body.top_keys():
            if key == "resultSetMetaData":
                meta = body.value()
                if early is not None:
                    break
            elif key != "data":
                body.value()
            elif meta is None:
                early = list(body.items())
            else:
                result = _result(meta, self.names, self.cursor)
                self.cursor.total = result.total
                if self.cursor.next == 0 and self._fits(result.parts[0][1]):
                    self._write(result, body, body.items())
                # Unread bytes are dropped with the connection.
                return result
        if early is None:
            raise _fail("snowflake_error", 502, "Snowflake answered without a result set.")
        result = _result(meta, self.names, self.cursor)
        self.cursor.total = result.total
        if self.cursor.next == 0 and self._fits(result.parts[0][1]):
            self._write(result, body, iter(early))
        return result

    def _partition(self, result: _Result) -> None:
        index = self.cursor.next
        path = f"/api/v2/statements/{self.cursor.handle}?partition={index}"
        try:
            with self.client.stream(path) as (status, stream):
                if status != 200:
                    raise _fail("snowflake_error", 502, f"Partition {index} could not be read (HTTP {status}).")
                body = _JsonBody(stream, self._check_time)
                for key in body.top_keys():
                    if key == "data":
                        self._write(result, body, body.items())
                        return
                    body.value()
                raise _fail("snowflake_error", 502, f"Partition {index} came back without data.")
        except SnowflakeError as exc:
            raise _statement_error(exc, self.names) from None

    def run(self) -> dict[str, Any]:
        result = self._first_response()
        if result is None:
            return self._answer("running")
        while self.cursor.next < len(result.parts):
            # Partition 0 arrives with the metadata, so only a later call can write it.
            if self.cursor.next == 0 or not self._fits(result.parts[self.cursor.next][1]):
                return self._answer("running")
            self._partition(result)
        # A second lock on `done`: the per-partition and partition-list checks
        # already make these equal, so no input reaches this with them unequal.
        if self.cursor.rows != result.total:
            raise _fail(
                "row_count_mismatch", 502, f"{self.cursor.rows} rows were written of the {result.total} counted."
            )
        return self._answer("done")

    def _answer(self, state: str) -> dict[str, Any]:
        cursor = None
        if state == "running":
            cursor = self.cursor.to_json(_digest(self.names, self.folder, self.cursor.handle))
        return {
            "ok": True,
            "state": state,
            "cursor": cursor,
            "rows": self.cursor.rows,
            "totalRows": self.cursor.total,
            "files": self.cursor.next,
            "notes": list(self.cursor.notes),
        }


def run_copy(
    connection: dict[str, Any], source: dict[str, Any], sink: dict[str, Any], cursor: Any = None
) -> dict[str, Any]:
    """One call of a copy. Everything it needs to go on is in the returned cursor."""
    folder, sas = validate_sink(sink)
    names = (_name(source, "database"), _name(source, "schema"), _name(source, "table"))
    state = None if cursor is None else parse_cursor(cursor, names, folder)
    client = Client(connection, deadline_seconds=CALL_SECONDS)
    if not _SLOT.acquire(timeout=1):
        raise _fail("rate_limited", 429, "This reader is copying another table. Try again shortly.")
    try:
        if state is None:
            state = Cursor(_submit(client, names))
        return _Copy(client, names, folder, sas, state).run()
    finally:
        _SLOT.release()
