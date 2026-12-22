"""The exporters' token, for a service that must not hold the key it comes from (README.md).

    python -m ziyixi_tracing.exporter_token

runs before the service, in a container of its own that alone has the Fleet report key, and writes the token into the
file TRACES_TOKEN_FILE names (`[deployment.prepare]`, docs/service-kit.md). Without the key it writes nothing, and it
never fails: a service starts with or without its traces.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path

from ziyixi_tracing.report_key import derive


def write(environ: Mapping[str, str]) -> bool:
    """Write the token's file; False when there is no key, no file to write or no place for it."""
    token, path = derive(environ.get("FLEET_REPORT_HMAC_KEY", "")), environ.get("TRACES_TOKEN_FILE")
    if token is None or not path:
        return False
    try:
        Path(path).write_text(token, encoding="utf-8")
    except OSError:
        return False
    return True


if __name__ == "__main__":
    print("trace token " + ("written" if write(os.environ) else "not written"))
