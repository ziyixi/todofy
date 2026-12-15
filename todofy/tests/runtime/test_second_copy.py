"""The backup's second copy on real workerd (worker/src/runtime/second-copy.ts): the TodofyCore object calls Storage's
BackupObjects over RPC on its service binding, with the props of wrangler.toml, and streams each part to it; a test-only
JavaScript BackupObjects stands in for Storage, create-only and checking each create's length and Dropbox content hash
as Storage does. One backup with a part above Dropbox's 4 MiB block (read twice: hashed a chunk at a time, then streamed
from a read pinned to the first one's ETag) is copied part by part, its manifest last, and the core's ops status reports
it. A probe in front reaches the object (wake, ops_status) and the fake; everything else goes to the gateway. The
retries, conflicts and refusals are in packages/backup-copy/test/copy.test.ts. Synthetic rows only.
"""

import hashlib
import json
import time
import tomllib
import uuid
from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from tests.runtime.harness import (
    CORE_CONFIG,
    CSRF_SIGNING_KEY,
    GATEWAY_CONFIG,
    ROOT,
    Worker,
    _run,
    attach_model_router,
    wait_until,
)

BUCKET = "todofy-backups"
PROPS = {"app": "todofy", "namespace": "todofy-copies"}
BLOCK = 4 << 20
# Six legacy texts of 1.8 MB of hex digits each: one part of about 6 MB gzip, above one content-hash block.
LEGACY_ROWS, LEGACY_BYTES = 6, 900_000

PROBE_SCRIPT = """\
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__storage/')) {
      const path = 'http://storage.internal/' + url.pathname.slice('/__storage/'.length) + url.search;
      return env.STORAGE.fetch(new Request(path, request));
    }
    if (url.pathname.startsWith('/__core/')) {
      const method = url.pathname.slice('/__core/'.length);
      try {
        return Response.json({ ok: (await env.COORDINATOR.getByName('inbox-v1')[method]()) ?? null });
      } catch (error) {
        return Response.json({ error: String(error && error.message) });
      }
    }
    return env.GATEWAY.fetch(request);
  },
};
"""
PROBE_CONFIG = """\
name = "todofy-copy-probe"
main = "probe.js"
compatibility_date = "2026-09-08"
workers_dev = false
preview_urls = false

[[services]]
binding = "GATEWAY"
service = "{gateway}"

[[services]]
binding = "STORAGE"
service = "storage"

[[durable_objects.bindings]]
name = "COORDINATOR"
class_name = "TodofyCore"
script_name = "todofy-core"
"""
# Storage's BackupObjects as a test double: create (length and Dropbox content hash checked, create-only) and stat,
# answering storage.objects.v1 wire JSON and recording each call with the binding's props. GET /state answers the calls
# and objects, GET /object?key= the bytes; POST /fault {create, land, reason} makes the next creates reject with
# `reason`, after storing the object when `land` (a create that landed and whose answer was lost).
STORAGE_SCRIPT = """\
import { WorkerEntrypoint } from 'cloudflare:workers';
const BLOCK = 4 * 1024 * 1024;
const objects = new Map();
const calls = [];
let fault = {};
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
async function hashOf(data) {
  const digests = new Uint8Array(Math.ceil(data.byteLength / BLOCK) * 32);
  for (let at = 0, i = 0; at < data.byteLength; at += BLOCK, i++)
    digests.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data.subarray(at, at + BLOCK))), i * 32);
  return hex(await crypto.subtle.digest('SHA-256', digests));
}
const store = (key, bytes, hash) => objects.set(key, { bytes, hash, revision: 'r' + (objects.size + 1) });
const metadata = (key) => {
  const object = objects.get(key);
  if (!object) return null;
  return { key, revision: object.revision, size_bytes: object.bytes.byteLength, content_hash: object.hash };
};
export class BackupObjects extends WorkerEntrypoint {
  async create(key, sizeBytes, contentHash, body) {
    const stream = body instanceof ReadableStream;
    calls.push({ method: 'create', key, size: sizeBytes, props: this.ctx.props ?? null, stream });
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.byteLength !== sizeBytes) throw new Error('UPLOAD_LENGTH_MISMATCH');
    if ((await hashOf(bytes)) !== contentHash) throw new Error('UPLOAD_HASH_MISMATCH');
    if ((fault.create ?? 0) > 0) {
      fault = { ...fault, create: fault.create - 1 };
      if (fault.land && !objects.has(key)) store(key, bytes, contentHash);
      throw new Error(fault.reason ?? 'UNAVAILABLE');
    }
    if (objects.has(key)) throw new Error('REVISION_CONFLICT');
    store(key, bytes, contentHash);
    return metadata(key);
  }
  async stat(key) {
    calls.push({ method: 'stat', key, props: this.ctx.props ?? null });
    return metadata(key);
  }
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/state') return Response.json({ calls, objects: [...objects.keys()].map(metadata) });
    if (url.pathname === '/fault' && request.method === 'POST') {
      fault = await request.json();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/object') {
      const object = objects.get(url.searchParams.get('key'));
      return object ? new Response(object.bytes) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  },
};
"""
STORAGE_CONFIG = """\
name = "storage"
main = "storage.js"
compatibility_date = "2026-09-08"
workers_dev = false
preview_urls = false
"""


@pytest.fixture(scope="module")
def stack(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Worker]:
    state = tmp_path_factory.mktemp("second-copy")
    gateway = tomllib.loads((ROOT / GATEWAY_CONFIG).read_text())
    gateway["vars"] |= {"CSRF_SIGNING_KEY": CSRF_SIGNING_KEY}
    core = tomllib.loads(CORE_CONFIG.read_text())
    bridge = attach_model_router(core, state, {})
    core["r2_buckets"] = [{"binding": "BACKUPS", "bucket_name": BUCKET}]
    copies = {"binding": "BACKUP_COPIES", "service": "storage", "entrypoint": "BackupObjects", "props": PROPS}
    core["services"].append(copies)
    run = uuid.uuid4().hex
    gateway_path = ROOT / "gateway" / f"wrangler.test-run-{run}.json"
    core_path = ROOT / f"wrangler.test-run-{run}.json"
    (state / "probe.js").write_text(PROBE_SCRIPT)
    (state / "probe.toml").write_text(PROBE_CONFIG.replace("{gateway}", gateway["name"]))
    (state / "storage.js").write_text(STORAGE_SCRIPT)
    (state / "storage.toml").write_text(STORAGE_CONFIG)
    gateway_path.write_text(json.dumps(gateway))
    core_path.write_text(json.dumps(core))
    configs = [
        str(state / "probe.toml"),
        str(gateway_path.relative_to(ROOT)),
        core_path.name,
        str(bridge),
        str(state / "storage.toml"),
    ]
    try:
        yield from _run(Worker(configs, core_path.name, state, {}))
    finally:
        gateway_path.unlink(missing_ok=True)
        core_path.unlink(missing_ok=True)


def core(worker: Worker, method: str) -> Any:
    response = httpx.post(f"{worker.base_url}/__core/{method}", timeout=60)
    assert response.status_code == 200, response.text
    answer = response.json()
    assert "ok" in answer, answer
    return answer["ok"]


def fake(worker: Worker, path: str) -> httpx.Response:
    response = httpx.get(f"{worker.base_url}/__storage/{path}", timeout=60)
    assert response.status_code == 200, response.text
    return response


def fault(worker: Worker, value: dict[str, Any]) -> None:
    response = httpx.post(f"{worker.base_url}/__storage/fault", json=value, timeout=60)
    assert response.status_code == 204, response.text


def seed(worker: Worker, now: int) -> None:
    worker.d1(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12)"
        " INSERT INTO mail_events (source_id, event_id, payload_hash, state, summary, created_at, updated_at)"
        " SELECT 'mail-hero-personal', printf('00000000-0000-4000-8000-%012d', i), printf('%064d', i), 'complete',"
        f" '合成摘要 ' || i, {now} - i, {now} FROM n;"
        f"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {LEGACY_ROWS})"
        " INSERT INTO legacy_mail_text (event_id, created_at, text)"
        f" SELECT 'legacy:' || i, i, hex(randomblob({LEGACY_BYTES})) FROM n"
    )


def test_the_newest_backup_is_copied_through_the_binding_part_by_part_and_its_manifest_last(stack: Worker) -> None:
    worker = stack
    seed(worker, int(time.time()))
    # The first create lands and answers REVISION_CONFLICT, as one whose answer was lost and was sent again: the core
    # reads the reason from the RPC rejection, then the object's metadata, and takes it as copied.
    fault(worker, {"create": 1, "land": True, "reason": "REVISION_CONFLICT"})
    assert core(worker, "wake") is None

    def copied() -> dict[str, Any] | None:
        state = fake(worker, "state").json()
        return state if any(call["key"].endswith("/manifest.json") for call in state["calls"]) else None

    try:
        state = wait_until(copied, 180, "the second copy's manifest")
    except TimeoutError:
        # The core's logs carry keys, counts and codes only (runtime/backup.py, runtime/second_copy.py).
        lines = (worker.persist_to / "dev.log").read_text().splitlines()
        logged = "\n".join(line for line in lines if "backup" in line or "copy" in line)
        pytest.fail("no second copy:\n" + logged[-6000:])
    creates = [call for call in state["calls"] if call["method"] == "create"]
    manifest_key = creates[-1]["key"]
    prefix = manifest_key.removesuffix("manifest.json")
    manifest = json.loads(fake(worker, f"object?key={manifest_key}").content)
    parts = [part for table in manifest["tables"] for part in table["parts"]]
    # Every part in the manifest's order, then the manifest, each once under its key in the bucket, sent as a stream
    # with the binding's props; the first one's metadata was read once, after its conflict.
    assert [call["key"] for call in creates] == [*(part["key"] for part in parts), manifest_key]
    assert all(call["key"].startswith(prefix) for call in creates)
    assert all(call["props"] == PROPS and call["stream"] for call in creates)
    assert [call["key"] for call in state["calls"] if call["method"] == "stat"] == [parts[0]["key"]]
    assert all(call["props"] == PROPS for call in state["calls"])
    for part in parts:
        data = fake(worker, f"object?key={part['key']}").content
        assert len(data) == part["bytes"] and hashlib.sha256(data).hexdigest() == part["sha256"], part["key"]
    assert max(part["bytes"] for part in parts) > BLOCK, "one part is above one content-hash block"

    def reported() -> dict[str, Any] | None:
        status = core(worker, "ops_status")["ok"]
        return status if "second_copy_at_ms" in status["counters"] else None

    status = wait_until(reported, 30, "the copy in the ops status")
    assert status["counters"]["second_copy_backup_at_ms"] <= status["counters"]["second_copy_at_ms"]
    assert not [signal for signal in status["signals"] if signal["code"].startswith("second_copy")]
