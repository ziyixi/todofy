"""Inputs of the clean-host drill (README.md), made without root: synthetic credentials, synthetic off-site backups and
the image references the drill's bundle is rendered with.

`bazel run //tools/vps-bootstrap/drill:prepare_drill -- --work DIR --newsletter-layout DIR --platform-layout DIR`
writes into the new, empty DIR:

- credentials.json (0600): the installer's private input with random synthetic values. Every token is new, nothing is
  a production value, and every outbound address is a reserved `.invalid` name but the Router's: the node address,
  where clean_host.py serves its stand-in (fake_router.py).
- storage/: what Storage's `vps-copies` namespace would hold, written by the backup job's own exporter: an older
  complete backup with other rows, the expected backup, and a newer one without its manifest (incomplete).
- storage.key (0600): the Storage key derived from the synthetic Fleet key, which the fake Storage requires.
- expected.json: the expected backup's time and its drill table's row count and digest.
- images.json: each image's reference, its repository from the cloud profile and its OCI layout's manifest digest.

It prints one JSON line and logs no value.
"""

import argparse
import datetime as dt
import json
import os
import secrets
import sqlite3
import sys
import tempfile
import uuid
from pathlib import Path

import rows
from node_address import ADDRESS
from registry import layout_digest

ROOT = Path(__file__).resolve().parents[3]
# The backup job's own exporter and key derivation, from the platform's source (standard library only).
sys.path.insert(0, str(ROOT / "platform/src"))
sys.path.insert(0, str(ROOT / "packages/py-jobkit/src"))
from personal_cloud.backup.export import MANIFEST, PartStore, prefix_of, run_export  # noqa: E402
from personal_cloud.backup.upload import storage_key  # noqa: E402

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
        "platform_env": {"PLATFORM_DEPLOY_TOKEN": token()},
        "fleet_key": secrets.token_hex(32),
        "connector_token": token(),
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


class WithoutManifest(PartStore):
    """An interrupted backup: its parts, never its manifest."""

    def put(self, key: str, data: bytes) -> None:
        if not key.endswith("/" + MANIFEST):
            super().put(key, data)


def backups(work: Path, storage: Path, now: dt.datetime) -> dict:
    """Three backups in Storage's layout: an older complete one, the expected one, a newer incomplete one."""
    expected_seed = secrets.token_bytes(16)
    plan = (
        ("older", now - dt.timedelta(days=2), secrets.token_bytes(16), PartStore),
        ("expected", now - dt.timedelta(days=1), expected_seed, PartStore),
        ("incomplete", now - dt.timedelta(hours=1), secrets.token_bytes(16), WithoutManifest),
    )
    with tempfile.TemporaryDirectory(dir=work) as scratch:
        for name, started, seed, store in plan:
            sources = databases(Path(scratch) / name, seed)
            run_export(sources, store(storage), started=started, work=Path(scratch))
    expected = [
        [rows.encode(value) for value in (row[0], *row)] for row in rows.synthetic(EXPECTED_ROWS, expected_seed)
    ]
    return {
        "backup": prefix_of(now - dt.timedelta(days=1)).removeprefix("backups/").rstrip("/"),
        "table": rows.TABLE,
        "rows": len(expected),
        "digest": rows.digest(expected),
    }


def images(newsletter: Path, platform: Path, root: Path = ROOT) -> dict:
    """Each image as the bundle names it: the cloud profile's repository, pinned by its layout's manifest digest."""
    sys.path.insert(0, str(root / "tools/cloud-config"))
    from cloud_profile import image_repositories, load_profile

    repositories = image_repositories(load_profile(root))
    result = {}
    for service, layout in (("newsletter", newsletter), ("platform", platform)):
        digest = layout_digest(layout)
        result[service] = {
            "reference": repositories[service] + "@" + digest,
            "repository": repositories[service],
            "layout": str(layout.resolve()),
        }
    return result


def prepare(work: Path, newsletter: Path, platform: Path, root: Path = ROOT) -> dict:
    work.mkdir(parents=True, exist_ok=True)
    if any(work.iterdir()):
        raise ValueError("work_not_empty")
    private = credentials()
    private_write(work / "credentials.json", json.dumps(private, indent=2) + "\n")
    private_write(work / "storage.key", storage_key(private["fleet_key"]))
    storage = work / "storage"
    storage.mkdir()
    expected = backups(work, storage, dt.datetime.now(dt.UTC).replace(microsecond=0))
    (work / "expected.json").write_text(json.dumps(expected, indent=2) + "\n")
    (work / "images.json").write_text(json.dumps(images(newsletter, platform, root), indent=2) + "\n")
    return expected


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--newsletter-layout", type=Path, required=True)
    parser.add_argument("--platform-layout", type=Path, required=True)
    args = parser.parse_args()
    for path in (args.work, args.newsletter_layout, args.platform_layout):
        if not path.is_absolute():
            raise SystemExit("paths must be absolute (bazel run changes the working directory)")
    expected = prepare(args.work, args.newsletter_layout, args.platform_layout)
    print(
        json.dumps(
            {"event": "clean_host_drill", "phase": "prepared", "backup": expected["backup"], "rows": expected["rows"]}
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
