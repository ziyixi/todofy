"""Delete the 24 secrets the ops policy was deployed as before Home read it from its D1, and nothing else.

A deploy's secrets file only adds or replaces. Once the release of this step is verified, a later change drops the step,
this file and the names' declarations (dashboard/app.toml).
"""

import os
import sys
import tomllib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/cloud-release"))
from api import Api, ReleaseError

WORKER = "home"
RETIRED = {f"OPS_POLICY_{part:02d}" for part in range(24)}


def main() -> int:
    try:
        config = tomllib.loads((Path(__file__).resolve().parents[1] / "wrangler.toml").read_text())
        if config["name"] != WORKER:
            raise ReleaseError("HOME_RETIREMENT_CONFIG_INVALID")
        api = Api("cloudflare", os.environ.get("CLOUDFLARE_API_TOKEN", ""))
        path = f"/accounts/{config['account_id']}/workers/scripts/{WORKER}/secrets"
        current = api.call(path)
        if not isinstance(current, list) or any(
            not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in current
        ):
            raise ReleaseError("HOME_SECRET_LIST_INVALID")
        for name in sorted({row["name"] for row in current} & RETIRED):
            api.call(path + "/" + name, method="DELETE")
        print('{"event":"home_retired_inputs","status":"complete"}')
        return 0
    except (ReleaseError, OSError, KeyError, ValueError):
        print('{"event":"home_retired_inputs","status":"failed"}')
        return 1


if __name__ == "__main__":
    sys.exit(main())
