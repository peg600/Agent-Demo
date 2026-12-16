"""R1-02. Check imports even when they are hidden behind a worker-only branch."""

import ast
import os
import subprocess
import sys
from importlib.util import resolve_name
from pathlib import Path

import pytest

SOURCE = Path(__file__).parents[1] / "src"
ONLINE = {"api", "agents", "chat_worker", "launch", "repositories"}
OFFLINE = {"ingestion"}
COMMANDS = {"migration", "evaluate"}


def forbidden_imports(source, package, host):
    """Everything outside the two hosts and maintenance commands is shared code."""
    forbidden = ONLINE | OFFLINE | COMMANDS
    if host in ONLINE:
        forbidden -= ONLINE
    elif host in OFFLINE:
        forbidden -= OFFLINE
    elif host in COMMANDS:
        return
    if host == "runtime":
        forbidden |= {"adapters"}  # Model and tool adapters must be injected.

    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            names = [item.name for item in node.names]
        elif isinstance(node, ast.ImportFrom):
            base = resolve_name("." * node.level + (node.module or ""), package)
            names = [base, *(f"{base}.{item.name}" for item in node.names)]
        else:
            continue
        for name in names:
            root, _, target = name.partition(".")
            if root == "gard" and target.split(".")[0] in forbidden:
                yield node.lineno, name
                break


def test_one_way_imports():
    errors = []
    for path in sorted((SOURCE / "gard").rglob("*.py")):
        relative = path.relative_to(SOURCE).with_suffix("")
        package = ".".join(relative.parts[:-1])
        for number, target in forbidden_imports(
            path.read_text("utf-8"), package, relative.parts[1]
        ):
            errors.append(f"{relative}:{number} imports {target}")
    assert not errors, "\n".join(errors)


@pytest.mark.parametrize(
    ("host", "source"),
    [
        ("agents", "from ..ingestion import worker"),
        ("ingestion", "def run():\n    from gard import api"),
        ("runtime", "import gard.adapters.deepseek as adapter"),
        ("schemas", "from gard.chat_worker import serve"),
        ("adapters", "from .. import repositories"),
    ],
)
def test_invalid_directions(host, source):
    assert list(forbidden_imports(source, "gard." + host, host))


def test_import_entrypoints_without_daily_config():
    # Start a fresh interpreter with only the installed project and dependencies.
    # The package must not depend on launching a Node backend or opening a database at import.
    program = """
import sys

def offline(event, args):
    if event in {"socket.connect", "socket.getaddrinfo", "subprocess.Popen"}:
        raise RuntimeError(event)

sys.addaudithook(offline)
import gard.api
import gard.chat_worker
assert 'gard.ingestion' not in sys.modules
import gard.ingestion.cli
import gard.migration
"""
    subprocess.run(
        [sys.executable, "-B", "-c", program],
        cwd=SOURCE,
        env={"PYTHONPATH": os.getenv("PYTHONPATH", "")},
        timeout=30,
        check=True,
    )
