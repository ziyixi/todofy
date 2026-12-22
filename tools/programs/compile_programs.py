#!/usr/bin/env python3
"""What a program can do with an app, taken from the app's protos and written as api.catalog.v1 (README.md).

    compile_programs.py table --app app.toml --package watch.ui.v1[=Method,...] ... [--leave-out Method ...]
                              [--alone DeleteWatch=... ...] --image image.json --out o.json --needs n.json
    compile_programs.py join --table o.json ... --out catalog.json
    compile_programs.py page --table o.json --stamp ok SOURCE ...

`table` lists every method of the packages the app's pages call: how it is sent, what it does, whether it may be sent
again, its comment and its messages as JSON Schema. It refuses a method that changes something and does not say what, and
one that is given on its own without a line for the owner who gives it (`--alone`).
`page` reads the page's own sources and refuses a call that is not in the table, so that whatever a person can do on the
page a program can do too. `join` puts the tables of all apps together.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path
from typing import Any

import gen_schema
from methods import (
    CALLED_KEYS,
    FIELD_BEHAVIOR,
    HTTP,
    PATH_VARIABLE,
    WILD,
    MethodsError,
    binding_of,
    check_access,
    effect_of,
    is_repeatable,
    only_keys,
    services,
    takes,
    without_null,
)

PLUGIN = "app.toml [plugins.programs]"
PLUGIN_KEYS = CALLED_KEYS | {"personal"}
# What the owner gives an app for; every other effect is given one method at a time, or never.
GIVEN_BY_APP = ("read", "change", "page_only")
EMPTY = ".google.protobuf.Empty"
# Stands for the bytes of a file, as the body of a request or as the answer.
FILE = ".common.file.v1.File"
# A service a page's source imports.
SERVICE_IMPORT = re.compile(r"import\s+(?!type\b)\{([^}]*)\}\s*from\s*'@ziyixi/proto/([a-z0-9_/]+)/\w+_pb'")
SERVICE_NAME = re.compile(r"(?<![\w.])(?<!type )(\w+Service)\b")
# An address of the app itself that a page's source asks for: one it hands to a request, and one that no route of a page
# has (`href="/watches/x"` is a page, `/files/x` never is).
OWN_ADDRESS = re.compile(
    r"\b(?:fetch|assign|open|EventSource|WebSocket|sendBeacon)\(\s*(?P<q>['\"`])(?P<sent>/[^'\"`]*)(?P=q)"
    r"|['\"`](?P<file>/(?:(?:_/)?api|attachments|download|files|originals|raw|upload)/[^'\"`]*)['\"`]"
)
# A line of a comment, which names addresses in its own quotes.
COMMENT = re.compile(r"^\s*(?:/?\*|//).*$", re.MULTILINE)
EXPRESSION = re.compile(r"\$\{[^}]*\}")


class Definitions(gen_schema.Package):
    """The messages of a package as JSON Schemas that refer to one another, each written once, with their comments."""

    def __init__(self, image: dict[str, Any], package: str) -> None:
        super().__init__(image, package, inline=True)
        self.written: dict[str, Any] = {}

    def ref(self, name: str) -> dict[str, Any]:
        file, element = self.types[name]
        if "value" in element:
            return super().ref(name)
        key = f"{file.get('package', '')}.{element['name']}"
        if key not in self.written:
            self.written[key] = {}  # A message that contains itself refers to its own name.
            comment = self.comments.get(name)
            # The bytes of a file are the body beside the message (`takes_file`), never a field in JSON.
            fields = [field for field in element.get("field", []) if field.get("typeName") != FILE]
            message = self.message(file, {**element, "field": fields})
            self.written[key] = {**({"description": comment} if comment else {}), **message}
        return {"$ref": f"#/$defs/{key}"}

    def described(self, message: str, field: dict[str, Any], schema: dict[str, Any]) -> dict[str, Any]:
        behavior = field.get("options", {}).get(FIELD_BEHAVIOR, [])
        read_only = {"readOnly": True} if "OUTPUT_ONLY" in behavior else {}
        return {**super().described(message, field, schema), **read_only}


def comments_of(file: dict[str, Any], service: int) -> dict[int, str]:
    """The comments of a service's methods, by their place in it."""
    return {
        location["path"][3]: gen_schema.comment_text(location["leadingComments"])
        for location in file.get("sourceCodeInfo", {}).get("location", [])
        if location.get("path", [])[:3] == [6, service, 2]
        and len(location["path"]) == 4
        and location.get("leadingComments")
    }


def takes_file(method: dict[str, Any], request: dict[str, Any], body: str, where: str) -> bool:
    """Whether the request's body is a file. A file cannot be anywhere else in a request."""
    files = [field["name"] for field in request.get("field", []) if field.get("typeName") == FILE]
    if files and files != [body]:
        raise MethodsError(f"{where}: the file of {method['name']} has to be its body")
    return bool(files)


def compiled_package(image: dict[str, Any], named: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """A package's methods, or those of them named after a `=`, and the schemas of what they take and answer."""
    package, _, listed = named.partition("=")
    only = set(listed.split(",")) if listed else None
    definitions = Definitions(image, package)
    methods = []
    for full, (file, service, place) in services(image, package).items():
        comments = comments_of(file, place)
        for index, method in enumerate(service.get("method", [])):
            if HTTP not in method.get("options", {}) or (only is not None and method["name"] not in only):
                continue
            request_name = definitions.names[method["inputType"]]
            request = definitions.types[request_name][1]
            binding = binding_of(method, request, full)
            effect = effect_of(method, binding["verb"], full)
            alone = method["outputType"] in (EMPTY, FILE)
            response = {} if alone else definitions.ref(definitions.names[method["outputType"]])
            methods.append(
                {
                    "method": f"{full}.{method['name']}",
                    "description": comments.get(index, method["name"]),
                    "effect": effect,
                    "repeatable": is_repeatable(method, request, effect),
                    "takes_request_id": effect != "read" and takes(request, "request_id"),
                    **binding,
                    "request": definitions.ref(request_name)["$ref"].removeprefix("#/$defs/"),
                    "response": response.get("$ref", "").removeprefix("#/$defs/"),
                    "takes_file": takes_file(method, request, binding["body"], full),
                    "answers_file": method["outputType"] == FILE,
                }
            )
    if not methods:
        raise MethodsError(f"{package} has no method with a google.api.http binding")
    missing = (only or set()) - {item["method"].rpartition(".")[2] for item in methods}
    if missing:
        raise MethodsError(f"{package} has no method {', '.join(sorted(missing))}")
    return methods, definitions.written


def display_name(manifest: dict[str, Any]) -> str:
    """The app's name as Home shows it."""
    names = {entry["id"]: entry["name"] for entry in manifest.get("entries", [])}
    # The entry of the app's own name, or its only one (Home's is `home`).
    if manifest["id"] not in names and len(names) != 1:
        raise MethodsError(f"app.toml: no [[entries]] named {manifest['id']}")
    return names.get(manifest["id"], next(iter(names.values())))


def without(methods: list[dict[str, Any]], names: list[str]) -> list[dict[str, Any]]:
    """The methods but those the app's entrypoint refuses whoever calls it."""
    listed = {item["method"].rpartition(".")[2] for item in methods}
    unknown = sorted(set(names) - listed)
    if unknown:
        raise MethodsError(f"programs_api(leave_out = [...]): there is no method {', '.join(unknown)}")
    return [item for item in methods if item["method"].rpartition(".")[2] not in names]


def explain(methods: list[dict[str, Any]], alone: dict[str, str]) -> None:
    """Adds what the owner reads beside each method that is given on its own."""
    where = "programs_api(alone = {...})"
    single = [item for item in methods if item["effect"] not in GIVEN_BY_APP]
    names = [item["method"].rpartition(".")[2] for item in single]
    missing = sorted({name for name in names if alone.get(name, "").isascii()})
    if missing:
        raise MethodsError(f"{where}: say in Chinese what {', '.join(missing)} does, for the owner who gives it")
    if sorted(alone) != sorted(names):
        extra = sorted(set(alone) - set(names))
        raise MethodsError(f"{where}: {', '.join(extra) or 'a name of two methods'} is not one method given on its own")
    for item, name in zip(single, names, strict=True):
        item["explanation"] = alone[name]


def compiled_table(
    manifest: dict[str, Any],
    packages: list[str],
    image: dict[str, Any],
    *,
    alone: dict[str, str],
    leave_out: list[str],
) -> dict[str, Any]:
    """An api.catalog.v1.App, in wire JSON."""
    plugin = manifest.get("plugins", {}).get("programs", {})
    only_keys(plugin, PLUGIN_KEYS, PLUGIN)
    methods: list[dict[str, Any]] = []
    schemas: dict[str, Any] = {}
    for package in packages:
        listed, written = compiled_package(image, package)
        methods += listed
        schemas.update(written)
    methods = without(methods, leave_out)
    explain(methods, alone)
    # The access "read" opens GETs only, so one that only reads and is a POST needs the other too.
    changing = [item["method"] for item in methods if item["verb"] != "GET" and item["effect"] != "page_only"]
    check_access(plugin, changing, PLUGIN)
    routes = [(item["verb"], item["path"]) for item in methods]
    if len(set(routes)) != len(routes):
        raise MethodsError("two methods have the same address")
    text = json.dumps(without_null(schemas), ensure_ascii=False, separators=(",", ":"))
    return {
        "app": manifest["id"],
        "title": display_name(manifest),
        "personal": plugin.get("personal", False),
        "methods": methods,
        "schemas": text,
    }


def address_pattern(path: str) -> re.Pattern[str]:
    """What the addresses of a path template look like; `*` and `**` as in proto/ts/http-path.ts."""
    parts, last = [], 0
    for match in PATH_VARIABLE.finditer(path):
        form = (match[2] or "*").split("/")
        parts += [re.escape(path[last : match.start()]), "/".join(WILD.get(part, re.escape(part)) for part in form)]
        last = match.end()
    return re.compile("".join([*parts, re.escape(path[last:])]))


def page_problems(table: dict[str, Any], sources: dict[str, str]) -> list[str]:
    """The calls a page makes that no program can."""
    known = {item["method"].rpartition(".")[0] for item in table["methods"]}
    addresses = [address_pattern(item["path"]) for item in table["methods"]]
    problems = []
    for name, source in sorted(sources.items()):
        for imported, module in SERVICE_IMPORT.findall(source):
            package = module.replace("/", ".")
            problems += [
                f"{name}: calls {package}.{service}, which programs_api does not name"
                for service in SERVICE_NAME.findall(imported)
                if f"{package}.{service}" not in known
            ]
        for match in OWN_ADDRESS.finditer(COMMENT.sub("", source)):
            sent = EXPRESSION.sub("x", match["sent"] or match["file"]).partition("?")[0]
            # `sendParts` adds the number of the part to the address it is given.
            if not any(address.fullmatch(whole) for address in addresses for whole in (sent, f"{sent}/0")):
                problems.append(f"{name}: sends a request to {sent}, which is no method of the app's protos")
    return problems


def joined(tables: list[dict[str, Any]]) -> dict[str, Any]:
    return {"apps": sorted(tables, key=lambda table: table["app"])}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    table = commands.add_parser("table")
    for name in ("--app", "--image", "--needs", "--out"):
        table.add_argument(name, type=Path, required=True)
    table.add_argument("--package", action="append", required=True)
    table.add_argument("--leave-out", action="append", default=[], metavar="METHOD")
    table.add_argument("--alone", action="append", default=[], metavar="METHOD=WHAT IT DOES")
    page = commands.add_parser("page")
    page.add_argument("--table", type=Path, required=True)
    page.add_argument("--stamp", type=Path, required=True)
    page.add_argument("sources", type=Path, nargs="+")
    join = commands.add_parser("join")
    join.add_argument("--table", type=Path, action="append", default=[])
    join.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "page":
            sources = {str(path): path.read_text(encoding="utf-8") for path in args.sources}
            problems = page_problems(json.loads(args.table.read_text(encoding="utf-8")), sources)
            for problem in problems:
                print(problem, file=sys.stderr)
            if problems:
                return 1
            args.stamp.write_text("ok\n", encoding="utf-8")
            return 0
        if args.command == "join":
            out = joined([json.loads(path.read_text(encoding="utf-8")) for path in args.table])
        else:
            manifest = tomllib.loads(args.app.read_text(encoding="utf-8"))
            alone = dict(item.split("=", 1) for item in args.alone)
            image = json.loads(args.image.read_text(encoding="utf-8"))
            out = compiled_table(manifest, args.package, image, alone=alone, leave_out=args.leave_out)
            needs = {"plugin": "programs", "exports": [manifest["plugins"]["programs"]["entrypoint"]]}
            args.needs.write_text(json.dumps(needs) + "\n", encoding="utf-8")
    except (MethodsError, tomllib.TOMLDecodeError) as error:
        print(error, file=sys.stderr)
        return 1
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
