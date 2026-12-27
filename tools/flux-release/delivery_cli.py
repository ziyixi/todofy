"""One named receipt from the configured platform runtime. No input or upstream text reaches logs."""

import json
import sys
from pathlib import Path

from cloud_profile import load_profile
from status import connect
from transport import ReleaseFailure, TransientFailure


def main() -> int:
    try:
        stage = sys.stdin.readline(34).rstrip("\n")
        item = connect(load_profile(Path.cwd())).transport.delivery(stage)
    except TransientFailure:
        return 2
    except ReleaseFailure as error:
        return 3 if str(error) == "NOT_FOUND" else 1
    except (ValueError, OSError):
        return 1
    print(json.dumps([item.state, item.manifest_digest]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
