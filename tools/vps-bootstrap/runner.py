"""Fixed argv subprocess calls: private inputs use stdin and raw output is never logged."""

import subprocess
from collections.abc import Sequence

from config import BootstrapError

# Every child's whole environment (with LANG): the host's own programs only, nothing under /usr/local, and nothing the
# caller's environment holds. contracts/connector-upgrade-v1 rule 9 fixes the same PATH for the upgrade helper.
FIXED_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
# systemctl by its absolute path (Ubuntu 24.04), for callers that name it so.
SYSTEMCTL = "/usr/bin/systemctl"


def command(
    argv: Sequence[str], *, data: bytes | None = None, timeout: float = 60, check: bool = True
) -> subprocess.CompletedProcess[bytes]:
    try:
        result = subprocess.run(
            argv,
            input=data,
            capture_output=True,
            timeout=timeout,
            check=False,
            env={"PATH": FIXED_PATH, "LANG": "C.UTF-8"},
        )
    except (OSError, subprocess.SubprocessError):
        raise BootstrapError("SYSTEM_COMMAND_UNAVAILABLE") from None
    if check and result.returncode:
        raise BootstrapError("SYSTEM_COMMAND_FAILED")
    if len(result.stdout) > 4 * 1024 * 1024:
        raise BootstrapError("SYSTEM_RESPONSE_TOO_LARGE")
    return result
