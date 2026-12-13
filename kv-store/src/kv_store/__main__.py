"""CLI entry point for `kv-store`: `serve`, `flush-delta`, `snapshot-base`, `restore`, and `identity`."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

import uvicorn
from jobkit import StorageObjects

from kv_store.auth import BUILD_INFO_FILE, TokenPolicy
from kv_store.engine import DEFAULT_MAX_LOCAL_BLOB_BYTES, KvEngine
from kv_store.server import create_app
from kv_store.sync import (
    flush_delta,
    kv_storage_key,
    make_remote_blob_fetcher,
    restore_from_storage,
    snapshot_base,
)


def _data_dir(arg: str | None) -> Path:
    return Path(arg or os.environ.get("KV_DATA_DIR", "/data/kv-store"))


def _storage_client() -> StorageObjects:
    origin = os.environ.get("KV_STORAGE_ORIGIN", "").strip().rstrip("/")
    report_key = os.environ.get("FLEET_REPORT_HMAC_KEY", "").strip()
    key = os.environ.get("KV_BACKUP_KEY", "").strip() or kv_storage_key(report_key)
    return StorageObjects(origin, key)


def _optional_storage_client() -> StorageObjects | None:
    origin = os.environ.get("KV_STORAGE_ORIGIN", "").strip().rstrip("/")
    report_key = os.environ.get("FLEET_REPORT_HMAC_KEY", "").strip()
    key = os.environ.get("KV_BACKUP_KEY", "").strip()
    if not origin or (not key and not report_key):
        return None
    return StorageObjects(origin, key or kv_storage_key(report_key))


def _load_policy() -> TokenPolicy:
    policy_file = os.environ.get("KV_TOKEN_POLICY_FILE", "").strip()
    if policy_file:
        return TokenPolicy.from_file(Path(policy_file))
    inline = os.environ.get("KV_TOKEN_POLICY_JSON", "").strip()
    if inline:
        return TokenPolicy.from_json(inline)
    derived_namespaces = os.environ.get("KV_DERIVED_NAMESPACES", "").strip()
    report_key = os.environ.get("FLEET_REPORT_HMAC_KEY", "").strip()
    if derived_namespaces and report_key:
        previous_key = os.environ.get("FLEET_REPORT_HMAC_KEY_PREVIOUS", "").strip() or None
        return TokenPolicy.from_derived_namespaces(
            report_key,
            derived_namespaces.split(","),
            previous_report_key=previous_key,
        )
    raise SystemExit(
        "KV_TOKEN_POLICY_FILE, KV_TOKEN_POLICY_JSON, or (KV_DERIVED_NAMESPACES + FLEET_REPORT_HMAC_KEY) is required"
    )


async def _serve_dual(
    engine: KvEngine,
    policy: TokenPolicy,
    *,
    public_port: int,
    internal_port: int,
    storage: StorageObjects | None,
) -> None:
    fetcher = make_remote_blob_fetcher(storage) if storage is not None else None
    public_app = create_app(engine, policy, require_access=True, blob_fetcher=fetcher)
    internal_app = create_app(engine, policy, require_access=False, blob_fetcher=fetcher)
    pub_server = uvicorn.Server(uvicorn.Config(public_app, host="0.0.0.0", port=public_port, log_level="info"))
    int_server = uvicorn.Server(uvicorn.Config(internal_app, host="0.0.0.0", port=internal_port, log_level="info"))
    await asyncio.gather(pub_server.serve(), int_server.serve())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="kv-store")
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve", help="Run public (:8080) and internal (:8081) HTTP listeners")
    p_serve.add_argument("--data-dir", default=None)
    p_serve.add_argument("--public-port", type=int, default=int(os.environ.get("KV_PUBLIC_PORT", "8080")))
    p_serve.add_argument("--internal-port", type=int, default=int(os.environ.get("KV_INTERNAL_PORT", "8081")))

    p_delta = sub.add_parser("flush-delta", help="Upload incremental changes to Storage (0 reqs if clean)")
    p_delta.add_argument("--data-dir", default=None)

    p_base = sub.add_parser("snapshot-base", help="Upload daily WAL-consistent base snapshot to Storage")
    p_base.add_argument("--data-dir", default=None)

    p_restore = sub.add_parser("restore", help="Restore empty data dir from Storage base + deltas")
    p_restore.add_argument("--data-dir", default=None)
    p_restore.add_argument("--force", action="store_true")

    sub.add_parser("identity", help="Print baked build identity JSON")

    args = parser.parse_args(argv)
    if args.command == "identity":
        if BUILD_INFO_FILE.is_file():
            sys.stdout.write(BUILD_INFO_FILE.read_text(encoding="utf-8"))
        else:
            sys.stdout.write(json.dumps({"source_sha": None}) + "\n")
        return 0

    data_dir = _data_dir(args.data_dir)
    if args.command == "restore":
        result = restore_from_storage(data_dir, _storage_client(), force=bool(args.force))
        sys.stdout.write(json.dumps(result) + "\n")
        return 0

    max_blob_mb = int(os.environ.get("KV_MAX_LOCAL_BLOB_MB", str(DEFAULT_MAX_LOCAL_BLOB_BYTES // (1024 * 1024))))
    if args.command == "serve":
        policy = _load_policy()
        engine = KvEngine(data_dir, max_local_blob_bytes=max_blob_mb * 1024 * 1024, namespace_quotas=policy.quotas)
        try:
            asyncio.run(
                _serve_dual(
                    engine,
                    policy,
                    public_port=args.public_port,
                    internal_port=args.internal_port,
                    storage=_optional_storage_client(),
                )
            )
        finally:
            engine.close()
        return 0

    engine = KvEngine(data_dir, max_local_blob_bytes=max_blob_mb * 1024 * 1024)
    try:
        storage = _storage_client()
        result = flush_delta(engine, storage) if args.command == "flush-delta" else snapshot_base(engine, storage)
        sys.stdout.write(json.dumps(result) + "\n")
        return 0
    finally:
        engine.close()


if __name__ == "__main__":
    raise SystemExit(main())
