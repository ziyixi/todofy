#!/usr/bin/env python3
"""Bounded, private snapshot collection and offline isolated restore.

Only collect/deletions contact Mail Hero. Restore writes a NEW local directory;
it never imports a live D1 database, publishes R2 objects, or starts a Worker.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hashlib
import hmac
import http.client
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path, PurePosixPath
from typing import IO, Any, NoReturn

PREFIX = "/api/internal/backup"
MAX_JSON = 32 * 1024 * 1024
MAX_OBJECT = 64 * 1024 * 1024
MAX_ENTRIES = 250_000
PART_BYTES = 16 * 1024 * 1024
CHUNK = 1024 * 1024
TABLE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")
HEX = re.compile(r"^[a-f0-9]{64}$")


class BackupError(Exception):
    """A deliberately content-free error suitable for scheduler logs."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise BackupError(code)


def canonical(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_hash(path: str | os.PathLike[str]) -> str:
    result = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(CHUNK), b""):
            result.update(block)
    return result.hexdigest()


def private_directory(path: str | os.PathLike[str]) -> Path:
    path = Path(path).absolute()
    if not path.exists():
        path.mkdir(parents=True, mode=0o700)
    mode = path.lstat().st_mode
    require(stat.S_ISDIR(mode) and not stat.S_ISLNK(mode) and mode & 0o077 == 0, "output_directory_must_be_private")
    return path


def write_private(path: str | os.PathLike[str], data: bytes) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with path.open("xb") as target:
        os.chmod(path, 0o600)
        target.write(data)


def atomic_json(path: str | os.PathLike[str], value: object) -> None:
    path = Path(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".metadata-", delete=False) as target:
        name = target.name
        target.write(canonical(value))
        target.flush()
        os.fsync(target.fileno())
    os.replace(name, path)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> NoReturn:
        raise BackupError("redirect_refused")


class Client:
    def __init__(
        self, origin: str, token: str, access_id: str = "", access_secret: str = "", timeout: float = 90
    ) -> None:
        parsed = urllib.parse.urlsplit(origin)
        require(
            parsed.scheme == "https"
            and parsed.hostname
            and not parsed.username
            and not parsed.password
            and parsed.path in ("", "/")
            and not parsed.query
            and not parsed.fragment,
            "invalid_https_origin",
        )
        require(len(token) >= 32 and not any(c in token for c in "\r\n\0"), "invalid_backup_token")
        require(bool(access_id) == bool(access_secret), "incomplete_access_service_credentials")
        self.origin = origin.rstrip("/")
        self.headers = {"Authorization": "Bearer " + token, "User-Agent": "MailHeroBackup/1.0"}
        if access_id:
            self.headers.update({"CF-Access-Client-Id": access_id, "CF-Access-Client-Secret": access_secret})
        self.opener = urllib.request.build_opener(NoRedirect())
        self.timeout = timeout

    def open(
        self,
        action: str,
        query: Mapping[str, object] | None = None,
        payload: object = None,
        data: bytes | None = None,
        method: str | None = None,
    ) -> http.client.HTTPResponse:
        require(action.startswith("/") and not action.startswith("//") and "?" not in action, "invalid_api_path")
        query = {k: v for k, v in (query or {}).items() if v is not None}
        url = self.origin + PREFIX + action + ("?" + urllib.parse.urlencode(query) if query else "")
        headers = dict(self.headers)
        if payload is not None:
            data = canonical(payload)
            headers["Content-Type"] = "application/json"
        if data is not None:
            headers["Content-Length"] = str(len(data))
        req = urllib.request.Request(
            url, data=data, headers=headers, method=method or ("POST" if data is not None else "GET")
        )
        try:
            return self.opener.open(req, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            exc.close()
            raise BackupError("api_http_" + str(exc.code)) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise BackupError("api_network_failed") from None

    def json(self, action: str, query: Mapping[str, object] | None = None, payload: object = None) -> tuple[Any, bytes]:
        """The decoded JSON body (each caller checks its shape) and the raw bytes it came from."""
        with self.open(action, query, payload) as response:
            raw = response.read(MAX_JSON + 1)
            require(len(raw) <= MAX_JSON, "api_json_budget_exceeded")
            expected = response.headers.get("X-Content-SHA256")
            if expected:
                require(digest(raw) == expected, "api_block_hash_mismatch")
            try:
                result = json.loads(raw)
            except (ValueError, UnicodeError):
                raise BackupError("invalid_api_json") from None
            return result, raw

    def download(
        self,
        action: str,
        query: Mapping[str, object] | None,
        target: IO[bytes] | None,
        expected_size: int,
        *,
        expected_hash: str | None = None,
        expected_etag: str | None = None,
    ) -> str:
        require(isinstance(expected_size, int) and expected_size >= 0, "invalid_object_size")
        size = 0
        checksum = hashlib.sha256()
        with self.open(action, query) as response:
            if expected_etag:
                require(response.headers.get("ETag", "").strip('"') == expected_etag.strip('"'), "object_etag_mismatch")
            while True:
                block = response.read(CHUNK)
                if not block:
                    break
                size += len(block)
                require(size <= expected_size, "object_size_mismatch")
                checksum.update(block)
                if target:
                    target.write(block)
        require(size == expected_size, "object_size_mismatch")
        hexdigest = checksum.hexdigest()
        require(expected_hash is None or hexdigest == expected_hash, "object_sha256_mismatch")
        return hexdigest


def latest_deletions(client: Client) -> dict[str, Any]:
    cursor: str | None = None
    seen: set[str] = set()
    items: dict[str, dict[str, Any]] = {}
    while True:
        page, _ = client.json("/artifacts/deletions", {"cursor": cursor})
        for item in page.get("items", []):
            require(
                isinstance(item, dict) and item.get("scope") in ("raw", "content") and isinstance(item.get("id"), str),
                "invalid_deletion_journal",
            )
            uuid.UUID(item["id"])
            key = item["id"] + ":" + item["scope"]
            if key not in items or item["deleted_at"] > items[key]["deleted_at"]:
                items[key] = item
        require(len(items) <= MAX_ENTRIES, "deletion_journal_budget_exceeded")
        cursor = page.get("cursor") or page.get("next_cursor")
        if not cursor:
            break
        require(cursor not in seen, "deletion_journal_cursor_loop")
        seen.add(cursor)
    return {
        "version": 1,
        "fetched_at": dt.datetime.now(dt.UTC).isoformat(),
        "items": sorted(items.values(), key=lambda item: (item["id"], item["scope"])),
    }


def exported_rows(stage: Path, table: str) -> Iterator[dict[str, Any]]:
    """Stream a table's checked export pages without retaining message content."""
    quote_identifier(table)
    offset = 0
    while True:
        page = json.loads((stage / f"database/{table}/{offset}.json").read_bytes())
        require(
            page.get("table") == table and page.get("offset") == offset and isinstance(page.get("rows"), list),
            "database_page_mismatch",
        )
        yield from page["rows"]
        if page.get("next_offset") is None:
            return
        require(page["next_offset"] == offset + 100, "database_page_cursor_invalid")
        offset += 100


def validate_live_references(
    read_rows: Callable[[str], Iterator[dict[str, Any]]],
    objects: Sequence[dict[str, Any]],
    stage: Path,
    deletions: Sequence[dict[str, Any]] = (),
) -> dict[str, int]:
    """Reject a hash-valid inventory that omits content still referenced by D1.

    Deleted content, expired raw bytes, intentionally omitted attachment copies,
    and explicit event-construction failures do not require nonexistent objects.
    Only counts and content-free error codes leave this function.
    """
    by_key = {item["key"]: item for item in objects}
    require(len(by_key) == len(objects), "duplicate_snapshot_object")
    deleted_ids = {item["id"] for item in deletions if item.get("scope") == "content"}
    expired_raw_ids = {item["id"] for item in deletions if item.get("scope") == "raw"}
    messages: dict[str, bool] = {}
    counts = {"messages": 0, "raw": 0, "parsed": 0, "attachments": 0, "payloads": 0}

    def referenced(key: object, kind: str) -> dict[str, Any]:
        if not (isinstance(key, str) and bool(key) and key in by_key):
            raise BackupError(f"backup_{kind}_reference_missing")
        counts[kind] += 1
        return by_key[key]

    for message in read_rows("messages"):
        message_id = message["id"]
        deleted = bool(message.get("content_deleted_at")) or message_id in deleted_ids
        messages[message_id] = deleted
        counts["messages"] += 1
        if deleted:
            continue
        # Synthetic endpoint tests intentionally have no RFC822 original.
        if (
            not message.get("raw_expired_at")
            and message_id not in expired_raw_ids
            and (message.get("origin", "cloudflare") != "synthetic_test" or message.get("raw_key"))
        ):
            referenced(message.get("raw_key"), "raw")
        parsed_key = message.get("parsed_key")
        if parsed_key or message.get("parse_state") == "ready":
            parsed = referenced(parsed_key, "parsed")
            try:
                content = json.loads((stage / parsed["path"]).read_bytes())
            except (ValueError, UnicodeError):
                raise BackupError("backup_parsed_reference_invalid") from None
            require(
                isinstance(content, dict) and isinstance(content.get("attachments"), list),
                "backup_parsed_reference_invalid",
            )
            for attachment in content["attachments"]:
                require(isinstance(attachment, dict), "backup_attachment_reference_invalid")
                if attachment.get("storage_status") == "omitted":
                    continue
                referenced(attachment.get("r2_key"), "attachments")
    for delivery in read_rows("deliveries"):
        require(delivery["message_id"] in messages, "backup_delivery_message_missing")
        if messages[delivery["message_id"]]:
            continue
        key = delivery.get("payload_key")
        # A delivery that failed as it was created stored no payload; the owner may have cancelled it since.
        if key is None and (delivery.get("state"), delivery.get("last_error")) in (
            ("failed", "invalid_payload"),
            ("failed", "message_needs_review"),
            ("cancelled", "cancelled_by_owner"),
        ):
            require(
                delivery.get("payload_size_bytes") == 0 and delivery.get("payload_sha256") == digest(b""),
                "backup_payload_reference_missing",
            )
            continue
        item = referenced(key, "payloads")
        require(
            item["sha256"] == delivery.get("payload_sha256") and item["size"] == delivery.get("payload_size_bytes"),
            "backup_payload_reference_mismatch",
        )
    return counts


def collect_snapshot(client: Client, stage: Path, lease_seconds: int = 1800) -> dict[str, Any]:
    """Returns a verified local snapshot while keeping the lease active."""
    status, _ = client.json("/begin", payload={"lease_seconds": lease_seconds})
    backup_id = status.get("backup_id")
    uuid.UUID(backup_id)
    try:
        while status.get("state") != "ready":
            require(
                status.get("state") in ("draining", "settling") and status.get("backup_id") == backup_id,
                "backup_lease_not_ready",
            )
            require(time.time() * 1000 < status["expires_at"], "backup_lease_expired")
            time.sleep(2)
            status, _ = client.json("/status")
        common = {"backup_id": backup_id}
        blocks: dict[str, dict[str, object]] = {}

        def save_block(action: str, name: str, query: Mapping[str, object] | None = None) -> Any:
            value, raw = client.json(action, {**common, **(query or {})})
            require(canonical(value) == raw, "noncanonical_backup_block")
            write_private(stage / name, raw)
            blocks[name] = {"name": name, "sha256": digest(raw), "bytes": len(raw)}
            return value

        save_block("/control", "control.json")
        schema = save_block("/database-schema", "database-schema.json")
        for table in schema["tables"]:
            require(isinstance(table, str) and TABLE.fullmatch(table), "invalid_table_name")
            offset = 0
            while True:
                name = f"database/{table}/{offset}.json"
                page = save_block("/database", name, {"table": table, "offset": offset})
                require(
                    page["table"] == table and page["offset"] == offset and len(page["rows"]) <= 100,
                    "invalid_database_page",
                )
                next_offset = page["next_offset"]
                if next_offset is None:
                    break
                require(next_offset == offset + 100 and len(page["rows"]) == 100, "invalid_database_cursor")
                offset = next_offset
                require(len(blocks) <= MAX_ENTRIES, "database_page_budget_exceeded")
        cursor: str | None = None
        seen_cursors: set[str] = set()
        objects: dict[str, dict[str, Any]] = {}
        while True:
            page, _ = client.json("/objects", {**common, "cursor": cursor})
            for item in page["objects"]:
                key = item["key"]
                require(
                    isinstance(key, str) and key not in objects and 0 <= item["size"] <= MAX_OBJECT,
                    "invalid_snapshot_object",
                )
                path = "objects/" + digest(key.encode("utf-8"))
                with (stage / path).open("xb") as target:
                    checksum = client.download(
                        "/object", {**common, "key": key}, target, item["size"], expected_etag=item["etag"]
                    )
                objects[key] = {**item, "path": path, "sha256": checksum}
            require(len(objects) <= MAX_ENTRIES, "object_count_budget_exceeded")
            if page["complete"]:
                break
            cursor = page["next_cursor"]
            require(cursor and cursor not in seen_cursors, "object_cursor_loop")
            seen_cursors.add(cursor)
        exported, _ = client.json("/manifest", common)
        manifest = exported["manifest"]
        manifest_hash = exported["manifest_sha256"]
        require(
            digest(canonical(manifest)) == manifest_hash and manifest["backup_id"] == backup_id,
            "manifest_hash_mismatch",
        )
        require(
            len(manifest["blocks"]) == len(blocks) and len(manifest["objects"]) == len(objects),
            "manifest_count_mismatch",
        )
        for block in manifest["blocks"]:
            require(
                block["name"] in blocks
                and all(block[k] == blocks[block["name"]][k] for k in ("name", "sha256", "bytes")),
                "manifest_block_mismatch",
            )
        for item in manifest["objects"]:
            require(
                item["key"] in objects and all(objects[item["key"]][k] == v for k, v in item.items()),
                "manifest_object_mismatch",
            )
        write_private(stage / "manifest.json", canonical(manifest))
        deletion_journal = latest_deletions(client)
        write_private(stage / "snapshot-deletions.json", canonical(deletion_journal))
        index: dict[str, Any] = {
            "version": 1,
            "backup_id": backup_id,
            "manifest_sha256": manifest_hash,
            "objects": list(objects.values()),
            "created_at": status["created_at"],
            "credential_key_included": False,
        }
        index["reference_validation"] = validate_live_references(
            lambda table: exported_rows(stage, table), index["objects"], stage, deletion_journal["items"]
        )
        write_private(stage / "bundle.json", canonical(index))
        return index
    except BaseException:
        call_quietly(client, "/cancel", {"backup_id": backup_id})
        raise


def call_quietly(client: Client, path: str, payload: object) -> None:
    """Cancel or abort while another error propagates: best effort, so a failure here never replaces that error."""
    with contextlib.suppress(Exception):
        client.json(path, payload=payload)


def create_archive(stage: Path, path: str | os.PathLike[str]) -> None:
    with tarfile.open(path, "w:gz", compresslevel=6) as archive:
        for file in sorted(stage.rglob("*")):
            if file.is_file():
                archive.add(file, arcname=file.relative_to(stage).as_posix(), recursive=False)


def add_key_envelope(stage: Path, index: dict[str, Any], path: str | os.PathLike[str] | None) -> None:
    """Optional independently encrypted escrow; never accept an app key string."""
    if not path:
        return
    envelope = Path(path).read_bytes()
    require(
        0 < len(envelope) <= 1024 * 1024 and not re.fullmatch(rb"\s*[a-fA-F0-9]{64}\s*", envelope),
        "encrypted_credential_key_envelope_required",
    )
    # GPG public-key-encrypted data starts with a packet header (binary) or the
    # standard message armor. Plain JSON/hex/text is never a valid envelope.
    require(
        envelope[0] & 0x80 or envelope.startswith(b"-----BEGIN PGP MESSAGE-----"),
        "encrypted_credential_key_envelope_required",
    )
    write_private(stage / "credential-key.gpg", envelope)
    index["credential_key_envelope"] = {
        "path": "credential-key.gpg",
        "sha256": digest(envelope),
        "bytes": len(envelope),
    }
    atomic_json(stage / "bundle.json", index)


def run_gpg(args: list[str], *, stdout: int) -> subprocess.CompletedProcess[bytes]:
    try:
        result = subprocess.run(
            ["gpg", "--batch", "--no-tty", *args], stdout=stdout, stderr=subprocess.PIPE, check=False
        )
    except OSError:
        raise BackupError("gpg_unavailable") from None
    require(result.returncode == 0, "gpg_operation_failed")
    return result


def encrypt_archive(
    plain: str | os.PathLike[str],
    encrypted: str | os.PathLike[str],
    public_key: str | os.PathLike[str],
    fingerprint: str,
) -> None:
    fingerprint = fingerprint.replace(" ", "").upper()
    require(re.fullmatch(r"(?:[0-9A-F]{40}|[0-9A-F]{64})", fingerprint), "invalid_recipient_fingerprint")
    # Require an ASCII-armored public export. Refuse a private export before
    # asking GPG to import it, so a secret key never enters the collector keyring.
    key_data = Path(public_key).read_bytes()
    require(
        len(key_data) <= 1024 * 1024
        and b"-----BEGIN PGP PUBLIC KEY BLOCK-----" in key_data
        and b"PRIVATE KEY" not in key_data
        and b"SECRET KEY" not in key_data,
        "public_key_export_required",
    )
    with tempfile.TemporaryDirectory(prefix="mailhero-public-key-") as home:
        os.chmod(home, 0o700)
        run_gpg(["--homedir", home, "--import", str(public_key)], stdout=subprocess.DEVNULL)
        listing = run_gpg(
            ["--homedir", home, "--with-colons", "--fingerprint", "--list-keys"], stdout=subprocess.PIPE
        ).stdout.decode()
        require(
            any(line.startswith("fpr:") and line.split(":")[9] == fingerprint for line in listing.splitlines()),
            "recipient_key_mismatch",
        )
        secrets = run_gpg(["--homedir", home, "--with-colons", "--list-secret-keys"], stdout=subprocess.PIPE).stdout
        require(not any(line.startswith(b"sec:") for line in secrets.splitlines()), "private_key_refused_on_collector")
        run_gpg(
            [
                "--homedir",
                home,
                "--trust-model",
                "always",
                "--recipient",
                fingerprint,
                "--output",
                str(encrypted),
                "--encrypt",
                str(plain),
            ],
            stdout=subprocess.DEVNULL,
        )


def upload_verified(client: Client, encrypted: Path, index: Mapping[str, Any], receipt_key: str) -> dict[str, Any]:
    size, checksum = encrypted.stat().st_size, file_hash(encrypted)
    data, _ = client.json(
        "/artifacts/begin",
        payload={
            "backup_id": index["backup_id"],
            "manifest_sha256": index["manifest_sha256"],
            "sha256": checksum,
            "size_bytes": size,
        },
    )
    key, upload_id = data["key"], data["upload_id"]
    require(data["part_size"] == PART_BYTES, "unsupported_upload_part_size")
    complete = False
    try:
        parts: list[dict[str, Any]] = []
        with encrypted.open("rb") as source:
            for part_number, block in enumerate(iter(lambda: source.read(PART_BYTES), b""), 1):
                with client.open(
                    "/artifacts/part",
                    {"key": key, "upload_id": upload_id, "part_number": part_number},
                    data=block,
                    method="PUT",
                ) as response:
                    part = json.loads(response.read(16 * 1024))
                require(
                    part.get("partNumber") == part_number and isinstance(part.get("etag"), str), "invalid_upload_part"
                )
                parts.append(part)
        uploaded, _ = client.json("/artifacts/complete", payload={"key": key, "upload_id": upload_id, "parts": parts})
        require(
            uploaded["key"] == key
            and uploaded["size_bytes"] == size
            and uploaded["sha256"] == checksum
            and uploaded["manifest_sha256"] == index["manifest_sha256"],
            "uploaded_archive_metadata_mismatch",
        )
        complete = True
        client.download("/artifacts/object", {"key": key}, None, size, expected_hash=checksum)
        receipt = {
            "backup_id": index["backup_id"],
            "manifest_sha256": index["manifest_sha256"],
            "remote_locator": key,
            "verified_at": dt.datetime.now(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        require(HEX.fullmatch(receipt_key.lower()), "invalid_backup_receipt_key")
        mac = hmac.new(bytes.fromhex(receipt_key), canonical(receipt), hashlib.sha256).hexdigest()
        finished, _ = client.json(
            "/finish",
            payload={
                "backup_id": index["backup_id"],
                "manifest_sha256": index["manifest_sha256"],
                "receipt": receipt,
                "receipt_mac": mac,
            },
        )
        require(finished.get("state") == "remote_verified", "backup_finish_not_confirmed")
        return {**receipt, "archive_sha256": checksum, "archive_bytes": size}
    finally:
        if not complete:
            call_quietly(client, "/artifacts/abort", {"key": key, "upload_id": upload_id})


def quote_identifier(value: str) -> str:
    require(isinstance(value, str) and TABLE.fullmatch(value), "invalid_sql_identifier")
    return '"' + value + '"'


def rotate_local(output: Path) -> None:
    """Prune verified encrypted archives only, after another verified success."""
    records: list[tuple[dt.datetime, Path]] = []
    for path in output.glob("*.tar.gz.gpg.receipt.json"):
        require(not path.is_symlink(), "unsafe_local_receipt")
        value = json.loads(path.read_bytes())
        date = dt.datetime.fromisoformat(value["verified_at"])
        records.append((date, path))
    keep: set[Path] = set()
    days: set[dt.date] = set()
    weeks: set[tuple[int, int]] = set()
    for date, path in sorted(records, reverse=True):
        day, week = date.date(), date.isocalendar()[:2]
        if day not in days and len(days) < 7:
            days.add(day)
            keep.add(path)
        if week not in weeks and len(weeks) < 4:
            weeks.add(week)
            keep.add(path)
    for _, path in records:
        if path not in keep:
            archive = path.with_name(path.name.removesuffix(".receipt.json"))
            if archive.exists():
                archive.unlink()
            path.unlink()


def verify_archive(path: str | os.PathLike[str], stage: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    """Extract only regular files into a private, disposable directory."""
    files: set[str] = set()
    total = 0
    with tarfile.open(path, "r:gz") as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            require(
                member.isfile()
                and not name.is_absolute()
                and ".." not in name.parts
                and str(name) == member.name
                and member.name not in files,
                "unsafe_archive_entry",
            )
            require(member.size <= MAX_OBJECT, "archive_entry_budget_exceeded")
            files.add(member.name)
            total += member.size
            require(len(files) <= MAX_ENTRIES and total <= 16 * 1024**3, "archive_budget_exceeded")
            source = archive.extractfile(member)
            if source is None:  # a regular file member always has a body; this narrows the type
                raise BackupError("unsafe_archive_entry")
            target = stage / member.name
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with target.open("xb") as output:
                shutil.copyfileobj(source, output, CHUNK)
    index = json.loads((stage / "bundle.json").read_bytes())
    manifest = json.loads((stage / "manifest.json").read_bytes())
    require(
        index["version"] == 1
        and manifest["version"] == 1
        and index["credential_key_included"] is False
        and manifest["credential_key_included"] is False,
        "unsupported_backup_version",
    )
    require(
        index["backup_id"] == manifest["backup_id"] and digest(canonical(manifest)) == index["manifest_sha256"],
        "manifest_hash_mismatch",
    )
    expected = {"bundle.json", "manifest.json", "snapshot-deletions.json"}
    if index.get("credential_key_envelope"):
        envelope = index["credential_key_envelope"]
        require(
            envelope.get("path") == "credential-key.gpg"
            and envelope["path"] in files
            and (stage / envelope["path"]).stat().st_size == envelope["bytes"]
            and file_hash(stage / envelope["path"]) == envelope["sha256"],
            "credential_key_envelope_corrupt",
        )
        expected.add(envelope["path"])
    for block in manifest["blocks"]:
        file = stage / block["name"]
        require(
            block["name"] in files and file.stat().st_size == block["bytes"] and file_hash(file) == block["sha256"],
            "backup_block_corrupt",
        )
        expected.add(block["name"])
    objects = {item["key"]: item for item in index["objects"]}
    require(len(objects) == len(index["objects"]) == len(manifest["objects"]), "backup_object_count_mismatch")
    for item in manifest["objects"]:
        local = objects.get(item["key"])
        if not (
            local
            and all(local.get(k) == v for k, v in item.items())
            and local["path"] == "objects/" + digest(item["key"].encode())
        ):
            raise BackupError("backup_object_metadata_mismatch")
        file = stage / local["path"]
        require(
            local["path"] in files and file.stat().st_size == item["size"] and file_hash(file) == local["sha256"],
            "backup_object_corrupt",
        )
        expected.add(local["path"])
    require(expected == files, "untracked_archive_entry")
    return index, manifest


def _restore_authorizer(
    action: int, first: str | None, second: str | None, _database: str | None, _trigger: str | None
) -> int:
    """Refuse attachment and extension side effects while a restore replays an archive's SQL."""
    if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH):
        return sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_FUNCTION and str(second).lower() in ("load_extension", "readfile", "writefile"):
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def _insert_table_pages(conn: sqlite3.Connection, table: str, extracted: Path) -> None:
    """Insert one table's exported pages of 100 rows, following their offsets."""
    quote_identifier(table)
    offset = 0
    while True:
        page = json.loads((extracted / f"database/{table}/{offset}.json").read_bytes())
        require(page["table"] == table and page["offset"] == offset, "database_page_mismatch")
        for row in page["rows"]:
            columns = list(row)
            values = [row[column] for column in columns]
            require(
                all(value is None or isinstance(value, (str, int, float)) for value in values),
                "unsupported_database_value",
            )
            names, marks = ",".join(quote_identifier(c) for c in columns), ",".join("?" for _ in columns)
            conn.execute(f"INSERT INTO {quote_identifier(table)} ({names}) VALUES ({marks})", values)
        if page["next_offset"] is None:
            break
        require(page["next_offset"] == offset + 100, "database_page_cursor_invalid")
        offset += 100


def _load_database(conn: sqlite3.Connection, schema: dict[str, Any], extracted: Path) -> None:
    """Create the tables, insert their rows, then create the indexes, triggers and views, and check the result."""
    conn.execute("PRAGMA foreign_keys=OFF")
    for item in schema["schema"]:
        require(
            item["type"] in ("table", "index", "trigger", "view") and isinstance(item["sql"], str),
            "unsupported_schema_entry",
        )
        # sqlite_schema exports CREATE statements only. Prohibit external
        # attachment/extension side effects even in an altered archive.
        require(re.match(r"^CREATE\s+", item["sql"], re.IGNORECASE), "invalid_schema_sql")
        if item["type"] == "table":
            conn.execute(item["sql"])
    for table in schema["tables"]:
        _insert_table_pages(conn, table, extracted)
    for item in schema["schema"]:
        if item["type"] != "table":
            conn.execute(item["sql"])
    conn.commit()
    require(
        conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        and not conn.execute("PRAGMA foreign_key_check").fetchall(),
        "restored_database_invalid",
    )


def _pause_sending(conn: sqlite3.Connection, tables: list[str]) -> None:
    """Never restore a database that can send merely by booting a Worker."""
    conn.execute("UPDATE app_settings SET send_paused=1 WHERE id=1")
    if "webhook_endpoints" in tables:
        conn.execute("UPDATE webhook_endpoints SET paused=1")
    if "deliveries" in tables:
        conn.execute(
            "UPDATE deliveries SET state='failed',last_error='restore_reconciliation_required',"
            "claim_token=NULL,lease_until=NULL WHERE state='sending'"
        )


def _restore_deletions(
    conn: sqlite3.Connection, extracted: Path, manifest: dict[str, Any], deletion_journal: str | os.PathLike[str] | None
) -> list[dict[str, Any]]:
    """The snapshot's deletion journal, the database's own tombstones and the latest journal when given."""
    captured = json.loads((extracted / "snapshot-deletions.json").read_bytes())
    require(
        captured.get("version") == 1 and isinstance(captured.get("items"), list),
        "invalid_snapshot_deletion_journal",
    )
    # A source tombstone can precede its external journal write or R2
    # purge. Apply the database's own tombstones as well as the journal.
    deletions = captured["items"] + [
        {"id": row[0], "scope": "content" if row[1] else "raw", "deleted_at": row[1] or row[2]}
        for row in conn.execute(
            "SELECT id,content_deleted_at,raw_expired_at FROM messages"
            " WHERE content_deleted_at IS NOT NULL OR raw_expired_at IS NOT NULL"
        )
    ]
    if deletion_journal:
        journal = json.loads(Path(deletion_journal).read_bytes())
        require(
            journal.get("version") == 1 and isinstance(journal.get("items"), list),
            "invalid_latest_deletion_journal",
        )
        require(
            isinstance(journal.get("fetched_at"), str)
            and dt.datetime.fromisoformat(journal["fetched_at"]) >= dt.datetime.fromisoformat(manifest["cut_at"]),
            "latest_deletion_journal_predates_snapshot",
        )
        deletions = deletions + journal["items"]
    return deletions


def _purge_content(
    conn: sqlite3.Connection,
    item: dict[str, Any],
    row: tuple[Any, ...],
    *,
    tables: list[str],
    index: dict[str, Any],
    extracted: Path,
) -> set[str]:
    """Drop a content-deleted message's parsed body, attachments and payloads; the object keys it excludes."""
    excluded: set[str] = set()
    if row[1]:
        parsed = next((obj for obj in index["objects"] if obj["key"] == row[1]), None)
        if parsed:
            body = json.loads((extracted / parsed["path"]).read_bytes())
            excluded.update(a["r2_key"] for a in body.get("attachments", []) if a.get("r2_key"))
        excluded.add(row[1])
    if "deliveries" in tables:
        excluded.update(
            row[0]
            for row in conn.execute("SELECT payload_key FROM deliveries WHERE message_id=?", (item["id"],))
            if row[0]
        )
        excluded.update(
            f"payload/{row[0]}.json"
            for row in conn.execute("SELECT event_id FROM deliveries WHERE message_id=?", (item["id"],))
        )
        conn.execute(
            "UPDATE deliveries SET payload_key=NULL,payload_size_bytes=0,"
            "state=CASE WHEN state='delivered' THEN state ELSE 'cancelled' END WHERE message_id=?",
            (item["id"],),
        )
    conn.execute(
        "UPDATE messages SET content_deleted_at=?,raw_key=NULL,parsed_key=NULL,subject=NULL,"
        "from_text=NULL,search_text=NULL,has_attachment=0,parse_error=NULL,parsed_size_bytes=0,"
        "content_bytes=0,claim_token=NULL,lease_until=NULL WHERE id=?",
        (item["deleted_at"], item["id"]),
    )
    if "message_search" in tables:
        conn.execute("DELETE FROM message_search WHERE message_id=?", (item["id"],))
    if "delivery_attempts" in tables:
        conn.execute(
            "UPDATE delivery_attempts SET response_preview=NULL"
            " WHERE event_id IN(SELECT event_id FROM deliveries WHERE message_id=?)",
            (item["id"],),
        )
    return excluded


def _apply_deletion(
    conn: sqlite3.Connection, item: dict[str, Any], *, tables: list[str], index: dict[str, Any], extracted: Path
) -> set[str]:
    """Apply one deletion entry to the restored database; the object keys it excludes from the restore."""
    require(item.get("scope") in ("raw", "content"), "invalid_deletion_scope")
    uuid.UUID(item["id"])
    excluded = {f"raw/{item['id']}.eml"}
    if "ingest_receipts" in tables:
        excluded.update(
            f"raw/{row[0]}.eml"
            for row in conn.execute("SELECT external_id FROM ingest_receipts WHERE message_id=?", (item["id"],))
        )
    if item["scope"] == "content":
        excluded.update(obj["key"] for obj in index["objects"] if obj["key"].startswith(f"parsed/{item['id']}/"))
    row = conn.execute("SELECT raw_key,parsed_key FROM messages WHERE id=?", (item["id"],)).fetchone()
    if not row:
        return excluded
    if row[0]:
        excluded.add(row[0])
    if item["scope"] == "content":
        excluded |= _purge_content(conn, item, row, tables=tables, index=index, extracted=extracted)
    else:
        conn.execute(
            "UPDATE messages SET raw_expired_at=?,"
            "content_bytes=max(0,content_bytes-CASE WHEN raw_key IS NULL THEN 0 ELSE size_bytes END),"
            "raw_key=NULL WHERE id=?",
            (item["deleted_at"], item["id"]),
        )
    return excluded


def _recompute_accounting(conn: sqlite3.Connection) -> None:
    """This is a fresh isolated object set, not a continuation of an interrupted source purge. Recompute logical
    accounting from the surviving records; DO capacity state remains diagnostic-only."""
    conn.execute(
        "UPDATE messages SET pending_delete_bytes=0,content_purge_pending=0,raw_capacity_pending_key=NULL,"
        "raw_capacity_remaining_bytes=NULL"
    )
    conn.execute(
        "UPDATE messages SET raw_purged_at=COALESCE(raw_purged_at,raw_expired_at)"
        " WHERE raw_expired_at IS NOT NULL AND raw_key IS NULL"
    )
    conn.execute(
        "UPDATE app_settings SET logical_bytes=COALESCE((SELECT sum(content_bytes) FROM messages),0)"
        "+COALESCE((SELECT sum(payload_size_bytes) FROM deliveries),0) WHERE id=1"
    )
    conn.commit()


def _stage_objects(index: dict[str, Any], excluded: set[str], extracted: Path, stage: Path) -> list[dict[str, Any]]:
    """Copy the objects that survive the deletions into stage/r2 and list them."""
    r2 = stage / "r2"
    r2.mkdir(mode=0o700)
    objects = []
    for item in index["objects"]:
        if item["key"] in excluded:
            continue
        leaf = Path(item["path"]).name
        shutil.copyfile(extracted / item["path"], r2 / leaf)
        objects.append({**item, "path": "r2/" + leaf})
    write_private(stage / "r2-objects.json", canonical({"version": 1, "objects": objects}))
    return objects


def restore_archive(
    plain_archive: str | os.PathLike[str],
    destination: str | os.PathLike[str],
    deletion_journal: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    destination = Path(destination).absolute()
    require(not destination.exists(), "restore_destination_must_be_new")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".mailhero-restore-") as temporary:
        stage = Path(temporary)
        extracted = stage / "snapshot"
        extracted.mkdir(mode=0o700)
        index, manifest = verify_archive(plain_archive, extracted)
        schema = json.loads((extracted / "database-schema.json").read_bytes())
        tables = schema["tables"]
        require(
            set(tables) == {item["name"] for item in schema["schema"] if item["type"] == "table"},
            "schema_table_mismatch",
        )
        database = stage / "database.sqlite"
        conn = sqlite3.connect(database)
        if hasattr(conn, "enable_load_extension"):
            conn.enable_load_extension(False)
        conn.set_authorizer(_restore_authorizer)
        try:
            _load_database(conn, schema, extracted)
            _pause_sending(conn, tables)
            deletions = _restore_deletions(conn, extracted, manifest, deletion_journal)
            excluded: set[str] = set()
            for item in deletions:
                excluded |= _apply_deletion(conn, item, tables=tables, index=index, extracted=extracted)
            _recompute_accounting(conn)

            def restored_rows(table: str) -> Iterator[dict[str, Any]]:
                cursor = conn.execute(f"SELECT * FROM {quote_identifier(table)}")
                columns = [item[0] for item in cursor.description]
                for row in cursor:
                    yield dict(zip(columns, row, strict=True))

            reference_validation = validate_live_references(
                restored_rows, [item for item in index["objects"] if item["key"] not in excluded], extracted
            )
            write_private(stage / "database.sql", ("\n".join(conn.iterdump()) + "\n").encode())
        finally:
            conn.close()
        objects = _stage_objects(index, excluded, extracted, stage)
        shutil.copyfile(extracted / "control.json", stage / "coordinator-control.json")
        if index.get("credential_key_envelope"):
            shutil.copyfile(extracted / "credential-key.gpg", stage / "credential-key.gpg")
        state = {
            "version": 1,
            "backup_id": index["backup_id"],
            "manifest_sha256": index["manifest_sha256"],
            "state": "isolated_requires_reconciliation" if deletion_journal else "quarantined_missing_latest_deletions",
            "force_send_paused": True,
            "maintenance_mode": True,
            "do_alarm_restored": False,
            "credential_key_included": False,
            "deletion_entries_applied": len(deletions),
            "credential_key_envelope_available": bool(index.get("credential_key_envelope")),
            "objects_restored": len(objects),
            "activation_allowed": False,
        }
        state["reference_validation"] = reference_validation
        write_private(stage / "restore-state.json", canonical(state))
        shutil.rmtree(extracted)
        os.rename(stage, destination)
    return state


def collect(args: argparse.Namespace) -> None:
    output = private_directory(args.output)
    receipt_key = os.environ.get("BACKUP_RECEIPT_KEY", "")
    require(HEX.fullmatch(receipt_key.lower()), "invalid_backup_receipt_key")
    require(shutil.which("gpg"), "gpg_unavailable")
    client = Client(
        args.origin,
        os.environ.get("BACKUP_TOKEN", ""),
        os.environ.get("CF_ACCESS_CLIENT_ID", ""),
        os.environ.get("CF_ACCESS_CLIENT_SECRET", ""),
    )
    backup_id = None
    try:
        with tempfile.TemporaryDirectory(dir=output, prefix=".snapshot-") as temporary:
            stage = Path(temporary) / "snapshot"
            stage.mkdir(mode=0o700)
            (stage / "objects").mkdir(mode=0o700)
            index = collect_snapshot(client, stage, args.lease_seconds)
            backup_id = index["backup_id"]
            add_key_envelope(stage, index, args.credential_key_envelope)
            plain = Path(temporary) / "snapshot.tar.gz"
            create_archive(stage, plain)
            name = index["created_at"][:10] + "-" + backup_id + ".tar.gz.gpg"
            encrypted = output / name
            encrypt_archive(plain, encrypted, args.public_key_file, args.recipient)
            receipt = upload_verified(client, encrypted, index, receipt_key)
            atomic_json(output / (name + ".receipt.json"), receipt)
            atomic_json(output / "latest-success.json", receipt)
            atomic_json(output / "latest-deletions.json", latest_deletions(client))
            client.json(
                "/artifacts/prune", payload={"backup_id": backup_id, "manifest_sha256": index["manifest_sha256"]}
            )
            rotate_local(output)
            print(
                json.dumps(
                    {"backup_id": backup_id, "state": "remote_verified", "archive_bytes": receipt["archive_bytes"]}
                )
            )
    except BaseException:
        if backup_id:
            call_quietly(client, "/cancel", {"backup_id": backup_id})
        raise


def main() -> int:
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    c = commands.add_parser(
        "collect", help="Collect, public-key encrypt, upload, read-back verify and finish a snapshot"
    )
    c.add_argument("--origin", required=True)
    c.add_argument("--output", required=True, type=Path)
    c.add_argument("--public-key-file", required=True, type=Path)
    c.add_argument("--recipient", required=True, help="Pinned full GPG encryption recipient fingerprint")
    c.add_argument(
        "--credential-key-envelope",
        type=Path,
        help="Optional already public-key-encrypted CREDENTIAL_KEY escrow; never plaintext",
    )
    c.add_argument("--lease-seconds", type=int, choices=range(30, 1801), default=1800, metavar="30..1800")
    d = commands.add_parser("deletions", help="Fetch the latest independent deletion ledger for an isolated restore")
    d.add_argument("--origin", required=True)
    d.add_argument("--output", required=True, type=Path)
    r = commands.add_parser(
        "restore", help="On the recovery device, decrypt and restore into a NEW isolated local directory"
    )
    r.add_argument("--archive", required=True, type=Path)
    r.add_argument("--archive-sha256", help="Expected encrypted archive SHA-256 from the verified independent receipt")
    r.add_argument("--destination", required=True, type=Path)
    r.add_argument("--latest-deletions", type=Path)
    r.add_argument("--gpg-home", type=Path, help="Recovery device keyring; never copy its private key to the collector")
    args = parser.parse_args()
    try:
        if args.command == "collect":
            collect(args)
        elif args.command == "deletions":
            client = Client(
                args.origin,
                os.environ.get("BACKUP_TOKEN", ""),
                os.environ.get("CF_ACCESS_CLIENT_ID", ""),
                os.environ.get("CF_ACCESS_CLIENT_SECRET", ""),
            )
            private_directory(args.output.parent)
            atomic_json(args.output, latest_deletions(client))
            print('{"state":"deletion_journal_saved"}')
        else:
            require(not args.destination.exists(), "restore_destination_must_be_new")
            if args.archive_sha256:
                require(
                    HEX.fullmatch(args.archive_sha256) and file_hash(args.archive) == args.archive_sha256,
                    "encrypted_archive_hash_mismatch",
                )
            with tempfile.TemporaryDirectory(prefix="mailhero-recovery-") as temporary:
                plain = Path(temporary) / "snapshot.tar.gz"
                home = ["--homedir", str(args.gpg_home)] if args.gpg_home else []
                run_gpg([*home, "--output", str(plain), "--decrypt", str(args.archive)], stdout=subprocess.DEVNULL)
                print(json.dumps(restore_archive(plain, args.destination, args.latest_deletions)))
    except (BackupError, ValueError, KeyError, TypeError, OSError, sqlite3.Error, tarfile.TarError) as exc:
        code = str(exc) if isinstance(exc, BackupError) else "backup_local_validation_failed"
        print(json.dumps({"error": code}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
