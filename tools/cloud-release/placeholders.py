"""Placeholders for the Workers a release binds that the account does not have yet (docs/rebuild.md "Rebuild plan").

Cloudflare refuses to deploy a Worker whose service binding names a Worker the account does not have. On a fresh
account every deploy job would have to follow the bindings exactly, and Workers that bind each other in a cycle could
not deploy at all. So before a normal release, each Worker the release's service bindings name that the account does
not have gets a placeholder: one module that exports the entrypoints those bindings name, answers every request 503
and holds no state, secret or route. The bound Worker's own release replaces it. A Worker the account has is never
touched, and a Durable Object host is never a placeholder (its classes are the real Worker's; tools/service-catalog/
rebuild_order.py refuses a plan that would need one). Logs carry counts only, never a Worker name.
"""

from __future__ import annotations

import json
import re
import uuid

from api import Api, ReleaseError

# A fixed, released runtime date: a placeholder uses nothing newer than WorkerEntrypoint.
COMPATIBILITY_DATE = "2025-06-01"
MODULE = "placeholder.mjs"
ENTRYPOINT = re.compile(r"[A-Z][A-Za-z0-9_]{0,63}")
SCRIPT = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")


def bound(configs: list[dict]) -> dict[str, set[str]]:
    """Every Worker the configurations' service bindings name outside themselves, with the entrypoints they name."""
    own = {config["name"] for config in configs}
    found: dict[str, set[str]] = {}
    for config in configs:
        for binding in config.get("services", []):
            callee = binding.get("service")
            if not isinstance(callee, str) or callee in own:
                continue
            if not SCRIPT.fullmatch(callee):
                raise ReleaseError("PLACEHOLDER_TARGET_INVALID")
            entrypoints = found.setdefault(callee, set())
            entrypoint = binding.get("entrypoint")
            if entrypoint is not None:
                if not isinstance(entrypoint, str) or not ENTRYPOINT.fullmatch(entrypoint):
                    raise ReleaseError("PLACEHOLDER_ENTRYPOINT_INVALID")
                entrypoints.add(entrypoint)
    return found


def module(entrypoints: set[str]) -> str:
    """The placeholder's code: the named entrypoints and a default export, all answering 503."""
    lines = [
        'import { WorkerEntrypoint } from "cloudflare:workers";',
        'const unavailable = () => new Response("Not deployed yet", { status: 503 });',
    ]
    lines += [
        f"export class {name} extends WorkerEntrypoint {{ fetch() {{ return unavailable(); }} }}"
        for name in sorted(entrypoints)
    ]
    lines.append("export default { fetch: unavailable };")
    return "\n".join(lines) + "\n"


def form(entrypoints: set[str], boundary: str | None = None) -> tuple[bytes, str]:
    """The script upload's multipart body and content type."""
    boundary = boundary or uuid.uuid4().hex
    metadata = json.dumps({"main_module": MODULE, "compatibility_date": COMPATIBILITY_DATE}).encode()
    parts = [
        (b'Content-Disposition: form-data; name="metadata"\r\nContent-Type: application/json', metadata),
        (
            f'Content-Disposition: form-data; name="{MODULE}"; filename="{MODULE}"\r\n'
            "Content-Type: application/javascript+module".encode(),
            module(entrypoints).encode(),
        ),
    ]
    body = b"".join(
        b"--" + boundary.encode() + b"\r\n" + head + b"\r\n\r\n" + content + b"\r\n" for head, content in parts
    )
    return body + b"--" + boundary.encode() + b"--\r\n", "multipart/form-data; boundary=" + boundary


def existing(cloud: Api, account: str) -> set[str]:
    scripts = cloud.call(f"/accounts/{account}/workers/scripts")
    if not isinstance(scripts, list) or not all(
        isinstance(item, dict) and isinstance(item.get("id"), str) for item in scripts
    ):
        raise ReleaseError("PLACEHOLDER_SCRIPTS_INVALID")
    return {item["id"] for item in scripts}


def ensure(cloud: Api, account: str, configs: list[dict]) -> dict[str, int]:
    """Upload a placeholder for each bound Worker the account does not have; returns counts for the log."""
    wanted = bound(configs)
    if not wanted:
        return {"bound": 0, "present": 0, "created": 0}
    present = existing(cloud, account)
    missing = sorted(set(wanted) - present)
    for name in missing:
        body, content_type = form(wanted[name])
        cloud.send(f"/accounts/{account}/workers/scripts/{name}", method="PUT", data=body, content_type=content_type)
    return {"bound": len(wanted), "present": len(wanted) - len(missing), "created": len(missing)}
