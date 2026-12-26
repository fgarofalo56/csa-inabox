"""What one request may run, and the process it runs in.

DEPENDENCY-FREE ON PURPOSE, like redact.py, so a test can load it without FastAPI
and dbt-core.

The commands and their options are the list of the Console
(apps/fiab-console/lib/dbt/dbt-commands.ts). Keep the two in sync by hand;
tests/fiab_dbt_runner/test_invoke.py compares them.
"""

from __future__ import annotations

import re
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

COMMANDS = frozenset(
    {
        "deps",
        "seed",
        "run",
        "build",
        "test",
        "snapshot",
        "compile",
        "parse",
        "docs generate",
    }
)
FLAGS = frozenset({"--full-refresh", "--fail-fast", "--no-fail-fast"})
SELECTORS = frozenset({"--select", "-s", "--exclude", "--models", "-m"})
_SELECTOR = re.compile(r"[@+]?[A-Za-z0-9_*][A-Za-z0-9_.:*+,/@-]*")
_TARGET = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_-]*")
_THREADS = re.compile(r"[0-9]{1,2}")

# The values a generated profiles.yml reads with env_var().
REQUEST_ENV = frozenset(
    {
        "DBT_SYNAPSE_SERVER",
        "DBT_SYNAPSE_DATABASE",
        "DBT_FABRIC_ENDPOINT",
        "DBT_FABRIC_DATABASE",
    }
)
# What dbt, the ODBC driver and the managed identity need from the container.
CONTAINER_ENV = (
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "ODBCSYSINI",
    "ODBCINI",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_AUTHORITY_HOST",
    "IDENTITY_ENDPOINT",
    "IDENTITY_HEADER",
    "MSI_ENDPOINT",
    "MSI_SECRET",
)
# Of these the value never belongs in a log.
CONTAINER_SECRETS = ("IDENTITY_HEADER", "MSI_SECRET")

# `-I` keeps the project folder off the import path.
_DBT = (sys.executable, "-I", "-c", "from dbt.cli.main import cli; cli()")
_MAX_LOG = 60_000


def _option_problem(words: list[str]) -> str | None:
    """Take one option and its values off `words`; what is wrong with it, or None."""
    option = words.pop(0)
    if option in FLAGS:
        return None
    if option in ("--target", "-t"):
        ok = bool(words) and _TARGET.fullmatch(words.pop(0))
        return None if ok else f"{option} needs the name of a target."
    if option == "--threads":
        ok = bool(words) and _THREADS.fullmatch(words.pop(0))
        return None if ok else "--threads needs a number."
    if option not in SELECTORS:
        return f'The option "{option}" cannot be used here.'
    count = 0
    while words and not words[0].startswith("-"):
        selector = words.pop(0)
        if not _SELECTOR.fullmatch(selector):
            return f'"{selector}" is not a model selector.'
        count += 1
    return None if count else f"{option} needs a model selector."


def command_problem(command: str) -> str | None:
    """What is wrong with `command`, or None when a job may run it."""
    words = command.split()
    if not words or words.pop(0) != "dbt":
        return 'A command starts with "dbt".'
    verb = words.pop(0) if words else ""
    if verb == "docs":
        verb = f"docs {words.pop(0) if words else ''}"
    if verb not in COMMANDS:
        return f'"dbt {verb}" is not one of: {", ".join(sorted(COMMANDS))}.'
    while words:
        problem = _option_problem(words)
        if problem:
            return problem
    return None


def env_problem(env: Mapping[str, str]) -> str | None:
    """What is wrong with the values of a request, or None."""
    unknown = sorted(set(env) - REQUEST_ENV)
    return f"These values cannot be set for a run: {', '.join(unknown)}." if unknown else None


def child_env(container: Mapping[str, str], request: Mapping[str, str]) -> dict[str, str]:
    """The whole environment of one dbt process. Nothing is kept for the next request."""
    env = {k: container[k] for k in CONTAINER_ENV if container.get(k)}
    env.update({k: v for k, v in request.items() if k in REQUEST_ENV and v})
    return env


def run_dbt(command: str, project_dir: Path, env: Mapping[str, str]) -> tuple[int, str]:
    """Run one checked command in a process of its own; its exit code and output."""
    args = [*command.split()[1:], "--project-dir", str(project_dir), "--profiles-dir", str(project_dir)]
    # The command passed command_problem and no shell is involved.
    done = subprocess.run(
        [*_DBT, *args],
        cwd=project_dir,
        env=dict(env),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    code = 0 if done.returncode == 0 else 1
    head = f"$ dbt {' '.join(args)}\n -> {'OK' if code == 0 else 'FAILED'}"
    return code, f"{head}\n{done.stdout[-_MAX_LOG:].strip()}".rstrip()
