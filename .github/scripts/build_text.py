"""A package's BUILD.bazel as the audits read it: with the rules that a call of a Worker macro declares.

The audits read build files as text. An app built by tools/service-kit/worker.bzl writes one call where another writes
its rules, so the text here is the file followed by the called macros' bodies, with the app's name filled in. The proto
packages have one table instead (proto/bazel/packages.bzl), which api_packages reads.
Standard library only.
"""

from __future__ import annotations

import functools
import re
import textwrap
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).absolute().parents[2]
MACROS = ROOT / "tools/service-kit/worker.bzl"
API_PACKAGES = ROOT / "proto/bazel/packages.bzl"
CANARY = '(["recipe-canary:worker"] if canary else [])'
# A call and its arguments, up to the line that closes it.
CALL = re.compile(r"^(worker_\w+)\((.*?)\)$", re.MULTILINE | re.DOTALL)


@functools.cache
def _bodies() -> dict[str, str]:
    """Each macro's statements, without its docstring."""
    macro = re.compile(r'^def (worker_\w+)\(.*?\):\n    """.*?"""\n(.*?)(?=^\S|\Z)', re.MULTILINE | re.DOTALL)
    return {name: textwrap.dedent(body) for name, body in macro.findall(MACROS.read_text(encoding="utf-8"))}


def _directory(package: str) -> str:
    """The directory of the Worker a package belongs to, as worker.bzl's `_app()` finds it: the app's, or that of its
    second Worker (`todofy/gateway`)."""
    return re.split(r"/(?:deploy|faults|worker)(?=/|$)", package)[0]


def _declared(macro: str, app: str, call: str) -> str:
    """The macro's statements for this app, with the lists the call passes in the place of their parameters."""
    canary = re.search(r"^    canary = True,$", call, re.MULTILINE) is not None
    named = re.search(r'\bworker_name = "([^"]+)"', call)
    lists = dict(re.findall(r"^\s*(?:worker_\w+\()?(\w+) = (\[[^\[\]]*\])", call, re.MULTILINE))
    named = re.search(r'\bworker_name = "([^"]+)"', call)
    body = _bodies()[macro].replace('" + (worker_name or app)', f'{named[1] if named else app}"')
    body = body.replace("native.", "").replace('_worker(app) + "', f'"//{app}/worker')
    body = body.replace(CANARY, '["recipe-canary:worker"]' if canary else "[]")
    workers = [app, *re.findall(r'"//([^"]+)"', lists.get("parts", ""))]
    body = re.sub(
        r'\["//" \+ worker \+ "([^"]+)" for worker in workers\]',
        lambda found: "[" + ", ".join(f'"//{worker}{found[1]}"' for worker in workers) + "]",
        body,
    )
    for parameter, value in lists.items():
        body = re.sub(rf"(?<=[=+] ){parameter}\b", value.replace("\\", r"\\"), body)
    body = body.replace('" + (worker_name or app)', f'{named[1] if named else app}"')
    return body.replace('" + app + "', app).replace('" + app', f'{app}"').replace("= app,", f'= "{app}",')


def build_text(package: str) -> str:
    """The text of the package's BUILD.bazel and of what its macro calls declare; empty without one."""
    path = ROOT / package / "BUILD.bazel"
    if not path.is_file():
        return ""
    text = path.read_text(encoding="utf-8")
    calls = {found[1]: found[0] for found in CALL.finditer(text) if found[1] in _bodies()}
    # worker_app audits the sources of every part whose check it runs.
    checked = re.findall(r'"//([^:"]+):check"', text) if "worker_app" in calls else []
    declared = [_declared(name, _directory(package), call) for name, call in calls.items()]
    return "\n".join([text, *declared, *(f'"//{part}:source_audit_files"' for part in checked)])


@functools.cache
def api_packages() -> dict[str, SimpleNamespace]:
    """The table of proto packages: Starlark that is Python as well, given its one builtin that is not."""
    names: dict = {"struct": SimpleNamespace}
    exec(compile(API_PACKAGES.read_text(encoding="utf-8"), API_PACKAGES, "exec"), names)  # noqa: S102 - our own table
    return names["API_PACKAGES"]
