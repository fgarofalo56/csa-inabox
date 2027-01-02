"""apps/loom-migrate/app/copy_table.py — ``POST /copy``.

Snowflake is faked at the opener the client uses and storage at the opener the
upload uses. The route, the client, the parser and the Parquet writer all run,
and the files are read back with pyarrow.
"""

from __future__ import annotations

import gzip
import importlib
import importlib.util
import io
import json
import logging
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from decimal import Decimal
from email.message import Message
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("pyarrow")
pytest.importorskip("fastapi")

import pyarrow as pa
import pyarrow.parquet as pq
from fastapi.testclient import TestClient

_APP = Path(__file__).resolve().parents[2] / "apps" / "loom-migrate" / "app"
# A package name of its own, so the other loom-migrate tests' copy is not replaced.
_PKG = "loom_migrate_copy_app"
CALLER_KEY = "unit-test-caller-value"


def _load() -> Any:
    spec = importlib.util.spec_from_file_location(_PKG, _APP / "__init__.py", submodule_search_locations=[str(_APP)])
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[_PKG] = module
    spec.loader.exec_module(module)
    before = os.environ.get("LOOM_CALLER_KEY")
    os.environ["LOOM_CALLER_KEY"] = CALLER_KEY
    try:
        return importlib.import_module(f"{_PKG}.main")
    finally:
        if before is not None:
            os.environ["LOOM_CALLER_KEY"] = before


main = _load()
copy_table = importlib.import_module(f"{_PKG}.copy_table")
connectors = importlib.import_module(f"{_PKG}.connectors")
sf = importlib.import_module(f"{_PKG}.snowflake")
redact_mod = importlib.import_module(f"{_PKG}.redact")

TOKEN = "unit-test-bearer-value"
SIG = "fake%2Bsignature%2Fvalue%3D"
SIG_DECODED = "fake+signature/value="
SAS = f"sv=2021-08-06&sr=d&sdd=4&sp=cw&sig={SIG}"
FOLDER = "https://fakeaccount.blob.core.windows.net/bronze/migrations/m1/orders/run-abc"
HANDLE = "01aa-copy-handle"
CONN = {"host": "https://myorg-acct.snowflakecomputing.com", "token": TOKEN, "tokenType": "KEYPAIR_JWT"}
SOURCE = {"database": "DB", "schema": "S", "table": "T"}


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class _Response(io.BytesIO):
    def __init__(self, status: int, body: bytes) -> None:
        super().__init__(body)
        self.status = status


def _http_error(url: str, status: int, body: bytes, headers: dict[str, str] | None = None) -> urllib.error.HTTPError:
    message = Message()
    for key, value in (headers or {}).items():
        message[key] = value
    return urllib.error.HTTPError(url, status, "error", message, io.BytesIO(body))


def col(name: str, kind: str = "text", **extra: Any) -> dict[str, Any]:
    return {"name": name, "type": kind, **extra}


class Snowflake:
    """A table of ``partitions`` (lists of rows) behind the statements API."""

    def __init__(
        self,
        partitions: list[list[list[Any]]] | None = None,
        columns: list[dict[str, Any]] | None = None,
        row_count: Any = None,
    ) -> None:
        self.columns = columns or [col("A")]
        self.partitions = partitions if partitions is not None else [[["x"]]]
        self.row_count = row_count if row_count is not None else str(sum(len(p) for p in self.partitions))
        self.num_rows: int | None = None
        self.row_counts: list[int] | None = None
        self.sizes: list[int] | None = None
        self.running = 0  # status checks still to answer 202
        self.submit_error: tuple[int, dict] | None = None
        self.status_error: list[tuple[int, dict]] = []
        self.partition_error: tuple[int, dict] | None = None
        self.data_first = False
        self.gzip = True
        self.requests: list[Any] = []

    def meta(self) -> dict[str, Any]:
        counts = self.row_counts or [len(p) for p in self.partitions]
        sizes = self.sizes or [100 for _ in counts]
        return {
            "numRows": sum(counts) if self.num_rows is None else self.num_rows,
            "format": "jsonv2",
            "rowType": self.columns,
            "partitionInfo": [{"rowCount": c, "uncompressedSize": s} for c, s in zip(counts, sizes, strict=True)],
        }

    def _reply(self, status: int, doc: dict[str, Any], *, compress: bool = False) -> _Response:
        raw = json.dumps(doc, ensure_ascii=False).encode()
        return _Response(status, gzip.compress(raw) if compress else raw)

    def open(self, req: Any, timeout: float = 0) -> _Response:
        self.requests.append(req)
        url = urllib.parse.urlsplit(req.full_url)
        if req.get_method() == "POST":
            assert not url.path.endswith("/cancel"), "the copy's statement must not be cancelled"
            sent = json.loads(req.data)
            statement = sent["statement"]
            if "INFORMATION_SCHEMA.TABLES" in statement:
                rows = [] if self.row_count == "absent" else [[self.row_count, "2048"]]
                return self._reply(200, self._rows(rows, ["ROW_COUNT", "BYTES"]))
            if "INFORMATION_SCHEMA.COLUMNS" in statement:
                return self._reply(200, self._rows([[c["name"]] for c in self.columns], ["COLUMN_NAME"]))
            if self.submit_error:
                raise _http_error(req.full_url, self.submit_error[0], json.dumps(self.submit_error[1]).encode())
            return self._reply(202, {"statementHandle": HANDLE})
        assert url.path == f"/api/v2/statements/{HANDLE}"
        if url.query:
            index = int(url.query.removeprefix("partition="))
            if self.partition_error:
                raise _http_error(req.full_url, self.partition_error[0], json.dumps(self.partition_error[1]).encode())
            return self._reply(200, {"data": self.partitions[index]}, compress=self.gzip)
        if self.status_error:
            status, doc = self.status_error.pop(0)
            raise _http_error(req.full_url, status, json.dumps(doc).encode())
        if self.running:
            self.running -= 1
            return self._reply(202, {"statementHandle": HANDLE, "message": "in progress"})
        doc: dict[str, Any] = {"resultSetMetaData": self.meta(), "data": self.partitions[0] if self.partitions else []}
        if self.data_first:
            doc = {"data": doc["data"], "resultSetMetaData": doc["resultSetMetaData"]}
        return self._reply(200, doc, compress=self.gzip)

    def _rows(self, rows: list[list[Any]], names: list[str]) -> dict[str, Any]:
        return {
            "statementHandle": "01aa-lookup",
            "resultSetMetaData": {
                "numRows": len(rows),
                "rowType": [col(n) for n in names],
                "partitionInfo": [{"rowCount": len(rows)}],
            },
            "data": rows,
        }

    def statements(self) -> list[str]:
        return [json.loads(r.data)["statement"] for r in self.requests if r.get_method() == "POST"]

    def selects(self) -> list[str]:
        return [s for s in self.statements() if "INFORMATION_SCHEMA" not in s]


class Storage:
    def __init__(self) -> None:
        self.puts: list[tuple[str, bytes, dict[str, str]]] = []
        self.error: Any = None
        self.on_put: Any = None

    def open(self, req: Any, timeout: float = 0) -> _Response:
        assert req.get_method() == "PUT"
        if self.error:
            raise self.error(req.full_url)
        self.puts.append((req.full_url, bytes(req.data), dict(req.header_items())))
        if self.on_put:
            self.on_put()
        return _Response(201, b"")

    def names(self) -> list[str]:
        return [urllib.parse.urlsplit(u).path.rsplit("/", 1)[1] for u, _, _ in self.puts]

    def table(self, index: int = 0) -> pa.Table:
        return pq.read_table(io.BytesIO(self.puts[index][1]))


class World:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.monkeypatch = monkeypatch
        self.clock = Clock()
        self.storage = Storage()
        self.snowflake = Snowflake()
        monkeypatch.setattr(sf, "time", self.clock)
        monkeypatch.setattr(copy_table, "time", self.clock)
        monkeypatch.setattr(copy_table, "_SINK_OPENER", self.storage)
        self.install(self.snowflake)
        self.client = TestClient(main.app)

    def install(self, snowflake: Snowflake) -> Snowflake:
        self.snowflake = snowflake
        self.monkeypatch.setattr(connectors, "_OPENER", snowflake)
        return snowflake

    def post(self, cursor: Any = None, key: str | None = CALLER_KEY, **over: Any) -> Any:
        body = {
            "connection": CONN,
            "source": SOURCE,
            "sink": {"folderUrl": FOLDER, "sas": SAS},
            "cursor": cursor,
            **over,
        }
        return self.client.post("/copy", json=body, headers={"x-loom-caller": key} if key else {})

    def run(self, **over: Any) -> list[dict[str, Any]]:
        """Call until done, as the Console does."""
        answers: list[dict[str, Any]] = []
        cursor = None
        for _ in range(20):
            response = self.post(cursor, **over)
            assert response.status_code == 200, response.text
            answers.append(response.json())
            cursor = answers[-1]["cursor"]
            if answers[-1]["state"] == "done":
                return answers
        raise AssertionError("the copy never finished")

    def slow_uploads(self) -> None:
        """Each upload uses up the call, so one call writes one partition."""
        self.storage.on_put = lambda: self.clock.sleep(39.5)


@pytest.fixture
def world(monkeypatch: pytest.MonkeyPatch) -> World:
    return World(monkeypatch)


def _error(response: Any, code: str, status: int) -> str:
    # Red if the failure is reported as a success, or under another code.
    assert (response.status_code, response.json().get("code")) == (status, code), response.text
    assert response.json()["ok"] is False
    return response.json()["error"]


THREE = [[["a"], ["b"]], [["c"]], [["d"], ["e"], ["f"]]]


# ── the copy across calls ────────────────────────────────────────────────────


def test_one_call_writes_every_partition_when_there_is_time(world: World) -> None:
    world.install(Snowflake(THREE))
    (out,) = world.run()
    assert (out["state"], out["rows"], out["totalRows"], out["files"], out["cursor"]) == ("done", 6, 6, 3, None)
    assert world.storage.names() == ["part-00000.parquet", "part-00001.parquet", "part-00002.parquet"]
    got = [v for i in range(3) for v in world.storage.table(i).column("A").to_pylist()]
    # Red if a partition is skipped, repeated or reordered.
    assert got == ["a", "b", "c", "d", "e", "f"]


def test_a_copy_is_split_over_calls_and_reads_one_statement(world: World) -> None:
    world.install(Snowflake(THREE))
    world.slow_uploads()
    answers = world.run()
    # Red if a call starts a partition with no time left: fewer than 3 answers.
    assert [(a["state"], a["rows"], a["files"]) for a in answers] == [
        ("running", 2, 1),
        ("running", 3, 2),
        ("done", 6, 3),
    ]
    assert world.storage.names() == ["part-00000.parquet", "part-00001.parquet", "part-00002.parquet"]
    # Red if a later call submits the SELECT again: a second, different snapshot.
    assert world.snowflake.selects() == ['SELECT "A" FROM "DB"."S"."T"']
    assert len(world.snowflake.statements()) == 3


def test_the_select_is_asynchronous_with_an_hour_timeout(world: World) -> None:
    world.run()
    req = [r for r in world.snowflake.requests if r.get_method() == "POST"][-1]
    assert req.full_url.endswith("/api/v2/statements?async=true")
    sent = json.loads(req.data)
    # Red if the ordinary 50 s statement timeout is reused.
    assert (sent["timeout"], sent["parameters"]) == (3600, {"MULTI_STATEMENT_COUNT": "1"})


def test_a_repeated_call_writes_the_same_file(world: World) -> None:
    world.install(Snowflake(THREE))
    world.slow_uploads()
    cursor = world.post().json()["cursor"]
    first = world.post(cursor).json()
    again = world.post(cursor).json()
    # Red if the file name comes from anything but the partition number.
    assert world.storage.names() == ["part-00000.parquet", "part-00001.parquet", "part-00001.parquet"]
    assert world.storage.puts[1][1] == world.storage.puts[2][1]
    assert first == again


def test_a_statement_still_running_is_kept_not_cancelled(world: World) -> None:
    world.snowflake.running = 10_000
    out = world.post().json()
    assert (out["state"], out["rows"], out["totalRows"], out["files"]) == ("running", 0, None, 0)
    assert out["cursor"]["handle"] == HANDLE
    # The fake fails any cancel request; this is the positive half.
    assert not [r for r in world.snowflake.requests if r.full_url.endswith("/cancel")]
    # Red if the call runs past its 40 s budget.
    assert world.clock.now - 1000.0 <= 40
    assert world.storage.puts == []
    world.snowflake.running = 0
    assert world.post(out["cursor"]).json()["state"] == "done"
    assert len(world.snowflake.selects()) == 1


def test_a_partition_is_not_started_when_it_may_not_finish(world: World) -> None:
    sf_fake = world.install(Snowflake(THREE))
    sf_fake.sizes = [100, 100, 100 * 1024**2]
    world.storage.on_put = lambda: world.clock.sleep(10)
    first = world.post().json()
    # 20 s left; 100 MiB is expected to need 22 s. Red if size is ignored.
    assert (first["state"], first["files"]) == ("running", 2)
    assert world.post(first["cursor"]).json()["state"] == "done"


def test_a_429_while_polling_keeps_the_handle(world: World) -> None:
    world.snowflake.status_error = [(429, {"message": "slow down"})] * 1000
    out = world.post().json()
    # Red if the 429 becomes an error: the console would submit a second SELECT.
    assert (out["state"], out["cursor"]["handle"]) == ("running", HANDLE)


def test_a_429_on_a_partition_is_retryable(world: World) -> None:
    sf_fake = world.install(Snowflake(THREE))
    sf_fake.partition_error = (429, {"message": "slow down"})
    _error(world.post(), "rate_limited", 429)


def test_a_second_copy_at_once_is_turned_away(world: World) -> None:
    assert copy_table._SLOT.acquire(blocking=False)
    try:
        _error(world.post(), "rate_limited", 429)
        assert world.snowflake.requests == []
    finally:
        copy_table._SLOT.release()
    # Red if a finished or failed call keeps the slot.
    assert world.run()[-1]["state"] == "done"
    assert world.run()[-1]["state"] == "done"


def test_metadata_after_the_data_is_still_read(world: World) -> None:
    sf_fake = world.install(Snowflake(THREE))
    sf_fake.data_first = True
    assert world.run()[-1]["rows"] == 6


def test_a_response_larger_than_one_read_is_parsed_whole(world: World) -> None:
    rows = [[str(i), "é" * 50] for i in range(30_000)]
    world.install(Snowflake([rows, rows], [col("N", "fixed", precision=9, scale=0), col("T")]))
    world.monkeypatch.setattr(copy_table, "READ_CHUNK", 7)
    world.monkeypatch.setattr(copy_table, "BATCH_BYTES", 100_000)
    assert world.run()[-1]["rows"] == 60_000
    for index in (0, 1):
        table = world.storage.table(index)
        # Red if a value split across two reads is cut, or a batch is lost.
        assert table.column("N").to_pylist() == list(range(30_000))
        assert set(table.column("T").to_pylist()) == {"é" * 50}
        assert pq.ParquetFile(io.BytesIO(world.storage.puts[index][1])).num_row_groups > 1


class _ByteAtATime(io.BytesIO):
    def read(self, size: int | None = -1) -> bytes:
        return super().read(1)


def test_a_number_cut_by_a_read_is_read_whole() -> None:
    raw = '{"createdOn": 1597090533987, "data": [["é", null], []]}'.encode()
    body = copy_table._JsonBody(_ByteAtATime(raw), lambda: None)
    got = {key: list(body.items()) if key == "data" else body.value() for key in body.top_keys()}
    # Red if a value is accepted at the end of the buffer: createdOn would be 1.
    assert got == {"createdOn": 1597090533987, "data": [["é", None], []]}


# ── counts ───────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("partition", [0, 1])
def test_a_partition_with_fewer_rows_than_listed_is_not_written(world: World, partition: int) -> None:
    sf_fake = world.install(Snowflake(THREE))
    sf_fake.row_counts = [2, 1, 3]
    sf_fake.partitions = [list(p) for p in THREE]
    sf_fake.partitions[partition] = sf_fake.partitions[partition][:-1]
    sf_fake.row_count = "6"
    _error(world.post(), "row_count_mismatch", 502)
    # Red if the short file is uploaded before the count is checked.
    assert len(world.storage.puts) == partition


def test_partitions_that_do_not_add_up_to_the_count_are_refused(world: World) -> None:
    world.snowflake.num_rows = 2
    _error(world.post(), "row_count_mismatch", 502)
    assert world.storage.puts == []


def test_an_empty_table_writes_one_file_with_the_columns(world: World) -> None:
    columns = [col("A"), col("N", "fixed", precision=38, scale=2)]
    world.install(Snowflake([[]], columns, row_count="0"))
    (out,) = world.run()
    assert (out["state"], out["rows"], out["totalRows"], out["files"]) == ("done", 0, 0, 1)
    table = world.storage.table()
    # Red if no file is written, or the columns are lost.
    assert (table.num_rows, table.schema.names) == (0, ["A", "N"])
    assert table.schema.field("N").type == pa.decimal128(38, 2)


def test_an_empty_result_with_no_partition_list_still_writes_one_file(world: World) -> None:
    sf_fake = world.install(Snowflake([], row_count="0"))
    assert world.run()[-1]["files"] == 1
    assert sf_fake.meta()["partitionInfo"] == []
    assert world.storage.names() == ["part-00000.parquet"]


# ── limits ───────────────────────────────────────────────────────────────────


def test_a_table_over_the_row_limit_is_refused_before_any_select(world: World) -> None:
    world.snowflake.row_count = "10000001"
    message = _error(world.post(), "table_too_large", 413)
    for fact in ('"DB"."S"."T"', "10000001 rows", "2048 bytes", "10000000 rows"):
        assert fact in message
    # Red if the SELECT is sent first.
    assert world.snowflake.selects() == []
    assert len(world.snowflake.statements()) == 1


def test_a_table_at_the_row_limit_is_copied(world: World) -> None:
    world.snowflake.row_count = "10000000"
    assert world.run()[-1]["state"] == "done"


@pytest.mark.parametrize(
    ("rows", "sizes", "said"),
    [
        (10_000_001, [1, 1], "10000001 rows"),
        (None, [128 * 1024**2] * 33, "bytes uncompressed"),
        (None, [128 * 1024**2 + 1, 1], "one result partition"),
    ],
)
def test_a_result_over_a_limit_is_refused_before_writing(
    world: World, rows: int | None, sizes: list[int], said: str
) -> None:
    sf_fake = world.install(Snowflake([[["a"]] for _ in sizes], row_count="0"))
    sf_fake.row_count = None  # a view: INFORMATION_SCHEMA gives no count
    sf_fake.sizes = sizes
    if rows:
        sf_fake.row_counts = [rows - 1, 1]
    assert said in _error(world.post(), "table_too_large", 413)
    assert world.storage.puts == []


def test_a_partition_larger_than_it_said_is_refused_not_cut(world: World) -> None:
    world.install(Snowflake([[["x" * 4000]]]))
    world.monkeypatch.setattr(copy_table, "MAX_PARTITION_BYTES", 2000)
    world.monkeypatch.setattr(copy_table, "METADATA_ALLOWANCE", 500)
    world.monkeypatch.setattr(copy_table, "READ_CHUNK", 64)
    assert "Nothing was cut short" in _error(world.post(), "table_too_large", 413)
    assert world.storage.puts == []


def test_a_table_snowflake_does_not_list_is_not_found(world: World) -> None:
    world.snowflake.row_count = "absent"
    _error(world.post(), "not_found", 404)
    assert world.snowflake.selects() == []


def test_capabilities_state_the_limits(world: World) -> None:
    out = world.client.get("/capabilities", headers={"x-loom-caller": CALLER_KEY}).json()
    assert out["copy"] == {
        "maxRows": 10_000_000,
        "maxUncompressedBytes": 4 * 1024**3,
        "maxPartitionBytes": 128 * 1024**2,
    }


# ── what Snowflake can say ───────────────────────────────────────────────────


@pytest.mark.parametrize(
    "failure",
    [
        (404, {"message": "not here"}),
        (422, {"code": "000709", "message": "SQL execution error: Statement 01aa not found"}),
        (422, {"message": "The result for this statement has expired."}),
    ],
)
def test_an_expired_or_unknown_handle_says_so(world: World, failure: tuple[int, dict]) -> None:
    world.snowflake.running = 10_000
    cursor = world.post().json()["cursor"]
    world.snowflake.status_error = [failure]
    _error(world.post(cursor), "result_expired", 410)


def test_another_failure_of_the_statement_keeps_snowflakes_words(world: World) -> None:
    world.snowflake.status_error = [(422, {"code": "100038", "message": "Numeric value is not recognized"})]
    assert "Numeric value is not recognized" in _error(world.post(), "snowflake_error", 502)


@pytest.mark.parametrize("where", ["submit", "status"])
def test_a_column_gone_since_the_lookup_is_table_changed(world: World, where: str) -> None:
    failure = (422, {"code": "000904", "message": "SQL compilation error: invalid identifier 'A'"})
    if where == "submit":
        world.snowflake.submit_error = failure
    else:
        world.snowflake.status_error = [failure]
    assert "invalid identifier" in _error(world.post(), "table_changed", 409)


# ── types ────────────────────────────────────────────────────────────────────


def _one(world: World, meta: dict[str, Any], values: list[Any]) -> tuple[pa.DataType, list[Any], list[str]]:
    world.storage.puts.clear()
    world.install(Snowflake([[[v] for v in values]], [meta]))
    (out,) = world.run()
    column = world.storage.table().column(meta["name"])
    kind = column.type
    if pa.types.is_timestamp(kind) and kind.tz:
        # Read as wall-clock UTC: a zoned read needs tzdata, which Windows may lack.
        column = column.cast(pa.timestamp("us"))
    return kind, column.to_pylist(), out["notes"]


def test_fixed_numbers(world: World) -> None:
    kind, got, _ = _one(world, col("I", "fixed", precision=18, scale=0), ["999999999999999999", "-1", None])
    assert (kind, got) == (pa.int64(), [999999999999999999, -1, None])
    big = "9" * 38
    kind, got, _ = _one(world, col("B", "fixed", precision=38, scale=0), [big, None])
    # Red if precision 19+ is forced into int64, or goes through a float.
    assert (kind, got) == (pa.decimal128(38, 0), [Decimal(big), None])
    exact = "123456789012345678901234567.89012345678"
    kind, got, _ = _one(world, col("D", "fixed", precision=38, scale=11), [exact, "-0.00000000001", "1.5"])
    assert kind == pa.decimal128(38, 11)
    assert got == [Decimal(exact), Decimal("-0.00000000001"), Decimal("1.5")]


def test_real_boolean_date_binary_time_and_strings(world: World) -> None:
    kind, got, _ = _one(world, col("R", "real"), ["1.5", "NaN", "inf", "-inf", None])
    assert kind == pa.float64()
    assert got[0] == 1.5
    assert got[1] != got[1]
    assert got[2:] == [float("inf"), float("-inf"), None]
    kind, got, _ = _one(world, col("B", "boolean"), ["true", "false", "1", "0", None])
    assert (kind, got) == (pa.bool_(), [True, False, True, False, None])
    kind, got, _ = _one(world, col("D", "date"), ["0", "-1", "18262", None])
    assert (kind, got) == (pa.date32(), [date(1970, 1, 1), date(1969, 12, 31), date(2020, 1, 1), None])
    kind, got, _ = _one(world, col("X", "binary"), ["00FF10", "", None])
    assert (kind, got) == (pa.binary(), [b"\x00\xff\x10", b"", None])
    kind, got, notes = _one(world, col("C", "time"), ["82919.000000000", "0.000000001", None])
    assert (kind, got) == (pa.string(), ["23:01:59.000000000", "00:00:00.000000001", None])
    assert notes == []
    for name in ("text", "variant", "object", "array", "geography", "vector"):
        raw = '{"k": [1, null]}'
        kind, got, _ = _one(world, col("S", name), [raw, "", "naïve 😀", None])
        assert (kind, got) == (pa.string(), [raw, "", "naïve 😀", None])


def _naive(*parts: int) -> datetime:
    """A wall-clock time with no zone, as TIMESTAMP_NTZ reads back."""
    return datetime(*parts, tzinfo=timezone.utc).replace(tzinfo=None)


def test_timestamps_without_a_zone(world: World) -> None:
    values = ["0.000000000", "-0.500000000", "-1.000001000", "1616173619.123456000", "-62135596800.000000000", None]
    kind, got, notes = _one(world, col("N", "timestamp_ntz"), values)
    assert kind == pa.timestamp("us")
    assert got == [
        _naive(1970, 1, 1),
        # Red if the sign is applied to the seconds only, not the fraction.
        _naive(1969, 12, 31, 23, 59, 59, 500000),
        _naive(1969, 12, 31, 23, 59, 58, 999999),
        _naive(2021, 3, 19, 17, 6, 59, 123456),
        _naive(1, 1, 1),
        None,
    ]
    assert notes == []


def test_digits_below_a_microsecond_are_noted_once(world: World) -> None:
    values = ["1.000000001", "-1.000000001", "253402300799.999999000"]
    kind, got, notes = _one(world, col("L", "timestamp_ltz"), values)
    assert kind == pa.timestamp("us", tz="UTC")
    assert got == [
        _naive(1970, 1, 1, 0, 0, 1),
        # Floored, as a truncation of the instant: 23:59:58.999999, not :59.
        _naive(1969, 12, 31, 23, 59, 58, 999999),
        # Red if the value passes through a float: it rounds to the next second.
        _naive(9999, 12, 31, 23, 59, 59, 999999),
    ]
    assert notes == ["column L: digits below a microsecond were dropped"]


def test_a_time_zone_offset_is_noted_and_the_instant_kept(world: World) -> None:
    kind, got, notes = _one(world, col("Z", "timestamp_tz"), ["0.000000000 1500", None])
    assert (kind, got) == (pa.timestamp("us", tz="UTC"), [_naive(1970, 1, 1), None])
    assert notes == ["column Z: the time zone offset was not kept; values are UTC instants"]
    _, _, notes = _one(world, col("Z", "timestamp_tz"), ["0.000000000 1440"])
    assert notes == []


def test_notes_are_carried_across_calls(world: World) -> None:
    # Only the first partition loses anything, so the note must ride in the cursor.
    rows = [[["1.000000001"]], [["2.000000000"]]]
    world.install(Snowflake(rows, [col("N", "timestamp_ntz")]))
    world.slow_uploads()
    answers = world.run()
    assert answers[-1]["notes"] == ["column N: digits below a microsecond were dropped"]


@pytest.mark.parametrize(
    ("meta", "value"),
    [
        (col("V", "fixed", precision=9, scale=0), "12x-secret"),
        (col("V", "fixed", precision=38, scale=2), "NaN"),
        (col("V", "fixed", precision=38, scale=2), "1.234567"),
        (col("V", "fixed", precision=18, scale=0), "9" * 25),
        (col("V", "real"), "12x-secret"),
        (col("V", "boolean"), "maybe-secret"),
        (col("V", "date"), "2020-01-01"),
        (col("V", "binary"), "zz-secret"),
        (col("V", "timestamp_ntz"), "12x-secret"),
        (col("V", "timestamp_tz"), "1.000000000"),
        (col("V", "time"), "90000.000000000"),
        (col("V", "text"), 7),
    ],
)
def test_a_value_that_cannot_be_converted_names_the_column_only(world: World, meta: dict, value: Any) -> None:
    world.install(Snowflake([[[value]]], [meta]))
    message = _error(world.post(), "snowflake_error", 502)
    assert "Column V" in message
    assert str(value) not in message
    assert world.storage.puts == []


def test_a_short_row_is_refused(world: World) -> None:
    world.install(Snowflake([[["a"]]], [col("A"), col("B")]))
    _error(world.post(), "snowflake_error", 502)


def test_lower_case_and_quoted_names_are_exact(world: World) -> None:
    columns = [col("id"), col('say "hi"'), col("ID")]
    world.install(Snowflake([[["1", "2", "3"]]], columns))
    world.run(source={"database": "db", "schema": 'my "s"', "table": "orders"})
    # Red if a name is upper-cased or a quote is not doubled.
    assert world.snowflake.selects() == ['SELECT "id", "say ""hi""", "ID" FROM "db"."my ""s"""."orders"']
    lookups = [json.loads(r.data) for r in world.snowflake.requests if r.get_method() == "POST"][:2]
    for sent in lookups:
        assert '"db".INFORMATION_SCHEMA' in sent["statement"]
        assert [b["value"] for b in sent["bindings"].values()] == ['my "s"', "orders"]
    assert world.storage.table().schema.names == ["id", 'say "hi"', "ID"]


@pytest.mark.parametrize("source", [{}, {"database": "D", "schema": "S"}, {**SOURCE, "table": "a\nb"}])
def test_a_bad_source_name_is_refused(world: World, source: dict) -> None:
    _error(world.post(source=source), "invalid_params", 400)
    assert world.snowflake.requests == []


def test_a_password_connection_is_refused(world: World) -> None:
    _error(world.post(connection={"host": CONN["host"]}), "invalid_params", 400)


# ── the sink ─────────────────────────────────────────────────────────────────

_BASE = "https://fakeaccount.blob.core.windows.net"


@pytest.mark.parametrize(
    "folder",
    [
        "http://fakeaccount.blob.core.windows.net/bronze/migrations/a",
        f"{_BASE}.evil.example/bronze/migrations/a",
        "https://fakeaccount.blob.core.windows.net.evil.example/bronze/migrations/a",
        "https://fakeaccount.dfs.core.windows.net/bronze/migrations/a",
        "https://fakeaccount.blob.core.chinacloudapi.cn/bronze/migrations/a",
        "https://x.fakeaccount.blob.core.windows.net/bronze/migrations/a",
        "https://ab.blob.core.windows.net/bronze/migrations/a",
        f"https://{'a' * 25}.blob.core.windows.net/bronze/migrations/a",
        "https://Fake-account.blob.core.windows.net/bronze/migrations/a",
        "https://169.254.169.254/bronze/migrations/a",
        "https://user@fakeaccount.blob.core.windows.net/bronze/migrations/a",
        "https://evil.example@fakeaccount.blob.core.windows.net/bronze/migrations/a",
        f"{_BASE}:443/bronze/migrations/a",
        f"{_BASE}/bronze/migrations/a?x=1",
        f"{_BASE}/bronze/migrations/a#f",
        f"{_BASE}/bronze/migrations/../a",
        f"{_BASE}/bronze/migrations/a/..",
        f"{_BASE}/bronze/migrations/./a",
        f"{_BASE}/bronze/migrations/a..b",
        f"{_BASE}/bronze/migrations/%2e%2e/a",
        f"{_BASE}/bronze/migrations/a%2Fb",
        f"{_BASE}/bronze/migrations/a%5cb",
        f"{_BASE}/bronze/migrations/a%252Fb",
        f"{_BASE}/bronze/migrations/a%0d%0a",
        f"{_BASE}/bronze/migrations//a",
        f"{_BASE}/bronze/migrations/a/",
        f"{_BASE}/bronze/migrations",
        f"{_BASE}/bronze/other/a",
        f"{_BASE}/migrations/a",
        f"{_BASE}/bronze/migrations/a b",
        f"{_BASE}/bronze/migrations/a\\b",
        f"{_BASE}/bronze/migrations/a\n",
        None,
        7,
    ],
)
def test_an_invalid_folder_is_refused_before_anything(world: World, folder: Any) -> None:
    _error(world.post(sink={"folderUrl": folder, "sas": SAS}), "invalid_sink", 400)
    assert world.snowflake.requests == []
    assert world.storage.puts == []


@pytest.mark.parametrize(
    "sas",
    ["", f"?{SAS}", "sv=2021-08-06&sp=cw", "sig=", f"{SAS}#x", f"{SAS} x", f"{SAS}\r\nHost: evil", "xsig=a", None],
)
def test_an_invalid_sas_is_refused(world: World, sas: Any) -> None:
    _error(world.post(sink={"folderUrl": FOLDER, "sas": sas}), "invalid_sink", 400)
    assert world.snowflake.requests == []


@pytest.mark.parametrize(
    "folder",
    [
        FOLDER,
        "https://acct01.blob.core.usgovcloudapi.net/bronze/migrations/id/sales%20orders/run-1",
    ],
)
def test_both_clouds_are_accepted_and_the_put_is_a_block_blob(world: World, folder: str) -> None:
    world.run(sink={"folderUrl": folder, "sas": SAS})
    ((url, _, headers),) = world.storage.puts
    assert url == f"{folder}/part-00000.parquet?{SAS}"
    sent = {k.lower(): v for k, v in headers.items()}
    assert (sent["x-ms-blob-type"], sent["x-ms-version"]) == ("BlockBlob", "2021-08-06")
    # Red if the Snowflake bearer is sent to storage.
    assert "authorization" not in sent


class _Redirect(urllib.request.HTTPSHandler):
    def __init__(self) -> None:
        super().__init__()
        self.seen: list[str] = []

    def https_open(self, req: Any) -> Any:
        self.seen.append(req.full_url)
        headers = Message()
        headers["location"] = "https://evil.example/taken"
        response = urllib.response.addinfourl(io.BytesIO(b""), headers, req.full_url, 307)
        response.msg = "Temporary Redirect"
        return response


def test_a_redirect_from_storage_is_not_followed(world: World) -> None:
    handler = _Redirect()
    world.monkeypatch.setattr(copy_table, "_SINK_OPENER", copy_table._sink_opener(handler))
    _error(world.post(), "sink_rejected", 502)
    # Red if the opener follows it: a second URL, on another host. The stdlib
    # redirect handler also refuses a PUT, so adding that one alone stays green.
    assert [urllib.parse.urlsplit(u).hostname for u in handler.seen] == ["fakeaccount.blob.core.windows.net"]


def _storage_says(status: int, code: str = "AuthorizationPermissionMismatch", header: bool = True) -> Any:
    def make(url: str) -> Exception:
        body = f"<Error><Code>{code}</Code><Message>bad {url} sig={SIG_DECODED}</Message></Error>".encode()
        return _http_error(url, status, body, {"x-ms-error-code": code} if header else None)

    return make


@pytest.mark.parametrize("header", [True, False])
def test_a_403_is_sink_rejected_with_the_code_only(world: World, header: bool) -> None:
    world.storage.error = _storage_says(403, header=header)
    message = _error(world.post(), "sink_rejected", 502)
    assert "AuthorizationPermissionMismatch" in message
    assert "bad https" not in message


@pytest.mark.parametrize(
    "failure",
    [
        _storage_says(503, "ServerBusy"),
        _storage_says(500, "InternalError"),
        _storage_says(408, "OperationTimedOut"),
        lambda url: TimeoutError(f"timed out on {url}"),
        lambda url: urllib.error.URLError(f"no route to {url}"),
    ],
)
def test_a_storage_outage_is_sink_unreachable(world: World, failure: Any) -> None:
    world.storage.error = failure
    _error(world.post(), "sink_unreachable", 502)


def test_the_upload_error_itself_never_quotes_the_url(world: World) -> None:
    world.storage.error = _transport
    with pytest.raises(sf.SnowflakeError) as caught:
        copy_table.put_blob(f"{FOLDER}/part-00000.parquet?{SAS}", b"x", 5)
    # Red if urllib's text is quoted; the route's redaction is a second net.
    assert str(caught.value) == "The write to storage did not complete: OSError."
    assert caught.value.__suppress_context__


def test_a_201_is_required(world: World) -> None:
    world.monkeypatch.setattr(world.storage, "open", lambda *_args, **_kwargs: _Response(200, b""))
    _error(world.post(), "sink_rejected", 502)


# ── the cursor ───────────────────────────────────────────────────────────────


def _cursor_after_one(world: World) -> dict[str, Any]:
    world.install(Snowflake(THREE))
    world.slow_uploads()
    return world.post().json()["cursor"]


@pytest.mark.parametrize(
    "change",
    [
        {"v": 2},
        {"v": True},
        {"handle": "../../x"},
        {"handle": "01aa-other-handle"},
        {"handle": 5},
        {"next": -1},
        {"next": "1"},
        {"next": 2},
        {"rows": True},
        {"total": None},
        {"total": 10_000_001},
        {"files": 0},
        {"notes": "x"},
        {"notes": [1]},
        {"notes": ["x" * 601]},
        {"digest": "0" * 64},
        {"extra": 1},
    ],
)
def test_a_changed_cursor_is_refused(world: World, change: dict) -> None:
    cursor = {**_cursor_after_one(world), **change}
    before = len(world.snowflake.requests)
    _error(world.post(cursor), "invalid_cursor", 400)
    assert len(world.snowflake.requests) == before
    assert len(world.storage.puts) == 1


@pytest.mark.parametrize("change", [{"rows": 1}, {"total": 7}, {"next": 3, "files": 3}])
def test_a_cursor_that_disagrees_with_the_result_is_refused(world: World, change: dict) -> None:
    # The digest covers the names, folder and handle, so the counts are checked
    # against Snowflake's own metadata.
    cursor = {**_cursor_after_one(world), **change}
    _error(world.post(cursor), "invalid_cursor", 400)
    assert len(world.storage.puts) == 1


@pytest.mark.parametrize("handle", ["../../x", "a/cancel", "a?partition=1", "a" * 129])
def test_a_handle_that_is_not_one_is_refused_even_with_a_matching_digest(world: World, handle: str) -> None:
    digest = copy_table._digest(("DB", "S", "T"), FOLDER, handle)
    cursor = copy_table.Cursor(handle).to_json(digest)
    _error(world.post(cursor), "invalid_cursor", 400)
    assert world.snowflake.requests == []


def test_a_missing_cursor_field_is_refused(world: World) -> None:
    cursor = _cursor_after_one(world)
    del cursor["notes"]
    _error(world.post(cursor), "invalid_cursor", 400)


@pytest.mark.parametrize(
    "over",
    [
        {"source": {**SOURCE, "table": "U"}},
        {"source": {**SOURCE, "schema": "s"}},
        {"sink": {"folderUrl": f"{FOLDER}2", "sas": SAS}},
    ],
)
def test_a_cursor_for_another_table_or_folder_is_refused(world: World, over: dict) -> None:
    cursor = _cursor_after_one(world)
    _error(world.post(cursor, **over), "invalid_cursor", 400)
    assert len(world.storage.puts) == 1


# ── the caller and the secrets ───────────────────────────────────────────────


@pytest.mark.parametrize("key", [None, "unit-test-wrong-value"])
def test_a_call_without_the_caller_key_does_nothing(world: World, key: str | None) -> None:
    response = world.post(key=key)
    assert (response.status_code, response.json()["code"]) == (401, "caller_not_verified")
    assert world.snowflake.requests == []


_SECRETS = (TOKEN, SAS, SIG, SIG_DECODED, SIG.lower(), urllib.parse.quote(SAS, safe=""))
_ECHO = " ".join(_SECRETS)


def _echo_snowflake(world: World, where: str) -> None:
    failure = (500, {"message": f"echo {_ECHO}"})
    if where == "submit":
        world.snowflake.submit_error = failure
    elif where == "status":
        world.snowflake.status_error = [failure]
    else:
        world.install(Snowflake(THREE)).partition_error = failure


def _unexpected(url: str) -> Exception:
    return RuntimeError(f"surprise {url} {_ECHO}")


def _transport(url: str) -> Exception:
    return OSError(f"broke {url} {_ECHO}")


@pytest.mark.parametrize(
    "arrange",
    [
        lambda w: _echo_snowflake(w, "submit"),
        lambda w: _echo_snowflake(w, "status"),
        lambda w: _echo_snowflake(w, "partition"),
        lambda w: setattr(w.storage, "error", _storage_says(403)),
        lambda w: setattr(w.storage, "error", _storage_says(503)),
        lambda w: setattr(w.storage, "error", _transport),
        lambda w: setattr(w.storage, "error", _unexpected),
    ],
    ids=["submit", "status", "partition", "403", "503", "transport", "unexpected"],
)
def test_no_secret_reaches_a_response_or_a_log(world: World, arrange: Any, caplog: pytest.LogCaptureFixture) -> None:
    arrange(world)
    with caplog.at_level(logging.DEBUG):
        response = world.post()
    assert response.status_code >= 400
    for secret in _SECRETS:
        assert secret not in response.text
        assert secret not in caplog.text


def test_an_unexpected_failure_logs_the_class_only(world: World, caplog: pytest.LogCaptureFixture) -> None:
    world.storage.error = _unexpected
    with caplog.at_level(logging.DEBUG):
        _error(world.post(), "reader_error", 500)
    # Red if the log line is dropped: absence of secrets alone would pass.
    assert "copy failed: RuntimeError" in caplog.text
    assert "surprise" not in caplog.text


def test_an_echo_is_blanked_in_every_spelling(world: World) -> None:
    _echo_snowflake(world, "status")
    message = _error(world.post(), "snowflake_error", 502)
    assert message.count("[redacted]") >= len(_SECRETS)
    forms = set(redact_mod.secret_forms({"sig": SIG}).values())
    assert {SIG, SIG_DECODED, SIG.lower()} <= forms
