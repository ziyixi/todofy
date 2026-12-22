"""Inputs of the clean-host drill (README.md), made without root: synthetic credentials, synthetic off-site backups and
the image references the drill's bundle is rendered with.

`bazel run //tools/vps-bootstrap/drill:prepare_drill -- --work DIR --layout SERVICE=DIR ...` writes into the new, empty
work DIR:

- credentials.json (0600): the installer's private input with random synthetic values. Every token is new, nothing is
  a production value, and every outbound address is a reserved `.invalid` name but the Router's: the node address,
  where clean_host.py serves its stand-in (fake_router.py).
- storage/: what Storage's `vps-copies` namespace would hold, written by the platform program's own backup job: an older
  complete backup with other rows, the expected backup, and a newer one without its manifest (incomplete).
- storage.key and kv-storage.key (0600): the Storage keys of the backup job and of the KV store, derived from the
  synthetic Fleet key, which the fake Storage requires.
- expected.json: the expected backup's time and its drill table's row count and digest.
- images.json: the reference of each service's image, from the repository its release file names and its OCI layout's
  manifest digest.

It prints one JSON line and logs no value.
"""

import argparse
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import fake_storage
import rows
from node_address import ADDRESS
from registry import layout_digest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "packages/py-jobkit/src"))
from jobkit import storage_key  # noqa: E402

# The program of the platform's image (//platform/go/cmd/platform), relative to where Bazel starts this.
PLATFORM_PROGRAM = Path(os.environ.get("PLATFORM_PROGRAM", "platform")).absolute()
STORAGE_INFO = "todofy storage vps-backup v1"
# The KV store's own (kv-store/go/sync/sync.go).
KV_STORAGE_INFO = "todofy storage kv-backup v1"
MANIFEST = "/manifest.json"
EXPECTED_ROWS = 240
INVALID = ".invalid"
# Newsletter's pod reaches the host at the node address the installer fixes; the drill's Router listens there.
ROUTER_URL = "https://" + ADDRESS + ":8443"


def token() -> str:
    return secrets.token_urlsafe(36)


def credentials() -> dict:
    """The installer's private input (tools/vps-bootstrap/config.py credentials), all synthetic.

    The Newsletter settings mirror the production shape (live mode, the server editor, the notes archive through the
    Todofy relay, the Notion journal): Newsletter validates them at start, so the drill fails if that shape stops
    being enough to start it.
    """
    editor, send = token(), token()
    newsletter = {
        "NEWSLETTER_EDITOR_TOKEN": editor,
        "NEWSLETTER_SEND_TOKEN": send,
        "NEWSLETTER_MONITOR_TOKEN": token(),
        "NEWSLETTER_MODE": "live",
        "NEWSLETTER_EDITOR": "codex",
        "NEWSLETTER_MODEL_ROUTER_URL": ROUTER_URL,
        "NEWSLETTER_MODEL_ROUTER_TOKEN": token(),
        "NEWSLETTER_TODOFY": "todofy",
        "TODO_API_BASE": "https://todofy" + INVALID,
        "TODO_API_USER": "drill",
        "TODO_API_PASSWORD": token(),
        "NOTION_MATERIALS_DATA_SOURCE_ID": str(uuid.uuid4()),
        "NOTION_EDITIONS_DATA_SOURCE_ID": str(uuid.uuid4()),
    }
    return {
        "schema_version": 1,
        "newsletter_env": newsletter,
        "trigger_env": {"NEWSLETTER_EDITOR_TOKEN": editor, "NEWSLETTER_SEND_TOKEN": send},
        "platform_env": {},
        "fleet_key": secrets.token_hex(32),
        "services_connector_token": token(),
        "old_paths": {},
    }


def private_write(path: Path, text: str) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as target:
        target.write(text)


def databases(directory: Path, seed: bytes) -> dict[str, Path]:
    """A Newsletter database holding only the drill table, and a release ledger with one synthetic row."""
    directory.mkdir()
    newsletter = directory / "newsletter.sqlite3"
    database = sqlite3.connect(newsletter)
    with database:
        database.execute(rows.SCHEMA)
        database.executemany(f"INSERT INTO {rows.TABLE} VALUES (?, ?, ?, ?)", rows.synthetic(EXPECTED_ROWS, seed))
    database.close()
    platform = directory / "releases.sqlite3"
    database = sqlite3.connect(platform)
    with database:
        database.execute("CREATE TABLE drill_ledger (id INTEGER PRIMARY KEY, note TEXT NOT NULL)")
        database.execute("INSERT INTO drill_ledger (note) VALUES ('synthetic')")
    database.close()
    return {"newsletter": newsletter, "platform": platform}


def platform(
    arguments: list[str], report_key: str, origin: str, sources: dict[str, Path], **more: str
) -> subprocess.CompletedProcess:
    """One run of the platform's program against the Storage at `origin`, with a new record of its jobs."""
    with tempfile.TemporaryDirectory() as scratch:
        return subprocess.run(
            [str(PLATFORM_PROGRAM), *arguments],
            env={
                "FLEET_REPORT_HMAC_KEY": report_key,
                "STORAGE_ORIGIN": origin,
                "BACKUP_DATABASES": ",".join(f"{name}={path}" for name, path in sources.items()),
                "PLATFORM_STATE_DIR": scratch,
                "TMPDIR": scratch,
                **more,
            },
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )


def back_up(storage: fake_storage.Storage, report_key: str, origin: str, sources: dict[str, Path]) -> str:
    """Runs the backup job and answers its manifest's key. A backup is named by the second it starts in, so the run ends
    after that second has: the next one is a new and newer backup."""
    before = set(storage.object_keys())
    started = time.time()
    done = platform(["job", "platform-backup", "--now"], report_key, origin, sources)
    if done.returncode:
        raise ValueError("backup_failed")
    time.sleep(max(0.0, int(started) + 2 - time.time()))
    (manifest,) = [key for key in storage.object_keys() if key.endswith(MANIFEST) and key not in before]
    return manifest


def backups(work: Path, storage: fake_storage.Storage, report_key: str) -> dict:
    """Three backups in Storage's layout: an older complete one, the expected one, a newer incomplete one."""
    server = fake_storage.serve(storage)
    origin = "http://127.0.0.1:" + str(server.server_address[1])
    seeds = {name: secrets.token_bytes(16) for name in ("older", "expected", "incomplete")}
    written = {}
    try:
        with tempfile.TemporaryDirectory(dir=work) as scratch:
            for name, seed in seeds.items():
                written[name] = back_up(storage, report_key, origin, databases(Path(scratch).resolve() / name, seed))
    finally:
        server.shutdown()
        server.server_close()
    # An interrupted backup has its parts and never its manifest, which is written last.
    (storage.root / written["incomplete"]).unlink()
    expected = [
        [rows.encode(value) for value in (row[0], *row)] for row in rows.synthetic(EXPECTED_ROWS, seeds["expected"])
    ]
    return {
        "backup": written["expected"].removeprefix("backups/").removesuffix(MANIFEST),
        "table": rows.TABLE,
        "rows": len(expected),
        "digest": rows.digest(expected),
    }


def images(layouts: dict[str, Path], root: Path = ROOT) -> dict:
    """Each service's image as a release names it: the repository its release file has, pinned by its layout's manifest
    digest."""
    result = {}
    for service, layout in layouts.items():
        declared = (root / "platform/k3s" / service / "release.properties").read_text().splitlines()
        (image,) = [line.removeprefix("image=") for line in declared if line.startswith("image=")]
        repository = image.split("@", 1)[0]
        result[service] = {
            "reference": f"{repository}@{layout_digest(layout)}",
            "repository": repository,
            "layout": str(layout.resolve()),
        }
    return result


def prepare(work: Path, layouts: dict[str, Path], root: Path = ROOT) -> dict:
    work.mkdir(parents=True, exist_ok=True)
    if any(work.iterdir()):
        raise ValueError("work_not_empty")
    private = credentials()
    private_write(work / "credentials.json", json.dumps(private, indent=2) + "\n")
    key = storage_key(private["fleet_key"], STORAGE_INFO)
    private_write(work / "storage.key", key)
    private_write(work / "kv-storage.key", storage_key(private["fleet_key"], KV_STORAGE_INFO))
    for namespace in ("storage", "kv-storage"):
        (work / namespace).mkdir()
    expected = backups(work, fake_storage.Storage(work / "storage", key), private["fleet_key"])
    (work / "expected.json").write_text(json.dumps(expected, indent=2) + "\n")
    (work / "images.json").write_text(json.dumps(images(layouts, root), indent=2) + "\n")
    return expected


def named(value: str) -> tuple[str, Path]:
    service, _, directory = value.partition("=")
    return service, Path(directory)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--layout", type=named, action="append", required=True, metavar="SERVICE=DIR")
    args = parser.parse_args()
    layouts = dict(args.layout)
    for path in (args.work, *layouts.values()):
        if not path.is_absolute():
            raise SystemExit("paths must be absolute (bazel run changes the working directory)")
    expected = prepare(args.work, layouts)
    print(
        json.dumps(
            {"event": "clean_host_drill", "phase": "prepared", "backup": expected["backup"], "rows": expected["rows"]}
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
