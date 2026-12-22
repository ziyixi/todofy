#!/usr/bin/env python3
"""An app's assistant tools, checked against its proto and written as assistant.tools.v1 (tools/assistant/README.md).

    compile_tools.py table --app app.toml --tools tools.toml --image image.json --out o.json --needs n.json --guide g.md
    compile_tools.py join --table o.json ... --skill SKILL.md --out catalog.json

`table` reads what the app opens to the assistant and takes everything the proto already says from the proto: how a call
is sent, whether it changes anything, whether it may be sent again, and the arguments' schema with the fields' comments.
It refuses a table that says something else or leaves out what a call needs. `join` puts the tables of all apps together
as the Catalog Personal MCP serves, and refuses one tool name in two apps. The skill in it is the common text, each
app's guide, and the version by which an assistant's old copy shows.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
import sys
import tomllib
from pathlib import Path
from typing import Any

import gen_schema

HTTP = "[google.api.http]"
FIELD_BEHAVIOR = "[google.api.field_behavior]"
FIELD_MASK = ".google.protobuf.FieldMask"
VERBS = ("get", "post", "patch", "put", "delete")
PLUGIN_KEYS = {"entrypoint", "access"}
TABLE_KEYS = {"service", "tools"}
TOOL_KEYS = {"name", "title", "description", "method", "fields", "required", "destroys", "untrusted"}
TOOLS_MAX = 40
WILD = {"*": "[^/]+", "**": ".+"}
PATH_VARIABLE = re.compile(r"\{([a-z_.0-9]+)(?:=([^}]+))?\}")
VERSION_LINE = re.compile(r"(?m)^(技能版本：)[^（\n]*")


class ToolsError(Exception):
    """The table does not fit the app's proto; the message says what to change."""


def only_keys(given: dict[str, Any], allowed: set[str], where: str) -> None:
    unknown = sorted(set(given) - allowed)
    if unknown:
        raise ToolsError(f"{where}: unknown {', '.join(unknown)}; allowed are {', '.join(sorted(allowed))}")


def text(given: dict[str, Any], key: str, where: str) -> str:
    value = given.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ToolsError(f"{where}: {key} is missing")
    return value.strip()


def binding_of(method: dict[str, Any], request: dict[str, Any], where: str) -> dict[str, str]:
    """How a call is sent: the method's primary google.api.http binding."""
    rule = method.get("options", {}).get(HTTP, {})
    verb = next((verb for verb in VERBS if verb in rule), None)
    if verb is None:
        raise ToolsError(f"{where}: {method['name']} has no google.api.http binding, so it cannot be called")
    body = rule.get("body", "")
    masks = [field["name"] for field in request.get("field", []) if field.get("typeName") == FIELD_MASK]
    if masks and body in ("", "*"):
        raise ToolsError(f"{where}: {method['name']} has a field mask but no single field as its body")
    return {"verb": verb.upper(), "path": rule[verb], "body": body, "mask": masks[0] if masks else ""}


def effect_of(method: dict[str, Any], verb: str, destroys: bool, where: str) -> str:
    """What a call does: a GET, or a method marked NO_SIDE_EFFECTS, reads; a DELETE destroys."""
    level = method.get("options", {}).get("idempotencyLevel", "")
    if verb == "GET" or level == "NO_SIDE_EFFECTS":
        if destroys:
            raise ToolsError(f"{where}: destroys is set, but {method['name']} changes nothing")
        return "read"
    if verb == "DELETE" and not destroys:
        raise ToolsError(f"{where}: {method['name']} deletes something: say destroys = true")
    return "destroy" if destroys else "write"


def is_repeatable(method: dict[str, Any], request: dict[str, Any], effect: str) -> bool:
    """Whether the same call may be sent again: a read, a method marked IDEMPOTENT, or one that takes a request_id."""
    if effect == "read" or method.get("options", {}).get("idempotencyLevel") == "IDEMPOTENT":
        return True
    return any(field["name"] == "request_id" for field in request.get("field", []))


def without_null(schema: Any) -> Any:
    """A schema of what a caller may give: a field is left out rather than null."""
    if isinstance(schema, list):
        return [without_null(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    choices = [choice for choice in schema.get("oneOf", []) if choice != {"type": "null"}]
    if len(choices) == 1:  # gen_schema.nullable
        schema = {**{key: value for key, value in schema.items() if key != "oneOf"}, **choices[0]}
    return {key: without_null(value) for key, value in schema.items()}


def opened(schema: dict[str, Any], paths: list[str], where: str) -> dict[str, Any]:
    """An object schema with only the properties at `paths` (dotted); a named message is opened with all it has."""
    whole = {path for path in paths if "." not in path}
    inner: dict[str, list[str]] = {}
    for path in paths:
        head, dot, rest = path.partition(".")
        if dot:
            inner.setdefault(head, []).append(rest)
    unknown = sorted((whole | set(inner)) - set(schema.get("properties", {})))
    if unknown:
        raise ToolsError(f"{where}: the request has no field {', '.join(unknown)}")
    both = sorted(whole & set(inner))
    if both:
        raise ToolsError(f"{where}: {', '.join(both)} is opened both whole and in part")
    properties = {}
    for name, child in schema["properties"].items():
        if name in whole:
            properties[name] = child
        elif name in inner:
            if child.get("type") != "object":
                raise ToolsError(f"{where}: {name} has no fields of its own")
            properties[name] = opened(child, inner[name], where)
    kept = [name for name in schema.get("required", []) if name in properties]
    return {
        **{key: value for key, value in schema.items() if key not in ("properties", "required")},
        **({"required": kept} if kept else {}),
        "properties": properties,
    }


def called(schema: dict[str, Any], binding: dict[str, str], required: list[str], where: str) -> dict[str, Any]:
    """The schema of a call by its binding: what the path names is required and has the path's form, and so are the
    fields at `required`. An update needs nothing else of its body, which holds only what changes."""
    schema = copy.deepcopy(schema)
    if binding["mask"]:
        body = schema["properties"][binding["body"]]
        body.pop("required", None)
        body["description"] = "What names it, and only the fields to change."
    forms = {name: form or "*" for name, form in PATH_VARIABLE.findall(binding["path"])}
    for path in [*forms, *required]:
        node = schema
        for name in path.split("."):
            if name not in node.get("properties", {}):
                raise ToolsError(f"{where}: {path} is required but not open")
            node["required"] = sorted({*node.get("required", []), name})
            node = node["properties"][name]
        if path in forms:
            node["pattern"] = f"^{'/'.join(WILD.get(part, re.escape(part)) for part in forms[path].split('/'))}$"
    return schema


class Api:
    """The service a table calls, as the app's proto image has it."""

    def __init__(self, image: dict[str, Any], service: str) -> None:
        package, _dot, name = service.rpartition(".")
        found = [
            item
            for file in image["file"]
            if file.get("package") == package
            for item in file.get("service", [])
            if item["name"] == name
        ]
        if not found:
            raise ToolsError(f"the proto has no service {service}")
        self.name = service
        self.methods = {method["name"]: method for method in found[0].get("method", [])}
        self.schemas = gen_schema.Package(image, package, inline=True)

    def request(self, method: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        """A method's request message and its schema."""
        name = self.schemas.names[method["inputType"]]
        return self.schemas.types[name][1], without_null(self.schemas.ref(name))


def compiled_tool(api: Api, given: dict[str, Any]) -> dict[str, Any]:
    where = f"tool {given.get('name', '?')}"
    only_keys(given, TOOL_KEYS, where)
    method = api.methods.get(text(given, "method", where))
    if method is None:
        raise ToolsError(f"{where}: {api.name} has no method {given['method']}")
    request, schema = api.request(method)
    binding = binding_of(method, request, where)
    effect = effect_of(method, binding["verb"], given.get("destroys", False), where)
    fields = given.get("fields", [])
    if binding["mask"] and binding["mask"] in fields:
        raise ToolsError(f"{where}: {binding['mask']} is filled from the fields a call gives: do not open it")
    left_out = [
        field["name"]
        for field in request.get("field", [])
        if "REQUIRED" in field.get("options", {}).get(FIELD_BEHAVIOR, [])
        and field["name"] not in {path.partition(".")[0] for path in fields}
    ]
    if left_out:
        raise ToolsError(f"{where}: the request needs {', '.join(left_out)}: open it")
    arguments = called(opened(schema, fields, where), binding, given.get("required", []), where)
    return {
        "name": text(given, "name", where),
        "title": text(given, "title", where),
        "description": text(given, "description", where),
        "method": f"{api.name}.{method['name']}",
        "effect": effect,
        "repeatable": is_repeatable(method, request, effect),
        "untrusted": given.get("untrusted", False),
        "binding": binding,
        "input_schema": json.dumps(arguments, ensure_ascii=False, separators=(",", ":")),
    }


def compiled_table(plugin: dict[str, Any], given: dict[str, Any], guide: str, image: dict[str, Any]) -> dict[str, Any]:
    """The guide and the tools of an assistant.tools.v1.ToolTable, in wire JSON. `plugin` is app.toml's own table."""
    only_keys(plugin, PLUGIN_KEYS, "app.toml [plugins.assistant]")
    only_keys(given, TABLE_KEYS, "tools.toml")
    if guide.strip() and not guide.startswith("## "):
        raise ToolsError("guide.md: it is a section of the skill, so it starts with a ## heading")
    api = Api(image, text(given, "service", "tools.toml"))
    tools = [compiled_tool(api, tool) for tool in given.get("tools", [])]
    if not 0 < len(tools) <= TOOLS_MAX:
        raise ToolsError(f"tools.toml: {len(tools)} tools; it takes 1 to {TOOLS_MAX}")
    writes = [tool["name"] for tool in tools if tool["effect"] != "read"]
    access = "read-write" if writes else "read"
    if plugin.get("access") != access:
        raise ToolsError(f'app.toml: access = "{access}" is what the tools need ({", ".join(writes) or "all read"})')
    return {"guide": guide.strip(), "tools": tools}


def joined(tables: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every app's table; a tool's name is unique over all of them."""
    owner: dict[str, str] = {}
    for table in tables:
        for tool in table["tools"]:
            if tool["name"] in owner:
                raise ToolsError(f"tool {tool['name']} is in {owner[tool['name']]} and in {table['app']}: rename one")
            owner[tool["name"]] = table["app"]
    return tables


def composed_skill(base: str, tables: list[dict[str, Any]]) -> str:
    """The skill as the assistant keeps it. Its version is the hash of the text with an empty version."""
    if len(VERSION_LINE.findall(base)) != 1:
        raise ToolsError("the skill needs exactly one line that starts with 技能版本：")
    guides = [table["guide"] for table in tables if table["guide"]]
    text = "\n\n".join([VERSION_LINE.sub(r"\1", base).rstrip(), *guides]) + "\n"
    version = hashlib.sha256(text.encode()).hexdigest()[:8]
    return VERSION_LINE.sub(rf"\g<1>{version}", text)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    table = commands.add_parser("table")
    for name in ("--app", "--tools", "--image", "--needs"):
        table.add_argument(name, type=Path, required=True)
    table.add_argument("--guide", type=Path)
    join = commands.add_parser("join")
    join.add_argument("--table", type=Path, action="append", default=[])
    join.add_argument("--skill", type=Path, required=True)
    for command in (table, join):
        command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "join":
            tables = joined([json.loads(path.read_text(encoding="utf-8")) for path in args.table])
            skill = composed_skill(args.skill.read_text(encoding="utf-8"), tables)
            out: Any = {"skill": skill, "tables": tables}
        else:
            manifest = tomllib.loads(args.app.read_text(encoding="utf-8"))
            plugin = manifest.get("plugins", {}).get("assistant", {})
            guide = args.guide.read_text(encoding="utf-8") if args.guide else ""
            image = json.loads(args.image.read_text(encoding="utf-8"))
            table_given = tomllib.loads(args.tools.read_text(encoding="utf-8"))
            out = {"app": manifest["id"], **compiled_table(plugin, table_given, guide, image)}
            needs = {"plugin": "assistant", "exports": [text(plugin, "entrypoint", "app.toml [plugins.assistant]")]}
            args.needs.write_text(json.dumps(needs) + "\n", encoding="utf-8")
    except (ToolsError, tomllib.TOMLDecodeError) as error:
        print(error, file=sys.stderr)
        return 1
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
