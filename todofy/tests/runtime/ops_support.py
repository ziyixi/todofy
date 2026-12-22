"""The gateway and the core behind one test-only Worker that binds what other applications bind.

``POST /ops/<method>`` with a JSON list of arguments calls the gateway's ``Ops`` entrypoint (ops-v1, as Home binds it)
and answers ``{"ok": value}`` or ``{"error": message}`` (a rejection's message, i.e. an OpsErrorCode). ``/rw/<path>``,
``/ro/<path>`` and ``/tr/<path>`` go to its ``Mail`` entrypoint through a read-write, a read and a triage binding, as
Tasks and the Personal MCP bind it. ``/rpc/<method>?args=<JSON list>`` calls the core object as the gateway does, with
the request body's stream as the last argument when ``?body`` is set, and ``/fetch/<path>`` sends the request to the
object's fetch. Every other request goes on to the gateway unchanged, so the harness's ``/health`` wait, the webhook
and the owner API work as with ``start_gateway``.

The primary owns ``--var``, so the gateway's test config is generated with its vars merged in
(next to the committed one, so its relative paths hold), like the core's (harness.py).
"""

import json
import tomllib
import uuid
from collections.abc import Generator
from pathlib import Path
from typing import Any

import jsonschema

from tests.runtime.harness import (
    CORE_CONFIG,
    GATEWAY_CONFIG,
    GATEWAY_NAME,
    GATEWAY_VARS,
    ROOT,
    SHARED_VARS,
    Worker,
    _run,
    attach_model_router,
)

CONTRACT = ROOT.parent / "contracts" / "ops-v1"
SCHEMA = json.loads((CONTRACT / "ops-v1.schema.json").read_text())

PROBE_SCRIPT = """\
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, prefix, method] = url.pathname.split('/');
    const rest = url.pathname.slice(prefix.length + 1) + url.search;
    if (prefix === 'ops') {
      try {
        return Response.json({ ok: await env.OPS[method](...JSON.parse((await request.text()) || '[]')) });
      } catch (error) {
        return Response.json({ error: String(error && error.message), name: String(error && error.name) });
      }
    }
    if (env[`MAIL_${prefix}`]) {
      const body = request.method === 'GET' ? null : await request.text();
      const headers = { 'content-type': 'application/json' };
      return env[`MAIL_${prefix}`].fetch(`https://mail.internal${rest}`, { method: request.method, headers, body });
    }
    const core = env.COORDINATOR.getByName('inbox-v1');
    if (prefix === 'rpc') {
      const args = JSON.parse(url.searchParams.get('args') ?? '[]');
      if (url.searchParams.has('body')) args.push(request.body);
      return Response.json((await core[method](...args)) ?? null);
    }
    if (prefix === 'fetch') {
      // Read first: an upload left unread can make wrangler's local proxy drop the next POST (docs/dev-notes.md).
      const body = request.body === null ? null : await request.arrayBuffer();
      return core.fetch(`https://coordinator${rest}`, { method: request.method, headers: request.headers, body });
    }
    return env.GATEWAY.fetch(request);
  },
};
"""
MAIL_ACCESS = {"rw": "read-write", "ro": "read", "tr": "triage"}
PROBE_CONFIG = {
    "name": "todofy-probe",
    "main": "probe.js",
    "compatibility_date": "2026-12-16",
    "workers_dev": False,
    "preview_urls": False,
    "durable_objects": {
        "bindings": [{"name": "COORDINATOR", "class_name": "TodofyCore", "script_name": "todofy-core"}],
    },
    "services": [
        {"binding": "OPS", "service": GATEWAY_NAME, "entrypoint": "Ops"},
        {"binding": "GATEWAY", "service": GATEWAY_NAME},
        *(
            {"binding": f"MAIL_{name}", "service": GATEWAY_NAME, "entrypoint": "Mail", "props": {"access": access}}
            for name, access in MAIL_ACCESS.items()
        ),
    ],
}


def schema_errors(definition: str, value: Any) -> list[str]:
    """Errors of ``value`` against ``$defs[definition]`` of contracts/ops-v1 (reference validator)."""
    validator = jsonschema.Draft202012Validator({**SCHEMA, "$ref": f"#/$defs/{definition}"})
    return [f"{list(error.absolute_path)}: {error.message}" for error in validator.iter_errors(value)]


class OpsStack(Worker):
    """A Worker whose ``ops(method, *args)`` calls the gateway's Ops entrypoint over RPC."""

    def ops(self, method: str, *args: Any) -> dict[str, Any]:
        response = self.hooks.post(f"/ops/{method}", content=json.dumps(args))
        assert response.status_code == 200, response.text
        return response.json()

    def ok(self, method: str, *args: Any, definition: str) -> dict[str, Any]:
        """The method's value, which must validate against ``definition``."""
        answer = self.ops(method, *args)
        assert "ok" in answer, answer
        assert schema_errors(definition, answer["ok"]) == [], answer["ok"]
        return answer["ok"]


def start_ops_stack(state: Path, variables: dict[str, str]) -> Generator[OpsStack]:
    """The probe (primary), the gateway and todofy-core in one process, with ``variables`` split
    between the gateway and the core as ``start_gateway`` splits them."""
    shared = {name: value for name, value in variables.items() if name in SHARED_VARS}
    gateway_vars = {name: value for name, value in variables.items() if GATEWAY_VARS.fullmatch(name)} | shared
    core_vars = {name: value for name, value in variables.items() if name not in gateway_vars} | shared

    gateway = tomllib.loads((ROOT / GATEWAY_CONFIG).read_text())
    gateway["vars"] |= gateway_vars
    core = tomllib.loads(CORE_CONFIG.read_text())
    bridge = attach_model_router(core, state, variables)
    core["vars"] |= core_vars
    run = uuid.uuid4().hex
    gateway_path = ROOT / "gateway" / f"wrangler.test-run-{run}.json"
    core_path = ROOT / f"wrangler.test-run-{run}.json"
    (state / "probe.js").write_text(PROBE_SCRIPT)
    (state / "wrangler.json").write_text(json.dumps(PROBE_CONFIG))
    gateway_path.write_text(json.dumps(gateway))
    core_path.write_text(json.dumps(core))
    configs = [str(state / "wrangler.json"), str(gateway_path.relative_to(ROOT)), core_path.name, str(bridge)]
    try:
        yield from _run(OpsStack(configs, core_path.name, state, {}))
    finally:
        gateway_path.unlink(missing_ok=True)
        core_path.unlink(missing_ok=True)
