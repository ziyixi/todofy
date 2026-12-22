"""Checksum-pinned official host tools."""

import tempfile
import time
import urllib.request
from pathlib import Path

import host

from config import checksum, require


def pinned_binary(path: str | Path, url: str, expected: str, conflict_code: str) -> None:
    path = host.real_path(path)
    if path.exists():
        require(path.is_file() and checksum(path) == expected, conflict_code)
        return
    require(path.parent.is_dir(), "BINARY_DIRECTORY_INVALID")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + 600
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".personal-cloud-binary-", delete=False) as target:
        temporary = Path(target.name)
        try:
            with opener.open(url, timeout=30) as response:
                require(response.geturl().startswith("https://"), "BINARY_SOURCE_INVALID")
                length = 0
                while chunk := response.read(65536):
                    length += len(chunk)
                    require(
                        length <= 200 * 1024 * 1024 and time.monotonic() < deadline,
                        "BINARY_DOWNLOAD_TOO_LARGE",
                    )
                    target.write(chunk)
            target.flush()
            require(checksum(temporary) == expected, "BINARY_CHECKSUM_MISMATCH")
            host.write_file(path, temporary.read_bytes(), mode=0o755)
        finally:
            temporary.unlink(missing_ok=True)
