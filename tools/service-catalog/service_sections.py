#!/usr/bin/env python3
"""The service half of an app.toml: what a service depends on and the plugins it uses.

catalog.py validates these sections with the rest of the manifest, and the Bazel rules of tools/service-kit/defs.bzl
compile them into the one JSON file the generated code and the fault tests read:

    python3 tools/service-catalog/service_sections.py <app.toml> --launch '{"kind": ...}' --out service.json

or, for a Go service, into the values its code opens its dependencies with (--go-package <name>).

An error names the section and field, never a value.
"""

from __future__ import annotations

import argparse
import json
import re
import tomllib
from pathlib import Path

SECTIONS = {"dependencies", "plugins"}
# How the service bindings begin that catalog.py writes for a plugin of other apps, by the plugin
# (tools/assistant/README.md, tools/programs/README.md).
PLUGIN_BINDINGS = {"assistant": "ASSISTANT_", "programs": "PROGRAMS_"}
NAME = re.compile(r"[a-z][a-z0-9_]{0,39}")
APP = re.compile(r"[a-z][a-z0-9-]{0,39}")
SERVICE = re.compile(r"[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*\.[A-Z][A-Za-z0-9]*")
VARIABLE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
EXTERNAL = "external"
# The longest a caller may be left waiting: a Durable Object's Alarm and a VPS job both end within 15 minutes.
MAX_DEADLINE_MS = 15 * 60 * 1000
MAX_ATTEMPTS = 8

DEPENDENCY_REQUIRED = {"id", "app", "via", "name", "attempt_ms", "deadline_ms", "attempts"}
DEPENDENCY_FIELDS = DEPENDENCY_REQUIRED | {"service", "no_proto", "host"}
HOST = re.compile(r"[a-z][a-z0-9-]{0,62}")


class SectionError(ValueError):
    """A section that is not as docs/service-kit.md describes it."""


def _require(condition: bool, where: str) -> None:
    if not condition:
        raise SectionError(f"{where} is invalid")


def _table(value: object, allowed: set[str], required: set[str], where: str) -> dict:
    if not isinstance(value, dict):
        raise SectionError(f"{where} is not a table")
    unknown, missing = sorted(set(value) - allowed), sorted(required - set(value))
    if unknown or missing:
        raise SectionError(f"{where}: unknown fields {unknown}, missing fields {missing}")
    return value


def _match(pattern: re.Pattern[str], value: object, where: str) -> str:
    if not (isinstance(value, str) and pattern.fullmatch(value)):
        raise SectionError(f"{where} is invalid")
    return value


def _whole(value: object, least: int, most: int, where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value <= most:
        raise SectionError(f"{where} is not a whole number from {least} to {most}")
    return value


def _dependency(raw: object, where: str) -> dict:
    item = _table(raw, DEPENDENCY_FIELDS, DEPENDENCY_REQUIRED, where)
    _require(item["via"] in ("http", "binding"), f"{where}.via")
    external = item["app"] == EXTERNAL
    over_http = item["via"] == "http" and not external
    if over_http and ("service" in item) == ("no_proto" in item):
        raise SectionError(f"{where}: an app reached over HTTP names its proto service, or says in no_proto why not")
    reason = item.get("no_proto", "-")
    _require(isinstance(reason, str) and bool(reason.strip()), f"{where}.no_proto")
    _require(over_http or not {"no_proto", "host"} & set(item), f"{where}.no_proto or host")
    deadline = _whole(item["deadline_ms"], 1, MAX_DEADLINE_MS, f"{where}.deadline_ms")
    return {
        "id": _match(NAME, item["id"], f"{where}.id"),
        "app": _match(APP, item["app"], f"{where}.app"),
        "service": _match(SERVICE, item["service"], f"{where}.service") if "service" in item else None,
        "host": _match(HOST, item["host"], f"{where}.host") if "host" in item else None,
        "via": item["via"],
        "name": _match(VARIABLE, item["name"], f"{where}.name"),
        "attempt_ms": _whole(item["attempt_ms"], 1, deadline, f"{where}.attempt_ms"),
        "deadline_ms": deadline,
        "attempts": _whole(item["attempts"], 1, MAX_ATTEMPTS, f"{where}.attempts"),
    }


def _unique(items: list[dict], key: str, where: str) -> None:
    values = [item[key] for item in items]
    if len(set(values)) != len(values):
        raise SectionError(f"{where}: two entries share one {key}")


def _plugins(raw: object, where: str) -> dict[str, dict]:
    """`[plugins.<id>]`: one table per plugin the app uses. What is in it is that plugin's own; nobody else reads it."""
    if not isinstance(raw, dict):
        raise SectionError(f"{where} is not a table")
    return {_match(NAME, name, where): _table(item, set(item), set(), f"{where}.{name}") for name, item in raw.items()}


def service_sections(manifest: dict, app: str) -> dict:
    """The validated `dependencies` and `plugins` of a manifest, empty when it has none."""
    where = f"{app}.dependencies"
    raw = manifest.get("dependencies", [])
    _require(isinstance(raw, list), where)
    dependencies = [_dependency(item, f"{where}[{index}]") for index, item in enumerate(raw)]
    for key in ("id", "name"):
        _unique(dependencies, key, where)
    return {"dependencies": dependencies, "plugins": _plugins(manifest.get("plugins", {}), f"{app}.plugins")}


def check_dependencies(sections: dict[str, dict], configs: dict[str, list[dict]]) -> None:
    """The dependencies of every app against the other apps and the Wrangler configs of its own Workers.

    A Worker app that declares any dependency declares all of them: a service binding without an entry has no agreed
    deadline and no mock, so it fails here instead of being forgotten. A binding the catalog writes for another app's
    plugin (PLUGIN_BINDINGS) is that app's to declare.
    """
    owners = {config["name"]: app for app, items in configs.items() for config in items}
    for app, declared in sections.items():
        bindings = {
            row["binding"]: row["service"] for config in configs.get(app, []) for row in config.get("services", [])
        }
        for item in declared["dependencies"]:
            where = f"{app}.dependencies.{item['id']}"
            _require(item["app"] == EXTERNAL or item["app"] in sections, f"{where}.app")
            if item["via"] != "binding":
                continue
            _require(item["name"] in bindings, f"{where}.name")
            _require(owners.get(bindings[item["name"]], EXTERNAL) == item["app"], f"{where}.app")
        if configs.get(app) and declared["dependencies"]:
            written = {name for name in bindings if name.startswith(tuple(PLUGIN_BINDINGS.values()))}
            missing = sorted(set(bindings) - written - {item["name"] for item in declared["dependencies"]})
            if missing:
                raise SectionError(f"{app}.dependencies: undeclared service bindings {missing}")


def go_source(app: str, package: str, sections: dict) -> str:
    """The dependencies an app calls over HTTP as goservice.DependencySpec values, in gofmt's layout."""
    lines = [
        f"// Code generated from {app}/app.toml by service_sections.py. DO NOT EDIT.",
        "",
        f"// Package {package} holds the dependencies {app}/app.toml declares.",
        f"package {package}",
        "",
        "import (",
        '\t"time"',
        "",
        '\tgoservice "github.com/ziyixi/todofy/packages/go-service"',
        ")",
    ]
    for item in sections["dependencies"]:
        if item["via"] != "http":
            continue
        name = "".join(part.capitalize() for part in item["id"].split("_"))
        lines += [
            "",
            f"// {name} is the dependency {item['id']}.",
            f"var {name} = goservice.DependencySpec{{",
            f"\tID:             {json.dumps(item['id'])},",
            f"\tOriginVariable: {json.dumps(item['name'])},",
            f"\tAttempt:        {item['attempt_ms']} * time.Millisecond,",
            f"\tDeadline:       {item['deadline_ms']} * time.Millisecond,",
            f"\tAttempts:       {item['attempts']},",
            "}",
        ]
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    output = parser.add_mutually_exclusive_group(required=True)
    output.add_argument("--launch", help="how the service is started, as defs.bzl writes it")
    output.add_argument("--go-package", help="write Go source of this package instead")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    manifest = tomllib.loads(args.manifest.read_text())
    app = _match(APP, manifest.get("id"), "id")
    sections = service_sections(manifest, app)
    if args.go_package is not None:
        args.out.write_text(go_source(app, args.go_package, sections))
        return
    compiled = {"app": app, **json.loads(args.launch), **sections}
    args.out.write_text(json.dumps(compiled, indent=1, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
