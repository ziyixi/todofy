"""Read only deployed secret names before releasing Model Router's callers."""

import os
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).absolute().parents[2] / "tools/cloud-release"))
from api import Api, ReleaseError  # noqa: E402


def missing_connections(api: Api, root: Path = ROOT) -> list[str]:
    config = tomllib.loads((root / "model-router/wrangler.toml").read_text())
    manifest = tomllib.loads((root / "model-router/app.toml").read_text())
    # A _PREVIOUS slot holds a credential's old value only while the owner changes it; it is not required.
    required = {name for name in manifest["workers"][0]["owner_machine_secrets"] if not name.endswith("_PREVIOUS")}
    listed = api.call(f"/accounts/{config['account_id']}/workers/scripts/{config['name']}/secrets")
    if not isinstance(listed, list) or any(
        not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in listed
    ):
        raise ReleaseError("MODEL_ROUTER_SECRET_METADATA_INVALID")
    return sorted(required - {row["name"] for row in listed})


def main(api: Api | None = None, root: Path = ROOT) -> int:
    try:
        missing = missing_connections(api or Api("cloudflare", os.environ.get("CLOUDFLARE_API_TOKEN", "")), root)
    except (ReleaseError, OSError, KeyError, TypeError, ValueError):
        print("MODEL_ROUTER_CONNECTION_CHECK_FAILED")
        return 1
    if missing:
        print("MODEL_ROUTER_CONNECTIONS_MISSING: " + ", ".join(missing))
        return 1
    print("Model Router owner connection names are present.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
