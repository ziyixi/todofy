"""The Python half of packages/ai-kit: a compiled AI feature's prompt and output format.

A feature is the JSON tools/ai/compile.mjs writes. testdata/render.json holds this module and the TypeScript kit to the
same bytes. What a failed request means is `model_router_client.failure_meaning`.
"""

import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class SystemText:
    """One system message; `cache` asks the provider to keep the prompt up to here."""

    text: str
    cache: bool


@dataclass(frozen=True)
class Rendered:
    """The system messages and the input, exactly as the model receives them."""

    system: tuple[SystemText, ...]
    input: str


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def render(
    feature: Mapping[str, Any], variables: Mapping[str, object], replace: Mapping[str, str] | None = None
) -> Rendered:
    """Fill the declared prompt; `replace` gives texts used instead of its partials. A blank message is not sent."""
    partials = {**feature["partials"], **(replace or {})}
    messages: list[tuple[str, bool, list[str]]] = []
    for part in feature["parts"]:
        if not all(variables[name] for name in part.get("if", ())):
            continue
        if "role" in part:
            messages.append((part["role"], part.get("cache", False), []))
        elif "partial" in part:
            messages[-1][2].append(partials[part["partial"]])
        elif "json" in part:
            messages[-1][2].append(_json(variables[part["json"]]))
        else:
            messages[-1][2].append(part["text"] if "text" in part else str(variables[part["var"]]))
    texts = [(role, cache, "".join(pieces)) for role, cache, pieces in messages]
    return Rendered(
        tuple(SystemText(text, cache) for role, cache, text in texts if role == "system" and text.strip()),
        texts[-1][2],
    )


def output_schema(feature: Mapping[str, Any], variables: Mapping[str, object]) -> dict[str, Any] | None:
    """The output format with the limits its inputs give, or None for an answer in ordinary text."""

    def filled(node: dict[str, Any]) -> dict[str, Any]:
        limit = node.get("maxItems")
        return {**node, "maxItems": variables[limit]} if isinstance(limit, str) else node

    if feature["output"]["type"] == "string":
        return None
    schema: dict[str, Any] = json.loads(_json(feature["output"]), object_hook=filled)
    return schema


def digest(feature: Mapping[str, Any], replace: Mapping[str, str] | None = None) -> str:
    """What a scorecard is for: the exact prompt and output format, with the texts it was examined with."""
    partials = {**feature["partials"], **(replace or {})}
    return hashlib.sha256(_json([feature["parts"], partials, feature["output"]]).encode()).hexdigest()
