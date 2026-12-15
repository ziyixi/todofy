"""Bundle tars and intents as root's host agent reads them (contracts/host-converge-v1 "Bundle" and "Intent"), for the
clean-host drill's host agent phase (README.md).

`write` puts a bundle directory into one uncompressed tar: `bundle/`, then every directory that holds a file and every
regular file below it, sorted by name, each owned by 0:0 with no names and time 0, directories 0755 and files 0755 when
any execute bit is set and 0644 otherwise. The same tree always gives the same bytes, and a tree with a link, a device
or another kind of file, an empty directory, more entries than the contract allows or a set-id or sticky bit is
refused rather than written, so the agent never sees one from here. `intent` is the canonical intent the token's
audience names (`audience`).

The drill is their only user; the `intent` job that signs production intents is their second, and takes them to a
shared place then.
"""

import hashlib
import json
import stat
import tarfile
from pathlib import Path

PROTOCOL = "host-converge-v1"
PREFIX = "bundle/"
# The contract's limits (tar rules 2 and 3, and the intent's bundle_bytes).
MAX_ENTRIES = 4096
MAX_COMPONENTS = 16
MAX_NAME_BYTES = 255
MAX_BUNDLE_BYTES = 134217728
MAX_SAFE_INTEGER = 2**53 - 1


class BundleTarError(ValueError):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise BundleTarError(code)


def files(directory: Path) -> list[tuple[str, Path]]:
    """Every regular file under `directory` by its path below it, sorted; anything else is refused."""
    found = []
    for path in sorted(directory.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            continue
        require(stat.S_ISREG(mode), "BUNDLE_TAR_ENTRY_TYPE")
        require(not mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX), "BUNDLE_TAR_ENTRY_MODE")
        found.append((path.relative_to(directory).as_posix(), path))
    return sorted(found)


def entries(directory: Path) -> list[tuple[str, Path | None]]:
    """The tar's entries: (name, file) for each file, (name, None) for `bundle/` and each directory holding a file."""
    listed = files(directory)
    require(listed, "BUNDLE_TAR_EMPTY")
    names: dict[str, Path | None] = {PREFIX: None}
    for relative, path in listed:
        parts = relative.split("/")
        require(len(parts) < MAX_COMPONENTS, "BUNDLE_TAR_ENTRY_PATH")
        for depth in range(1, len(parts)):
            names[PREFIX + "/".join(parts[:depth]) + "/"] = None
        names[PREFIX + relative] = path
    require(len(names) <= MAX_ENTRIES, "BUNDLE_TAR_ENTRY_COUNT")
    require(all(len(name.encode()) <= MAX_NAME_BYTES for name in names), "BUNDLE_TAR_ENTRY_PATH")
    return sorted(names.items())


def header(name: str, path: Path | None) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name.rstrip("/") if path is None else name)
    info.mtime, info.uid, info.gid, info.uname, info.gname = 0, 0, 0, "", ""
    if path is None:
        info.type, info.mode = tarfile.DIRTYPE, 0o755
    else:
        attributes = path.stat()
        info.type, info.size = tarfile.REGTYPE, attributes.st_size
        info.mode = 0o755 if attributes.st_mode & 0o111 else 0o644
    return info


def write(directory: Path, target: Path) -> tuple[str, int]:
    """The tar of the bundle tree `directory` at `target` (a new file); answers its SHA-256 and size."""
    listed = entries(directory)
    with target.open("xb") as out, tarfile.open(fileobj=out, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, path in listed:
            info = header(name, path)
            if path is None:
                archive.addfile(info)
                continue
            with path.open("rb") as content:
                archive.addfile(info, content)
    size = target.stat().st_size
    require(0 < size <= MAX_BUNDLE_BYTES, "BUNDLE_TAR_TOO_LARGE")
    digest = hashlib.sha256()
    with target.open("rb") as written:
        for chunk in iter(lambda: written.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest(), size


def member(tar: Path, name: str) -> bytes:
    """One regular file's bytes from a tar `write` made (read only: nothing is extracted)."""
    with tarfile.open(tar, mode="r:") as archive:
        info = archive.getmember(name)
        content = archive.extractfile(info) if info.isreg() else None
        if content is None:
            raise BundleTarError("BUNDLE_TAR_ENTRY_TYPE")
        return content.read()


def intent(
    *, epoch: int, repository_id: str, source_sha: str, sequence: int, bundle_sha256: str, bundle_bytes: int
) -> bytes:
    """The intent's canonical bytes: its seven keys in byte order, no whitespace, no trailing newline."""
    for number, limit in ((epoch, MAX_SAFE_INTEGER), (sequence, MAX_SAFE_INTEGER), (bundle_bytes, MAX_BUNDLE_BYTES)):
        require(type(number) is int and 1 <= number <= limit, "INTENT_INVALID")
    require(repository_id.isdigit() and repository_id.isascii() and not repository_id.startswith("0"), "INTENT_INVALID")
    require(len(repository_id) <= 20, "INTENT_INVALID")
    for digest, length in ((source_sha, 40), (bundle_sha256, 64)):
        require(len(digest) == length and all(char in "0123456789abcdef" for char in digest), "INTENT_INVALID")
    value = {
        "bundle_bytes": bundle_bytes,
        "bundle_sha256": bundle_sha256,
        "epoch": epoch,
        "repository_id": repository_id,
        "schema_version": 1,
        "sequence": sequence,
        "source_sha": source_sha,
    }
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def audience(intent_bytes: bytes) -> str:
    """The audience a token for these intent bytes carries."""
    return PROTOCOL + ":" + hashlib.sha256(intent_bytes).hexdigest()
