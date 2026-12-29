"""What a submitted statement may read: the lake, attached catalogs, and nothing else.

`sqlguard` admits statements that only read. A read can still reach too far:
``read_text('/proc/self/environ')`` returns this container's settings, with the key
that signs calls in them, and an ``http://`` source reaches services in the VNet.

DuckDB's own switches do not fit. ``disabled_filesystems = 'LocalFileSystem'`` also
stops a large query from spilling to disk. So this module looks at the statement as
DuckDB parses it and refuses every source it does not know. Default-DENY: a table
function that is not listed here is refused by name.
"""

from __future__ import annotations

import json
import os
import re
import threading
from collections.abc import Iterator
from typing import Any

import duckdb

from .sqlguard import SqlNotAllowedError, strip_comments

#: Table functions that read files. Each path must be a literal in the lake.
READERS = frozenset(
    {
        "read_parquet",
        "parquet_scan",
        "read_csv",
        "read_csv_auto",
        "sniff_csv",
        "read_json",
        "read_json_auto",
        "read_json_objects",
        "read_json_objects_auto",
        "read_ndjson",
        "read_ndjson_auto",
        "read_ndjson_objects",
        "read_text",
        "read_blob",
        "glob",
        "parquet_schema",
        "parquet_metadata",
        "parquet_file_metadata",
        "parquet_kv_metadata",
        "delta_scan",
        "iceberg_scan",
        "iceberg_metadata",
        "iceberg_snapshots",
    }
)
#: Table functions that read no file and no network.
GENERATORS = frozenset({"range", "generate_series", "unnest", "repeat", "repeat_row", "json_each", "json_tree"})
#: Catalog introspection. These prefixes belong to DuckDB. The names below them do not only read.
_INTROSPECTION = re.compile(r"^(duckdb|pragma)_[a-z_]+$")
_NOT_INTROSPECTION = frozenset({"duckdb_secrets", "duckdb_logs", "duckdb_log_contexts"})

#: A plain table, schema or catalog name. Anything else may be a path, which DuckDB
#: reads as a file (`SELECT * FROM 'x.csv'`).
_PLAIN_NAME = re.compile(r"^[\w $-]*$")
_LAKE = re.compile(r"^(?:abfss?|azure|az)://([^/?#]+)", re.IGNORECASE)
#: The storage hosts of the clouds Loom runs in. The engine sends its storage token to the
#: host in the path, so a host that only starts like the lake account is not enough.
_STORAGE_HOST = re.compile(
    r"^([a-z0-9]{3,24})[.](?:dfs|blob)[.]core[.](?:windows[.]net|usgovcloudapi[.]net|chinacloudapi[.]cn)$"
)
_EXPLAIN = re.compile(r"^\s*EXPLAIN(?:\s+ANALYZE|\s*\([^)']*\))?\s+", re.IGNORECASE)

_lock = threading.Lock()
_parser: duckdb.DuckDBPyConnection | None = None


def _parse(statement: str) -> Any:
    global _parser
    with _lock:
        if _parser is None:
            _parser = duckdb.connect(":memory:")
        row = _parser.execute("SELECT json_serialize_sql(?::VARCHAR)", [statement]).fetchone()
    return json.loads(row[0]) if row else {"error": True}


def _in_lake(path: str) -> bool:
    match = _LAKE.match(path)
    if not match:
        return False
    authority = match.group(1).lower()
    container, at, host = authority.rpartition("@")
    if not at:
        if "." not in authority:
            return True  # only a container: the lake secret supplies the account
        host = authority
    elif "@" in container:
        return False
    storage = _STORAGE_HOST.fullmatch(host)
    account = (os.environ.get("LOOM_LAKE_ACCOUNT") or "").strip().lower()
    return storage is not None and (not account or storage.group(1) == account)


def _refuse(what: str) -> SqlNotAllowedError:
    return SqlNotAllowedError(
        f"{what} This service reads this deployment's lake (abfss:// paths written as text) and attached catalogs only."
    )


def _paths(node: Any) -> list[str] | None:
    """The literal text of a path argument (one path or a list of them), else None."""
    if not isinstance(node, dict):
        return None
    if node.get("class") == "CONSTANT":
        # DuckDB 2.0 writes {"literal": {"kind": "STRING", "text": ...}}, 1.x {"value": {"value": ...}}.
        literal, value = node.get("literal"), node.get("value")
        if isinstance(literal, dict) and literal.get("kind") == "STRING":
            text = literal.get("text")
        else:
            text = value.get("value") if isinstance(value, dict) else None
        return [text] if isinstance(text, str) else None
    if node.get("function_name") == "list_value" or node.get("type") == "ARRAY_CONSTRUCTOR":
        out: list[str] = []
        for child in node.get("children") or node.get("arguments") or []:
            one = _paths(child.get("expression", child) if isinstance(child, dict) else child)
            if one is None:
                return None
            out += one
        return out or None
    return None


def _check_table_function(function: dict[str, Any]) -> None:
    name = str(function.get("function_name") or "").lower()
    if name in GENERATORS or (_INTROSPECTION.match(name) and name not in _NOT_INTROSPECTION):
        return
    if name not in READERS:
        raise _refuse(f"The table function {name or '<unnamed>'} is not allowed.")
    arguments = function.get("arguments") or function.get("children") or []
    # `name = value` options follow the path. The path is always the first argument.
    first = arguments[0] if arguments else None
    if isinstance(first, dict) and "expression" in first:
        first = first["expression"]
    paths = _paths(first)
    if not paths or not all(_in_lake(p) for p in paths):
        raise _refuse(f"{name} may not read that location.")


def _names(node: dict[str, Any]) -> Iterator[str]:
    for key in ("table_name", "schema_name", "catalog_name"):
        if isinstance(node.get(key), str):
            yield node[key]
    qualified = node.get("qualified_name")
    if isinstance(qualified, dict):
        yield from (p for p in qualified.get("path") or [] if isinstance(p, str))


def _walk(node: Any) -> None:
    if isinstance(node, list):
        for item in node:
            _walk(item)
        return
    if not isinstance(node, dict):
        return
    kind = node.get("type")
    if kind == "TABLE_FUNCTION":
        function = node.get("function") or {}
        _check_table_function(function)
        # Its arguments may hold subqueries. The function itself is judged above.
        for key, value in node.items():
            if key != "function":
                _walk(value)
        _walk(function.get("arguments") or function.get("children"))
        return
    if kind in ("BASE_TABLE", "SHOW_REF"):
        for name in _names(node):
            bare = name.strip('"') if kind == "SHOW_REF" else name
            if not _PLAIN_NAME.match(bare) and not _in_lake(bare):
                raise _refuse("A table name in the query looks like a file or web address.")
    if node.get("class") == "FUNCTION":
        name = str(node.get("function_name") or "").lower()
        if name in READERS or name in ("query", "query_table"):
            raise _refuse(f"The function {name} is not allowed here.")
    for value in node.values():
        _walk(value)


def assert_sources(statement: str) -> None:
    """Raise :class:`SqlNotAllowedError` unless every source of `statement` is allowed.

    `statement` has passed `assert_read_only`, which also judges ATTACH and PRAGMA.
    """
    text = strip_comments(statement).strip()
    verb = text.split(None, 1)[0].upper() if text else ""
    if verb == "ATTACH":
        return
    if verb == "PRAGMA":
        if re.search(r"[/\\:.]", text):
            raise _refuse("A PRAGMA may only name a table.")
        return
    inner = _EXPLAIN.sub("", text, count=1)
    tree = _parse(inner)
    if tree.get("error"):
        # Refused, not passed on: the engine wraps a statement in a subquery, so text
        # that is invalid alone, with unbalanced brackets, can be valid once wrapped.
        raise SqlNotAllowedError(f"The query could not be checked: {tree.get('error_message') or 'it does not parse.'}")
    _walk(tree.get("statements"))
