#!/usr/bin/env python3
"""An app's assistant tools, checked against its proto and written as assistant.tools.v1 (tools/assistant/README.md).

    compile_tools.py table --app app.toml --tools tools.toml --image image.json --out o.json --needs n.json --guide g.md
    compile_tools.py join --table o.json --skill SKILL.md --guides help.md --guides-out topics.json --out catalog.json

`table` reads what the app opens to the assistant and takes everything the proto already says from the proto: how a call
is sent, whether it changes anything, whether it may be sent again, and the arguments' schema with the fields' comments.
It refuses a table that says something else or leaves out what a call needs. `join` puts the tables of all apps together
as the Catalog Personal MCP serves, and refuses one tool name in two apps. Only the versioned core goes into the skill.
The guide index holds the shared topics and each app's own instructions.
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

from methods import (
    CALLED_KEYS,
    FIELD_BEHAVIOR,
    PATH_VARIABLE,
    WILD,
    Api,
    MethodsError,
    binding_of,
    check_access,
    effect_of,
    is_repeatable,
    only_keys,
    text,
)

TABLE_KEYS = {"service", "tools", "words"}
FLAGS = ("untrusted", "upfront", "own_records")
TOOL_KEYS = {"name", "title", "description", "method", "fields", "required", "words", "clear_lists", *FLAGS}
TOOLS_MAX = 40
# What a tool's effect is to the assistant (assistant.tools.v1.Effect), by the proto's (common.effect.v1.Effect).
TOOL_EFFECTS = {
    "read": "read",
    "change": "write",
    "delete": "destroy",
    "spend": "destroy",
    "send": "destroy",
    "operate": "destroy",
}
VERSION_LINE = re.compile(r"(?m)^(技能版本：)[^（\n]*")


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
        raise MethodsError(f"{where}: the request has no field {', '.join(unknown)}")
    both = sorted(whole & set(inner))
    if both:
        raise MethodsError(f"{where}: {', '.join(both)} is opened both whole and in part")
    properties = {}
    for name, child in schema["properties"].items():
        if name in whole:
            properties[name] = child
        elif name in inner:
            if child.get("type") != "object":
                raise MethodsError(f"{where}: {name} has no fields of its own")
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
                raise MethodsError(f"{where}: {path} is required but not open")
            node["required"] = sorted({*node.get("required", []), name})
            node = node["properties"][name]
        if path in forms:
            node["pattern"] = f"^{'/'.join(WILD.get(part, re.escape(part)) for part in forms[path].split('/'))}$"
    return schema


def nodes_at(schema: dict[str, Any], path: str) -> list[dict[str, Any]]:
    """The field that a dotted path names, or with `*` for its last name every field below that one."""
    fields = schema.get("properties", {})
    name, _, rest = path.partition(".")
    if name == "*":
        return [node for field in fields.values() for node in (field, *nodes_at(field, "*"))]
    if name not in fields:
        return []
    return nodes_at(fields[name], rest) if rest else [fields[name]]


def worded(schema: dict[str, Any], words: dict[str, str]) -> set[str]:
    """Puts the table's words in the place of the proto's comments, none where a field's name says it all; answers the
    paths that `schema` has."""
    found = set()
    for path, said in words.items():
        for node in nodes_at(schema, path):
            found.add(path)
            node.pop("description", None)
            if said:
                node["description"] = said
    return found


def compiled_tool(api: Api, given: dict[str, Any], shared: dict[str, str], used: set[str]) -> dict[str, Any]:
    where = f"tool {given.get('name', '?')}"
    only_keys(given, TOOL_KEYS, where)
    method = api.methods.get(text(given, "method", where))
    if method is None:
        raise MethodsError(f"{where}: {api.name} has no method {given['method']}")
    request, schema = api.request(method)
    binding = binding_of(method, request, where)
    effect = effect_of(method, binding["verb"], where)
    if effect not in TOOL_EFFECTS:
        raise MethodsError(f"{where}: only the owner in person calls {method['name']}, on the page")
    fields = given.get("fields", [])
    if binding["mask"] and binding["mask"] in fields:
        raise MethodsError(f"{where}: {binding['mask']} is filled from the fields a call gives: do not open it")
    clear_lists = given.get("clear_lists")
    if clear_lists is not None:
        clear_name = text(given, "clear_lists", where)
        if binding["body"] != "*":
            raise MethodsError(f"{where}: clear_lists needs a method with body: *")
        target = next((f for f in request.get("field", []) if f["name"] == clear_name), None)
        if target is None or target.get("label") != "LABEL_REPEATED" or target.get("type") != "TYPE_STRING":
            raise MethodsError(f"{where}: clear_lists must name a repeated string field of the request")
        if clear_name in {path.partition(".")[0] for path in fields}:
            raise MethodsError(f"{where}: {clear_name} is filled from empty lists a call gives: do not open it")
        binding = {**binding, "cleared_lists": clear_name}
    left_out = [
        field["name"]
        for field in request.get("field", [])
        if "REQUIRED" in field.get("options", {}).get(FIELD_BEHAVIOR, [])
        and field["name"] not in {path.partition(".")[0] for path in fields}
    ]
    if left_out:
        raise MethodsError(f"{where}: the request needs {', '.join(left_out)}: open it")
    arguments = called(opened(schema, fields, where), binding, given.get("required", []), where)
    used |= worded(arguments, shared)
    own = given.get("words", {})
    if unknown := sorted(set(own) - worded(arguments, own)):
        raise MethodsError(f"{where}: words for {', '.join(unknown)}, which the call does not have")
    return {
        "name": text(given, "name", where),
        "title": text(given, "title", where),
        "description": text(given, "description", where),
        "method": f"{api.name}.{method['name']}",
        "effect": TOOL_EFFECTS[effect],
        "repeatable": is_repeatable(method, request, effect),
        **{key: given.get(key, False) for key in FLAGS},
        "binding": binding,
        "input_schema": json.dumps(arguments, ensure_ascii=False, separators=(",", ":")),
    }


def compiled_table(plugin: dict[str, Any], given: dict[str, Any], guide: str, image: dict[str, Any]) -> dict[str, Any]:
    """The guide and the tools of an assistant.tools.v1.ToolTable, in wire JSON. `plugin` is app.toml's own table."""
    only_keys(plugin, CALLED_KEYS, "app.toml [plugins.assistant]")
    only_keys(given, TABLE_KEYS, "tools.toml")
    if guide.strip() and not guide.startswith("## "):
        raise MethodsError("guide.md: it is a section of the skill, so it starts with a ## heading")
    api = Api(image, text(given, "service", "tools.toml"))
    words, used = given.get("words", {}), set[str]()
    tools = [compiled_tool(api, tool, words, used) for tool in given.get("tools", [])]
    if not 0 < len(tools) <= TOOLS_MAX:
        raise MethodsError(f"tools.toml: {len(tools)} tools; it takes 1 to {TOOLS_MAX}")
    if unknown := sorted(set(words) - used):
        raise MethodsError(f"tools.toml: words for {', '.join(unknown)}, which no tool opens")
    check_access(plugin, [tool["name"] for tool in tools if tool["effect"] != "read"], "app.toml [plugins.assistant]")
    return {"guide": guide.strip(), "tools": tools}


def joined(tables: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every app's table; a tool's name is unique over all of them."""
    owner: dict[str, str] = {}
    for table in tables:
        for tool in table["tools"]:
            if tool["name"] in owner:
                raise MethodsError(f"tool {tool['name']} is in {owner[tool['name']]} and in {table['app']}: rename one")
            owner[tool["name"]] = table["app"]
    return tables


def guide_index(details: str, tables: list[dict[str, Any]]) -> dict[str, str]:
    """One guide per shared topic or application. Only the app supplies its guide."""
    guides = {table["app"]: table["guide"] for table in tables if table.get("guide")}
    for section in details.split("\n## ")[1:]:
        name, _, body = section.partition("\n")
        if name in guides or not re.fullmatch("[a-z][a-z0-9-]*", name) or not body.strip():
            raise MethodsError(f"invalid or duplicate guide topic: {name}")
        guides[name] = body.strip()
    return guides


def composed_skill(base: str) -> str:
    """The skill as the assistant keeps it. Its version is the hash of the text with an empty version."""
    if len(VERSION_LINE.findall(base)) != 1:
        raise MethodsError("the skill needs exactly one line that starts with 技能版本：")
    text = VERSION_LINE.sub(r"\1", base).rstrip() + "\n"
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
    join.add_argument("--guides", type=Path, required=True)
    join.add_argument("--guides-out", type=Path, required=True)
    for command in (table, join):
        command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "join":
            tables = joined([json.loads(path.read_text(encoding="utf-8")) for path in args.table])
            skill = composed_skill(args.skill.read_text(encoding="utf-8"))
            guides = guide_index(args.guides.read_text(encoding="utf-8"), tables)
            args.guides_out.write_text(json.dumps(guides, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            for item in tables:
                item.pop("guide", None)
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
    except (MethodsError, tomllib.TOMLDecodeError) as error:
        print(error, file=sys.stderr)
        return 1
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
