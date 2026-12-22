"""What an app's proto says about its API's methods, for the build steps that hand them on: how a call is sent, what it
does to the owner's world, whether it may be sent again, and the messages as JSON Schema. Read from a `buf build` image
as JSON (`proto_image` of //proto/bazel:codegen.bzl). The assistant's tools (tools/assistant) and the programs' catalog
(tools/programs) are made from it, so both say the same of a method.
"""

from __future__ import annotations

import re
from typing import Any

import gen_schema

HTTP = "[google.api.http]"
EFFECT = "[common.effect.v1.effect]"
FIELD_BEHAVIOR = "[google.api.field_behavior]"
FIELD_MASK = ".google.protobuf.FieldMask"
VERBS = ("get", "post", "patch", "put", "delete")
# common.effect.v1.Effect, as a method's option may say it.
EFFECTS = ("change", "delete", "spend", "send", "operate", "page_only")
# How a plugin that calls an app's API is declared in its app.toml: which entrypoint, with what access.
CALLED_KEYS = {"entrypoint", "access"}
PATH_VARIABLE = re.compile(r"\{([a-z_.0-9]+)(?:=([^}]+))?\}")
WILD = {"*": "[^/]+", "**": ".+"}


class MethodsError(Exception):
    """What an app declares does not fit its proto, or its proto leaves something out; the message says the change."""


def only_keys(given: dict[str, Any], allowed: set[str], where: str) -> None:
    unknown = sorted(set(given) - allowed)
    if unknown:
        raise MethodsError(f"{where}: unknown {', '.join(unknown)}; allowed are {', '.join(sorted(allowed))}")


def text(given: dict[str, Any], key: str, where: str) -> str:
    value = given.get(key)
    if not isinstance(value, str) or not value.strip():
        raise MethodsError(f"{where}: {key} is missing")
    return value.strip()


def check_access(plugin: dict[str, Any], changing: list[str], where: str) -> None:
    """The entrypoint is opened as far as the methods need, and no further."""
    access = "read-write" if changing else "read"
    if plugin.get("access") != access:
        raise MethodsError(f'{where}: access = "{access}" is what it needs ({", ".join(changing) or "all read"})')


def binding_of(method: dict[str, Any], request: dict[str, Any], where: str) -> dict[str, str]:
    """How a call is sent: the method's primary google.api.http binding."""
    rule = method.get("options", {}).get(HTTP, {})
    verb = next((verb for verb in VERBS if verb in rule), None)
    if verb is None:
        raise MethodsError(f"{where}: {method['name']} has no google.api.http binding, so it cannot be called")
    body = rule.get("body", "")
    masks = [field["name"] for field in request.get("field", []) if field.get("typeName") == FIELD_MASK]
    if masks and body in ("", "*"):
        raise MethodsError(f"{where}: {method['name']} has a field mask but no single field as its body")
    return {"verb": verb.upper(), "path": rule[verb], "body": body, "mask": masks[0] if masks else ""}


def effect_of(method: dict[str, Any], verb: str, where: str) -> str:
    """What a call does: "read", or one of EFFECTS. Only the owner's proto says what a method that is no read does."""
    options = method.get("options", {})
    given = options.get(EFFECT, "EFFECT_UNSPECIFIED").removeprefix("EFFECT_").lower()
    if verb == "GET" or options.get("idempotencyLevel") == "NO_SIDE_EFFECTS":
        if given not in ("unspecified", "page_only"):
            raise MethodsError(f"{where}: {method['name']} reads, so its proto cannot say EFFECT_{given.upper()}")
        return "read" if given == "unspecified" else given
    # A published POST that reads: its idempotency_level cannot change any more.
    if given not in ("read", *EFFECTS):
        raise MethodsError(
            f"{where}: say in the proto what {method['name']} does: option (common.effect.v1.effect) = EFFECT_CHANGE, "
            "or the worse it can do (proto/common/effect/v1/effect.proto)"
        )
    return given


def is_repeatable(method: dict[str, Any], request: dict[str, Any], effect: str) -> bool:
    """Whether the same call may be sent again: a read, a method marked IDEMPOTENT, or one that takes a request_id."""
    if effect == "read" or method.get("options", {}).get("idempotencyLevel") in ("IDEMPOTENT", "NO_SIDE_EFFECTS"):
        return True
    return takes(request, "request_id")


def takes(request: dict[str, Any], name: str) -> bool:
    return any(field["name"] == name for field in request.get("field", []))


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


def services(image: dict[str, Any], package: str) -> dict[str, tuple[dict[str, Any], dict[str, Any], int]]:
    """The services of a package by their full names: the file, the service and its place in the file."""
    return {
        f"{package}.{service['name']}": (file, service, index)
        for file in image["file"]
        if file.get("package") == package
        for index, service in enumerate(file.get("service", []))
    }


class Api:
    """One service, as the app's proto image has it, with its requests' schemas written in place."""

    def __init__(self, image: dict[str, Any], service: str) -> None:
        package = service.rpartition(".")[0]
        found = services(image, package).get(service)
        if found is None:
            raise MethodsError(f"the proto has no service {service}")
        self.name = service
        self.methods = {method["name"]: method for method in found[1].get("method", [])}
        self.schemas = gen_schema.Package(image, package, inline=True)

    def request(self, method: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        """A method's request message and its schema."""
        name = self.schemas.names[method["inputType"]]
        return self.schemas.types[name][1], without_null(self.schemas.ref(name))
