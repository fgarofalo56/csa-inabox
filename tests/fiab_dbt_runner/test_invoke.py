"""What the dbt runner accepts, and what one dbt process gets to see.

Each case names what breaks it: a refused command passes when its rule in
app/invoke.py is removed, and an accepted one fails when a rule is too narrow.
Loaded by source, because app.main pulls FastAPI and dbt-core.
"""

from __future__ import annotations

import importlib.util
import pathlib
import re
import sys
from types import ModuleType

import pytest

_REPO = pathlib.Path(__file__).resolve().parents[2]


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("fiab_dbt_invoke", _REPO / "apps/fiab-dbt-runner/app/invoke.py")
    assert spec
    assert spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


invoke = _load()


@pytest.mark.parametrize(
    "command",
    [
        "dbt deps",
        "dbt build",
        "dbt run --select stg_orders+ tag:daily --exclude slow --full-refresh",
        "dbt test -s orders --threads 8 --target prod",
        "dbt docs generate",
    ],
)
def test_the_commands_of_a_job_are_accepted(command: str) -> None:
    assert invoke.command_problem(command) is None


@pytest.mark.parametrize(
    "command",
    [
        "",
        "bash -c id",
        "dbt",
        "dbt run-operation drop_all",
        "dbt docs serve",
        "dbt run --profiles-dir other",
        "dbt run --profiles-dir /tmp/x",
        "dbt run --project-dir /tmp/x",
        "dbt run --vars {a:1}",
        "dbt run --target --threads",
        "dbt run --threads many",
        "dbt run --select",
        "dbt run --select $(id)",
        "dbt run extra",
    ],
)
def test_anything_else_is_refused_with_a_reason(command: str) -> None:
    assert len(invoke.command_problem(command) or "") > 10


def test_the_lists_are_those_of_the_console() -> None:
    source = (_REPO / "apps/fiab-console/lib/dbt/dbt-commands.ts").read_text(encoding="utf-8")

    def words(name: str) -> set[str]:
        found = re.search(rf"const {name}: ReadonlySet<string> = new Set\(\[(.*?)\]\)", source, re.S)
        assert found, name
        return set(re.findall(r"'([^']+)'", found.group(1)))

    assert words("COMMANDS") == invoke.COMMANDS
    assert words("FLAGS") == invoke.FLAGS
    assert words("SELECTORS") == invoke.SELECTORS


def test_a_process_sees_its_own_values_and_the_identity_only() -> None:
    container = {
        "PATH": "/usr/bin",
        "IDENTITY_HEADER": "h",
        "APPLICATIONINSIGHTS_CONNECTION_STRING": "c",
        "DBT_SYNAPSE_SERVER": "of-another-request",
        "DBT_FABRIC_DATABASE": "of-another-request",
    }
    assert invoke.child_env(
        container, {"DBT_SYNAPSE_SERVER": "mine", "PATH": "/tmp/x", "DBT_SYNAPSE_DATABASE": ""}
    ) == {
        "PATH": "/usr/bin",
        "IDENTITY_HEADER": "h",
        "DBT_SYNAPSE_SERVER": "mine",
    }


def test_only_the_values_of_a_profile_can_be_set() -> None:
    assert invoke.env_problem({"DBT_SYNAPSE_SERVER": "s", "DBT_FABRIC_ENDPOINT": "f"}) is None
    assert "LD_PRELOAD" in (invoke.env_problem({"LD_PRELOAD": "x", "DBT_SYNAPSE_SERVER": "s"}) or "")


def test_a_run_has_its_own_process(tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A stand-in for dbt prints its arguments and environment, then exits with 3."""
    script = "import os,sys; print(sys.argv[1:]); print(os.environ.get('DBT_SYNAPSE_SERVER')); print(os.environ.get('LEFT')); sys.exit(3)"
    monkeypatch.setattr(invoke, "_DBT", (sys.executable, "-I", "-c", script))
    monkeypatch.setenv("LEFT", "over")
    import os

    env = invoke.child_env(os.environ, {"DBT_SYNAPSE_SERVER": "mine"})
    code, out = invoke.run_dbt("dbt run --select a", tmp_path, env)
    assert code == 1
    assert "FAILED" in out
    assert "'run', '--select', 'a', '--project-dir'" in out
    assert out.splitlines()[-2:] == ["mine", "None"]
    assert "DBT_SYNAPSE_SERVER" not in os.environ
