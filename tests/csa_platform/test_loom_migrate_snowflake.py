"""apps/loom-migrate/app/snowflake.py — the Snowflake SQL REST reader.

Snowflake is faked at the HTTP seam (the opener's ``open``), so the real client,
guard and operations run. Every request the code would send is recorded.
"""

from __future__ import annotations

import gzip
import http.server
import importlib
import importlib.util
import io
import json
import sys
import threading
import urllib.error
from email.message import Message
from pathlib import Path
from typing import Any

import pytest

_APP = Path(__file__).resolve().parents[2] / "apps" / "loom-migrate" / "app"
_PKG = "loom_migrate_app"


def _load_package() -> None:
    spec = importlib.util.spec_from_file_location(_PKG, _APP / "__init__.py", submodule_search_locations=[str(_APP)])
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[_PKG] = module
    spec.loader.exec_module(module)


_load_package()
connectors = importlib.import_module(f"{_PKG}.connectors")
sf = importlib.import_module(f"{_PKG}.snowflake")

TOKEN = "unit-test-bearer-value"
CONN = {"host": "https://myorg-acct.snowflakecomputing.com", "token": TOKEN, "tokenType": "KEYPAIR_JWT"}


class _Response(io.BytesIO):
    def __init__(self, status: int, body: bytes) -> None:
        super().__init__(body)
        self.status = status


class FakeSnowflake:
    """Replays queued replies. A reply is (status, dict | bytes)."""

    def __init__(self, *replies: tuple[int, Any]) -> None:
        self.replies = list(replies)
        self.requests: list[Any] = []

    def open(self, req: Any, timeout: float = 0) -> _Response:
        self.requests.append(req)
        assert self.replies, f"unexpected request {req.get_method()} {req.full_url}"
        status, body = self.replies.pop(0)
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "error", Message(), io.BytesIO(raw))
        return _Response(status, raw)

    def sent(self, index: int = 0) -> dict[str, Any]:
        return json.loads(self.requests[index].data)


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> Any:
    def install(*replies: tuple[int, Any]) -> FakeSnowflake:
        seam = FakeSnowflake(*replies)
        monkeypatch.setattr(connectors, "_OPENER", seam)
        monkeypatch.setattr(sf.time, "sleep", lambda _s: None)
        return seam

    return install


def result(
    rows: list[list[Any]], total: int | None = None, parts: list[int] | None = None, names: Any = ("A",)
) -> dict:
    return {
        "statementHandle": "01ab-handle",
        "resultSetMetaData": {
            "numRows": len(rows) if total is None else total,
            "rowType": [{"name": n, "type": "text"} for n in names],
            "partitionInfo": [{"rowCount": c} for c in (parts or [len(rows)])],
        },
        "data": rows,
    }


def run(op: str, params: dict | None = None, conn: dict | None = None) -> dict:
    return sf.run_operation(op, conn or CONN, params or {})


# ── running, partitions, caps ────────────────────────────────────────────────


def test_202_is_polled_until_the_result_arrives(fake: Any) -> None:
    running = {"statementHandle": "01ab-handle", "message": "in progress"}
    seam = fake((202, running), (202, running), (200, result([["x"]])))
    out = run("databases")
    # Red if 202 is read as a result: rows would be absent or [].
    assert out["data"]["rows"] == [["x"]]
    assert [r.get_method() for r in seam.requests] == ["POST", "GET", "GET"]
    assert seam.requests[1].full_url.endswith("/api/v2/statements/01ab-handle")


def test_still_running_at_the_deadline_is_an_error_not_an_empty_result(fake: Any) -> None:
    seam = fake((202, {"statementHandle": "01ab-handle"}), (200, {"message": "cancelled"}))
    client = sf.Client(CONN, deadline_seconds=1.0)
    client._remaining = lambda: 1.0 if not seam.requests else 0.0  # type: ignore[method-assign]
    # Red if the deadline returns rows=[] instead of raising.
    with pytest.raises(sf.SnowflakeError, match="still running") as caught:
        client.execute("SHOW DATABASES")
    assert caught.value.status == 504
    assert seam.requests[-1].full_url.endswith("/01ab-handle/cancel")


def test_the_second_partition_is_read_and_gunzipped(fake: Any) -> None:
    second = gzip.compress(json.dumps({"data": [["b"]]}).encode())
    seam = fake((200, result([["a"]], total=2, parts=[1, 1])), (200, second))
    out = run("databases")
    # Red if only partition 0 is read: rows would be [["a"]].
    assert out["data"]["rows"] == [["a"], ["b"]]
    assert out["truncated"] is False
    assert seam.requests[1].full_url.endswith("/api/v2/statements/01ab-handle?partition=1")


def test_a_row_cap_says_truncated_and_why(fake: Any) -> None:
    fake((200, result([["a"], ["b"]], total=5, parts=[2, 3])))
    out = run("query", {"sql": "SELECT 1", "maxRows": 2})
    # Red if the cap is silent: truncated False, or no cappedBy.
    assert (out["truncated"], out["cappedBy"], out["data"]["rows"]) == (True, "maxRows", [["a"], ["b"]])


def test_a_partition_cap_says_truncated(fake: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sf, "MAX_PARTITIONS", 1)
    fake((200, result([["a"]], total=2, parts=[1, 1])))
    out = run("databases")
    assert (out["truncated"], out["cappedBy"]) == (True, "maxPartitions")


def test_rows_snowflake_counted_but_did_not_send_are_an_error(fake: Any) -> None:
    fake((200, result([], total=3)))
    # Red if an unread result is returned as an empty success.
    with pytest.raises(sf.SnowflakeError, match="reported 3 rows but 0 were read"):
        run("databases")


def test_a_failed_statement_surfaces_snowflakes_words(fake: Any) -> None:
    failure = {"code": "002003", "sqlState": "02000", "message": "Database 'NOPE' does not exist"}
    fake((422, failure))
    with pytest.raises(sf.SnowflakeError) as caught:
        run("schemas", {"database": "NOPE"})
    # Red if the 422 becomes an empty list, or the message is replaced by a guess.
    for fact in ("HTTP 422", "002003", "02000", "Database 'NOPE' does not exist"):
        assert fact in str(caught.value)


def test_an_echoed_token_is_redacted(fake: Any) -> None:
    fake((401, {"message": f"bad header Bearer {TOKEN}"}))
    with pytest.raises(sf.SnowflakeError) as caught:
        run("databases")
    assert TOKEN not in str(caught.value)
    assert "[redacted]" in str(caught.value)


def test_one_refused_view_does_not_hide_the_others(fake: Any) -> None:
    fake((200, result([["m"]])), (422, {"message": "Unsupported feature ROW ACCESS POLICY"}), (200, result([["r"]])))
    sections = run("policies")["data"]["sections"]
    assert sections["maskingPolicies"]["rows"] == [["m"]]
    assert "Unsupported feature ROW ACCESS POLICY" in sections["rowAccessPolicies"]["error"]
    # Red if a failed section carries rows at all (an empty success).
    assert "rows" not in sections["rowAccessPolicies"]


def test_all_sections_failing_is_not_ok(fake: Any) -> None:
    fake((422, {"message": "not authorized"}))
    out = run("accessHistory")
    assert out["ok"] is False
    assert "not authorized" in out["error"]


def test_tables_retries_without_is_iceberg_only_when_snowflake_names_it(fake: Any) -> None:
    seam = fake((422, {"message": "invalid identifier 'IS_ICEBERG'"}), (200, result([["s", "t"]])))
    assert run("tables", {"database": "D"})["data"]["icebergKnown"] is False
    assert "IS_ICEBERG" not in seam.sent(1)["statement"]
    fake((422, {"message": "warehouse is suspended"}))
    # Red if any failure triggers the retry (the fake has no second reply).
    with pytest.raises(sf.SnowflakeError, match="warehouse is suspended"):
        run("tables", {"database": "D"})


def test_describe_binds_values_and_quotes_identifiers(fake: Any) -> None:
    seam = fake((200, result([["ID"]])))
    run("describe", {"database": 'we"ird', "schema": "S", "table": "t'; DROP TABLE x"})
    sent = seam.sent()
    # Red if the quote is not doubled, or the table name reaches the SQL text.
    assert '"we""ird".INFORMATION_SCHEMA.COLUMNS' in sent["statement"]
    assert "DROP" not in sent["statement"]
    assert sent["bindings"]["2"] == {"type": "TEXT", "value": "t'; DROP TABLE x"}
    assert sent["parameters"] == {"MULTI_STATEMENT_COUNT": "1"}
    assert seam.requests[0].get_header("X-snowflake-authorization-token-type") == "KEYPAIR_JWT"


def test_routines_report_argument_types_for_get_ddl(fake: Any) -> None:
    row = ["S", "P", "(A NUMBER(38,0), B VARCHAR)", "VARCHAR", "SQL"]
    seam = fake((200, result([row])), (200, result([])), (200, result([["create ..."]])))
    procedures = run("routines", {"database": "D"})["data"]["sections"]["procedures"]
    assert procedures["rows"][0][-1] == ["NUMBER(38,0)", "VARCHAR"]
    run(
        "definition",
        {"objectType": "PROCEDURE", "database": "D", "schema": "S", "name": "P", "argTypes": procedures["rows"][0][-1]},
    )
    assert seam.sent(2)["bindings"]["2"]["value"] == '"D"."S"."P"(NUMBER(38,0), VARCHAR)'


# ── the read-only guard ──────────────────────────────────────────────────────

REFUSED = [
    "DROP TABLE x",
    "SELECT 1; DROP TABLE x",
    "SELECT 1 -- ok\n; DROP TABLE x",
    "SELECT 1 /* ; */ ; DELETE FROM x",
    "SELECT ';' ; DROP TABLE x",
    "SELECT 'a\\'; x' ; DROP TABLE y",
    "SELECT a$$ ; DROP TABLE x; --$$",
    'SELECT "a""b" ; DROP TABLE x',
    "/* SELECT */ DROP TABLE x",
    "-- SELECT\nINSERT INTO x VALUES (1)",
    "SELECT 'unterminated",
    "SELECT 1 /* open",
    "SHOW TABLES ->> DROP TABLE x",
    "SELECT SYSTEM$CANCEL_ALL_QUERIES(1)",
    'SELECT "SYSTEM$WAIT"(5)',
    "SELECT IDENTIFIER('SYSTEM$WAIT')(5)",
    "SELECT seq.NEXTVAL",
    "WITH p AS PROCEDURE () RETURNS INT LANGUAGE SQL AS $$ BEGIN END $$ CALL p()",
    "CALL p()",
    "SELECTX",
    "",
    # IDENTIFIER(): Snowflake decodes each of these escapes to `$`.
    "SELECT IDENTIFIER('SYSTEM\\x24CANCEL_ALL_QUERIES')(1)",
    "SELECT IDENTIFIER('SYSTEM\\u0024CANCEL_ALL_QUERIES')(1)",
    "SELECT IDENTIFIER('SYSTEM\\044CANCEL_ALL_QUERIES')(1)",
    "select identifier ('f')(1)",
    "SELECT Identifier /* c */ ('f')(1)",
    "SELECT IDENTIFIER\r\n-- c\r\n('f')(1)",
    "SELECT IDENTIFIER($v)(1)",
    # Text Snowflake may split differently from the guard.
    "SELECT 1 -- x\r, 2",
    "SELECT 1 -- x\r",
    "SELECT\r1",
    "SELECT 1 /* a\rb */",
    'SELECT "a\rb" FROM t',
    "SELECT 1 /* a /* b */ , 2",
    "SELECT a$$x$$",
    "SELECT 1$$x$$",
    "SELECT $1 FROM @stage//path",
    "SELECT $1 FROM @db.s.stage/dir//f",
    'SELECT $1 FROM @"my stage"//path',
    "SELECT $1 FROM @~//path",
    "SELECT $1 FROM @stage/*.csv */",
    "SELECT $1 FROM @stage/a--b",
    "SELECT $1 FROM @stage/a'b'",
    # WITH: writes stay refused, and so does this harmless read (see the README).
    "WITH a AS (SELECT 1) SELECT delete FROM a",
    "WITH a AS (SELECT 1) DELETE FROM x",
    "WITH a AS (SELECT 1) UPDATE x SET y = 1",
    "WITH a AS (SELECT 1) INSERT INTO x SELECT * FROM a",
    "WITH a AS (SELECT 1) MERGE INTO x USING a ON 1 = 1 WHEN MATCHED THEN DELETE",
]

ALLOWED = [
    "SELECT 'drop table'",
    "select $$ ; DROP TABLE x $$",
    "  -- note\n SELECT 1;",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "SHOW TABLES",
    "DESC TABLE x",
    'SELECT "delete; me" FROM t',
    "SELECT 'SYSTEM$WAIT'",
    # Neighbours of the IDENTIFIER refusals: the word, but not as the keyword.
    "SELECT 'IDENTIFIER(x)'",
    'SELECT "identifier" FROM t',
    "SELECT my_identifier, identifier_2 FROM t",
    "SELECT 1 -- IDENTIFIER('f')",
    # A column with that name: fails if the bare word is refused.
    "SELECT identifier FROM t",
    "SELECT t.identifier, (t.identifier) FROM t",
    # Neighbours of the lexer refusals.
    "SELECT 1 -- note\r\n, 2\r\n",
    "SELECT 'a\rb'",
    "SELECT $$a\rb /* /* $$",
    "SELECT 1 /* a\r\nb */ /* c */",
    "SELECT $$x$$, f($$y$$)",
    "SELECT a$b FROM t",
    "SELECT $1 FROM @stage/path // note",
    "SELECT $1 FROM @stage/path -- note",
    "SELECT $1 FROM '@stage//path'",
    'SELECT $1 FROM @"my//stage"/path',
    "SELECT 1//note",
    'WITH a AS (SELECT 1 AS "delete") SELECT "delete", \'update\' FROM a',
]


@pytest.mark.parametrize("sql", REFUSED)
def test_a_refused_statement_makes_no_network_call(fake: Any, sql: str) -> None:
    seam = fake()
    with pytest.raises(sf.SnowflakeError) as caught:
        run("query", {"sql": sql})
    assert caught.value.code == "refused_statement"
    # Red if the guard runs after the request is sent, or lets this through.
    assert seam.requests == []


@pytest.mark.parametrize("sql", ALLOWED)
def test_a_read_statement_is_sent_unchanged(fake: Any, sql: str) -> None:
    seam = fake((200, result([["1"]])))
    run("query", {"sql": sql})
    assert seam.sent()["statement"] == sql


# ── slow statements, throttling, SHOW behind a comment ───────────────────────

RUNNING = {"statementHandle": "01ab-handle"}
THROTTLED = {"message": "too many requests"}


def test_a_statement_is_submitted_async(fake: Any) -> None:
    seam = fake((202, RUNNING), (200, result([["x"]])))
    assert run("query", {"sql": "SELECT 1"})["data"]["rows"] == [["x"]]
    # Red if async=true is dropped: Snowflake then holds the POST past the HTTP timeout.
    assert seam.requests[0].full_url.endswith("/api/v2/statements?async=true")


def test_a_429_while_polling_is_retried(fake: Any) -> None:
    seam = fake((202, RUNNING), (429, THROTTLED), (429, THROTTLED), (200, result([["x"]])))
    # Red if the first 429 raises.
    assert run("databases")["data"]["rows"] == [["x"]]
    assert [r.get_method() for r in seam.requests] == ["POST", "GET", "GET", "GET"]


def test_a_429_that_outlasts_the_budget_says_so(fake: Any) -> None:
    seam = fake((202, RUNNING), (429, THROTTLED), (200, {"message": "cancelled"}))
    client = sf.Client(CONN)
    client._remaining = lambda: 1.0 if len(seam.requests) < 2 else 0.0  # type: ignore[method-assign]
    with pytest.raises(sf.SnowflakeError, match="HTTP 429") as caught:
        client.execute("SHOW DATABASES")
    # Red if it is reported as "still running" (not established) or as empty rows.
    assert (caught.value.status, caught.value.code) == (429, "rate_limited")
    assert "still running" not in str(caught.value)
    assert seam.requests[-1].full_url.endswith("/01ab-handle/cancel")


def test_another_error_while_polling_is_not_retried(fake: Any) -> None:
    seam = fake((202, RUNNING), (422, {"message": "bad column"}))
    # Red if every error is retried: the fake has no third reply.
    with pytest.raises(sf.SnowflakeError, match="bad column"):
        run("databases")
    assert len(seam.requests) == 2


@pytest.mark.parametrize(
    ("sql", "capped"),
    [
        ("SHOW TABLES", "showLimit"),
        ("-- c\nSHOW TABLES", "showLimit"),
        ("/* c */ show tables", "showLimit"),
        ("// c\r\nSHOW TABLES", "showLimit"),
        ("-- SHOW\nSELECT 1", None),
    ],
)
def test_a_comment_does_not_skip_the_show_limit(
    fake: Any, monkeypatch: pytest.MonkeyPatch, sql: str, capped: str | None
) -> None:
    monkeypatch.setattr(sf, "SHOW_LIMIT", 1)
    fake((200, result([["a"]])))
    # Red if the first four raw characters decide, or if every statement is capped.
    assert run("query", {"sql": sql}).get("cappedBy") == capped


# ── where the token may go───────────────────────────────────────────────────


@pytest.mark.parametrize(
    "host",
    [
        "evil-snowflakecomputing.com",
        "https://evil-snowflakecomputing.com",
        "x.snowflakecomputing.com.evil.com",
        "https://snowflakecomputing.com",
        "https://user@x.snowflakecomputing.com",
        "https://x.snowflakecomputing.com@evil.com",
        "https://evil.com\\@x.snowflakecomputing.com",
        "https://x.snowflakecomputing.com:8443",
        "http://x.snowflakecomputing.com",
        "https://evil.com/x.snowflakecomputing.com",
        "https://evil.com?.snowflakecomputing.com",
        "https://x.snowflakecomputing.com.",
        "https://.snowflakecomputing.com",
    ],
)
@pytest.mark.parametrize("path", ["browse", "enumerate"])
def test_a_lookalike_host_gets_no_token(fake: Any, host: str, path: str) -> None:
    seam = fake()
    conn = {"host": host, "token": TOKEN, "catalog": "D"}
    with pytest.raises(connectors.ConnectorError):
        run("databases", conn=conn) if path == "browse" else connectors.enumerate_snowflake(conn)
    # Red if any request, which would carry the bearer, is sent.
    assert seam.requests == []


@pytest.mark.parametrize(
    "host", ["org-acct_1.snowflakecomputing.com", "https://XY1.us-gov-west-1.aws.snowflakecomputing.com/"]
)
def test_a_real_account_host_is_accepted(host: str) -> None:
    assert sf.snowflake_base(host).endswith(".snowflakecomputing.com")


def test_a_token_with_a_newline_is_refused_without_quoting_it(fake: Any) -> None:
    seam = fake()
    with pytest.raises(sf.SnowflakeError) as caught:
        run("databases", conn={**CONN, "token": "abcd\r\nefgh"})
    assert "abcd" not in str(caught.value)
    assert seam.requests == []


# ── the /enumerate contract ──────────────────────────────────────────────────


def test_enumerate_reads_every_partition(fake: Any) -> None:
    fake(
        (202, {"statementHandle": "01ab-handle"}),
        (200, result([["s", "t", "BASE TABLE"]], total=2, parts=[1, 1])),
        (200, {"data": [["s", "v", "VIEW"]]}),
        (200, result([["s", "v", "NO", "CREATE VIEW v AS SELECT 1"]])),
    )
    inventory = connectors.enumerate_snowflake({**CONN, "catalog": "D"}).to_json()
    # Red on the old connector: 202 gave [] and partition 1 was dropped.
    assert [(o["name"], o["kind"]) for o in inventory["objects"]] == [("t", "relational-table"), ("v", "sql-view")]


def test_enumerate_refuses_to_return_a_partial_inventory(fake: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sf, "ENUMERATE_MAX_ROWS", 1)
    fake((200, result([["s", "t", "TABLE"]], total=2, parts=[1, 1])))
    with pytest.raises(connectors.ConnectorError, match="cut off"):
        connectors.enumerate_snowflake({**CONN, "catalog": "D"})


# ── view definitions ─────────────────────────────────────────────────────────


def _views(*names: str) -> tuple[int, Any]:
    return (200, result([["s", n, "VIEW"] for n in names]))


def _enumerate() -> dict[str, Any]:
    return connectors.enumerate_snowflake({**CONN, "catalog": 'my"db'}).to_json()


def _meta(inventory: dict[str, Any]) -> dict[str, Any]:
    return {o["name"]: o.get("meta") for o in inventory["objects"]}


def test_definitions_are_read_in_one_statement_across_partitions(fake: Any) -> None:
    seam = fake(
        _views("a", "b"),
        (200, result([["s", "a", "NO", "CREATE VIEW a AS SELECT 1"]], total=2, parts=[1, 1])),
        (200, {"data": [["s", "b", "NO", "CREATE VIEW b AS SELECT 2"]]}),
    )
    inventory = _enumerate()
    # Red if partition 1 is dropped: "b" would carry ddlMissing instead.
    assert _meta(inventory) == {"a": {"ddl": "CREATE VIEW a AS SELECT 1"}, "b": {"ddl": "CREATE VIEW b AS SELECT 2"}}
    assert "notes" not in inventory
    # Red on one call per view: three requests, and only one of them names VIEWS.
    assert len(seam.requests) == 3
    assert '"my""db".INFORMATION_SCHEMA.VIEWS' in seam.sent(1)["statement"]


def test_a_null_definition_says_why_and_is_never_empty_text(fake: Any) -> None:
    rows = [["s", "nul", "NO", None], ["s", "blank", "NO", "  "], ["s", "sec", "YES", None]]
    rows.append(["s", "mine", "YES", "CREATE SECURE VIEW mine AS SELECT 1"])
    fake(_views("nul", "blank", "sec", "mine", "gone"), (200, result(rows)))
    meta = _meta(_enumerate())
    # Red if NULL becomes "": a "ddl" key would appear.
    for name in ("nul", "blank", "sec", "gone"):
        assert "ddl" not in meta[name]
        assert meta[name]["ddlMissing"]
    assert "secure view" in meta["sec"]["ddlMissing"]
    assert meta["sec"]["secure"] is True
    assert "secure" not in meta["nul"]["ddlMissing"]
    assert "listed no row" in meta["gone"]["ddlMissing"]
    # A readable secure view keeps the flag, so the Console cannot call it safe.
    assert meta["mine"] == {"ddl": "CREATE SECURE VIEW mine AS SELECT 1", "secure": True}


def test_a_refused_definition_read_keeps_the_inventory(fake: Any) -> None:
    fake(_views("v"), (422, {"message": f"Insufficient privileges for {TOKEN}", "code": "003001"}))
    inventory = _enumerate()
    assert [o["name"] for o in inventory["objects"]] == ["v"]
    assert "Insufficient privileges" in _meta(inventory)["v"]["ddlMissing"]
    assert "read of INFORMATION_SCHEMA.VIEWS failed" in inventory["notes"][0]
    assert TOKEN not in json.dumps(inventory)


def test_the_view_cap_is_reported(fake: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sf, "DEFINITION_MAX_VIEWS", 1)
    fake(_views("a", "b"), (200, result([["s", "a", "NO", "SELECT 1"]], total=2, parts=[1, 1])))
    inventory = _enumerate()
    # Red if the cap is silent: no "notes", and "b" blamed on a missing row.
    assert "maxRows" in inventory["notes"][0]
    assert "maxRows" in _meta(inventory)["b"]["ddlMissing"]


def test_the_size_caps_are_reported(fake: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sf, "DEFINITION_MAX_CHARS", 10)
    monkeypatch.setattr(sf, "DEFINITIONS_MAX_TOTAL_CHARS", 12)
    rows = [["s", "long", "NO", "x" * 11], ["s", "a", "NO", "y" * 8], ["s", "b", "NO", "z" * 8]]
    fake(_views("long", "a", "b"), (200, result(rows)))
    inventory = _enumerate()
    meta = _meta(inventory)
    assert "longer than 10" in meta["long"]["ddlMissing"]
    assert meta["a"] == {"ddl": "y" * 8}
    assert "at most 12" in meta["b"]["ddlMissing"]
    assert "12 characters" in inventory["notes"][0]


def test_an_estate_with_no_views_reads_no_definitions(fake: Any) -> None:
    seam = fake((200, result([["s", "t", "BASE TABLE"]])))
    assert _meta(_enumerate()) == {"t": None}
    assert len(seam.requests) == 1


# ── over HTTP ────────────────────────────────────────────────────────────────


def test_the_route_needs_the_caller_key_and_never_echoes_the_token(fake: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    testclient = pytest.importorskip("fastapi.testclient")
    monkeypatch.setenv("LOOM_CALLER_KEY", "key")
    sys.modules.pop(f"{_PKG}.main", None)
    main = importlib.import_module(f"{_PKG}.main")
    client = testclient.TestClient(main.app)
    seam = fake((200, result([["x"]])))
    body = {"op": "databases", "connection": CONN}
    assert client.post("/snowflake", json=body).status_code == 401
    assert seam.requests == []
    headers = {"x-loom-caller": "key"}
    assert client.post("/snowflake", json=body, headers=headers).json()["data"]["rows"] == [["x"]]
    bad = client.post("/snowflake", json={"op": "databases", "connection": TOKEN}, headers=headers)
    assert bad.status_code == 422
    assert TOKEN not in bad.text


# ── the real opener, over a real socket ──────────────────────────────────────


def test_202_gzip_and_422_through_the_real_opener() -> None:
    replies: list[tuple[int, bytes, dict[str, str]]] = [
        (202, json.dumps({"statementHandle": "01ab-handle"}).encode(), {}),
        (200, json.dumps(result([["a"]], total=2, parts=[1, 1])).encode(), {}),
        (200, gzip.compress(json.dumps({"data": [["b"]]}).encode()), {"Content-Encoding": "gzip"}),
        (422, json.dumps({"message": "real socket refusal"}).encode(), {}),
    ]

    class Handler(http.server.BaseHTTPRequestHandler):
        def _reply(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            status, body, headers = replies.pop(0)
            self.send_response(status)
            for key, value in {**headers, "Content-Length": str(len(body))}.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        do_GET = _reply  # noqa: N815
        do_POST = _reply  # noqa: N815

        def log_message(self, *_args: object) -> None:
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        client = sf.Client(CONN)
        # Only the base is swapped: the host rule would not let a test use http.
        client.base = f"http://127.0.0.1:{server.server_address[1]}"
        # Red if urllib turns the 202 into an error, or the partition stays gzipped.
        assert client.execute("SHOW DATABASES").rows == [["a"], ["b"]]
        with pytest.raises(sf.SnowflakeError, match="real socket refusal"):
            client.execute("SHOW DATABASES")
    finally:
        server.shutdown()
        server.server_close()


def test_enumerate_does_not_log_the_text_of_an_unexpected_error(monkeypatch, caplog) -> None:
    """Red if the log carries the exception text or a traceback, which can quote data."""
    marker = "SSN-987-65-4320"

    def boom(_connection: dict) -> None:
        raise RuntimeError(f"bad row {marker}")

    pytest.importorskip("fastapi")
    main = importlib.import_module(f"{_PKG}.main")
    monkeypatch.setitem(main.CONNECTORS, "snowflake", boom)
    with caplog.at_level("DEBUG"):
        response = main.enumerate_estate(main.EnumerateRequest(sourceType="snowflake", connection={}))
    assert response.status_code == 502
    assert marker in response.body.decode()  # the caller still gets the reason
    assert "RuntimeError" in caplog.text
    assert marker not in caplog.text
