"""A query reads the lake and attached catalogs, never this container's files or the network."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("duckdb", reason="tests/loom_duckdb needs the `serving` extra")
pytest.importorskip("pyarrow", reason="tests/loom_duckdb needs the `serving` extra")

from .conftest import load

engine = load("engine")
sqlguard = load("sqlguard")

LAKE = "abfss://gold@acct.dfs.core.windows.net/sales"
CANARY = "canary-value"


@pytest.fixture
def isolated(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.delenv("LOOM_LAKE_ACCOUNT", raising=False)
    return engine.DuckDbEngine()


@pytest.fixture
def secret_file(tmp_path: Path) -> str:
    path = tmp_path / "settings.csv"
    path.write_text(CANARY, encoding="utf-8")
    return path.as_posix()


#: Each one returned the file (or its name) before this check existed, or reaches it by another road.
ATTACKS = [
    "SELECT content FROM read_text('{f}')",
    "SELECT * FROM read_blob('{f}')",
    "SELECT * FROM read_csv('{f}', header = false)",
    "SELECT * FROM '{f}'",
    'SELECT * FROM "{f}"',
    "SELECT * FROM glob('{f}')",
    "SELECT * FROM sniff_csv('{f}')",
    "SUMMARIZE '{f}'",
    "DESCRIBE SELECT * FROM read_text('{f}')",
    "EXPLAIN ANALYZE SELECT * FROM read_text('{f}')",
    "WITH a AS (SELECT * FROM read_text('{f}')) SELECT * FROM a",
    "SELECT (SELECT content FROM read_text('{f}'))",
    "SELECT 1 WHERE EXISTS (SELECT 1 FROM read_text('{f}'))",
    "SELECT 1 UNION ALL SELECT size FROM read_text('{f}')",
    "SELECT * FROM range(1) t, LATERAL (SELECT * FROM read_text('{f}'))",
    "SELECT * FROM read_text(concat('{f}', ''))",
    "SELECT * FROM read_text(['" + LAKE + "', '{f}'])",
    "SELECT * FROM query('SELECT * FROM read_text(''{f}'')')",
    "SELECT * FROM query_table('{f}')",
    "FROM read_text('{f}')",
    # Invalid alone. Valid once the engine wraps it as SELECT * FROM (...) AS loom_q.
    "SELECT 1) AS a, read_text('{f}') AS b, (SELECT 2",
]


class TestLocalFiles:
    @pytest.mark.parametrize("sql", ATTACKS)
    def test_a_file_of_the_container_is_never_returned(self, isolated: Any, secret_file: str, sql: str) -> None:
        with pytest.raises(sqlguard.SqlNotAllowedError):
            isolated.run(sql.replace("{f}", secret_file))

    def test_control_the_engine_itself_can_read_that_file(self, isolated: Any, secret_file: str) -> None:
        # Without this, a missing or unreadable file would make every test above pass.
        rows = isolated.connection().execute(f"SELECT content FROM read_text('{secret_file}')").fetchall()
        assert rows == [(CANARY,)]


class TestOtherSources:
    @pytest.mark.parametrize(
        "sql",
        [
            "SELECT * FROM read_text('http://127.0.0.1:42356/msi/token')",
            "SELECT * FROM 'https://example.com/x.parquet'",
            "SELECT * FROM read_parquet('s3://bucket/x.parquet')",
            "SELECT * FROM postgres_scan('host=10.0.0.5', 'public', 't')",
            "SELECT * FROM duckdb_secrets()",
            "PRAGMA table_info('/proc/self/environ')",
        ],
    )
    def test_the_network_and_unknown_functions_are_refused(self, isolated: Any, sql: str) -> None:
        with pytest.raises(sqlguard.SqlNotAllowedError):
            isolated.run(sql)


def _passes(sql: str) -> None:
    engine.assert_sources(sql)


class TestAllowed:
    @pytest.mark.parametrize(
        "sql",
        [
            f"SELECT * FROM delta_scan('{LAKE}', filename='f')",
            f"SELECT * FROM read_parquet(['{LAKE}/a.parquet', '{LAKE}/b.parquet'])",
            f"SELECT * FROM read_csv_auto('{LAKE}/a.csv') a JOIN iceberg_scan('{LAKE}/t') b USING (id)",
            f"SELECT * FROM '{LAKE}/*.parquet'",
            'SELECT * FROM lake.main.orders o JOIN "Order Lines" l ON o.id = l.id',
            "SELECT i FROM range(5) t(i), unnest([1, 2])",
            "SELECT * FROM duckdb_tables()",
            "EXPLAIN SELECT 1",
            "SHOW TABLES",
            "PRAGMA table_info('orders')",
            "SELECT '/proc/self/environ' AS just_text",
        ],
    )
    def test_ordinary_queries_pass(self, sql: str, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("LOOM_LAKE_ACCOUNT", "acct")
        _passes(sql)

    def test_only_the_account_of_this_deployment(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("LOOM_LAKE_ACCOUNT", "acct")
        _passes(f"SELECT * FROM read_parquet('{LAKE}/x.parquet')")
        _passes("SELECT * FROM read_parquet('azure://gold/x.parquet')")
        for host in (
            "other.dfs.core.windows.net",
            "acct2.dfs.core.windows.net",
            "acct@evil.example.com",
            "acct.evil.example.com",
            "acct.dfs.core.windows.net.evil.example.com",
        ):
            with pytest.raises(sqlguard.SqlNotAllowedError):
                _passes(f"SELECT * FROM read_parquet('abfss://gold@{host}/x.parquet')")


def test_a_query_larger_than_memory_still_spills_to_disk(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """DuckDB's own switch for local files breaks this, which is why it is not used."""
    monkeypatch.delenv("LOOM_LAKE_ACCOUNT", raising=False)
    monkeypatch.setenv("LOOM_DUCKDB_MEMORY_LIMIT", "100MB")
    monkeypatch.setenv("LOOM_DUCKDB_THREADS", "2")
    monkeypatch.chdir(tmp_path)
    sql = "SELECT count(*) AS n FROM (SELECT md5(i::VARCHAR) AS b FROM range(4000000) t(i) ORDER BY b)"
    assert engine.DuckDbEngine().run(sql).table.to_pylist() == [{"n": 4000000}]
