"""Bundle tars and intents as root's host agent reads them (contracts/host-converge-v1 "Bundle" and "Intent").

`write` puts a bundle directory into one uncompressed tar: `bundle/`, then every directory that holds a file and every
regular file below it, sorted by name, each owned by 0:0 with no names and time 0, directories 0755 and files 0755 when
any execute bit is set and 0644 otherwise. The same tree always gives the same bytes. An empty directory is left out
(the agent ignores a directory that holds no listed file); a tree with a link, a device or another kind of file, more
entries than the contract allows, a name the agent refuses (not UTF-8, a backslash, a control character) or USTAR
cannot store (a last component over 100 bytes, say) or a set-id or sticky bit is refused rather than written, and a
refused or failed write leaves no file behind, so the agent never sees one from here. `check` reads a tar back and
refuses anything `write` would not have made; `digests` hashes its files; `intent` is the canonical intent the token's
audience names (`audience`).

Two users share it: the clean-host drill's host agent phase (drill/agent_inputs.py, drill/host_agent_drill.py) and
the bootstrap bundle CI publishes and signs on main (package-vps packs the bundle with the command below,
bundle_image.py publishes the tar, host_intent.py signs its intent and host_verify.py reads it back):

  python3 tools/vps-bootstrap/host-bundle/bundle_tar.py --bundle DIR --out FILE [--github-output FILE]

With `--github-output` it also writes the tar's `bundle_sha256` and `bundle_bytes` to the step's outputs: CI carries
them as job outputs, which only this job can set, and the publisher and the signer refuse a downloaded tar that is not
exactly these bytes.

Standard library only: the drill runs it with the host's own Python, CI with the runner's.
"""

import argparse
import hashlib
import json
import stat
import sys
import tarfile
import unicodedata
from pathlib import Path

PROTOCOL = "host-converge-v1"
PREFIX = "bundle/"
# The contract's limits (tar rules 2 and 3, and the intent's bundle_bytes).
MAX_ENTRIES = 4096
MAX_COMPONENTS = 16
MAX_NAME_BYTES = 255
MAX_BUNDLE_BYTES = 134217728
MAX_SAFE_INTEGER = 2**53 - 1
CHUNK = 1 << 20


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
    require(all(safe_name(name) and storable(name) for name in names), "BUNDLE_TAR_ENTRY_PATH")
    return sorted(names.items())


def storable(name: str) -> bool:
    """Whether a USTAR header holds `name` as `header` writes it: the contract allows 255 bytes, USTAR only a last part
    of at most 100 bytes after a prefix of at most 155 (tarfile raises ValueError otherwise)."""
    try:
        tarfile.TarInfo(name.rstrip("/")).tobuf(tarfile.USTAR_FORMAT, "utf-8", "strict")
    except ValueError:
        return False
    return True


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


def digest(path: Path) -> tuple[str, int]:
    """A file's SHA-256 (lowercase hex) and size, read in chunks."""
    hashed, size = hashlib.sha256(), 0
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(CHUNK), b""):
            hashed.update(chunk)
            size += len(chunk)
    return hashed.hexdigest(), size


def write(directory: Path, target: Path) -> tuple[str, int]:
    """The tar of the bundle tree `directory` at `target` (a new file); answers its SHA-256 and size."""
    listed = entries(directory)
    with target.open("xb") as out:
        # From here the file is this call's own: anything that stops the write removes it, so no partial tar stays.
        try:
            with tarfile.open(fileobj=out, mode="w", format=tarfile.USTAR_FORMAT, encoding="utf-8") as archive:
                for name, path in listed:
                    info = header(name, path)
                    if path is None:
                        archive.addfile(info)
                        continue
                    with path.open("rb") as content:
                        archive.addfile(info, content)
            out.flush()
            require(0 < target.stat().st_size <= MAX_BUNDLE_BYTES, "BUNDLE_TAR_TOO_LARGE")
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    return digest(target)


def safe_name(name: str) -> bool:
    """A name the host agent takes (its checkEntryName): `bundle/`, or plain components below it within the contract's
    limits, in UTF-8 (a name tarfile read from other bytes holds surrogates, which do not encode), with no backslash and
    no control character (Unicode's Cc, as Go's unicode.IsControl: C0, DEL and C1)."""
    try:
        encoded = name.encode("utf-8", "strict")
    except UnicodeEncodeError:
        return False
    if name == PREFIX:
        return True
    parts = name.removeprefix(PREFIX).removesuffix("/").split("/")
    return (
        name.startswith(PREFIX)
        and len(encoded) <= MAX_NAME_BYTES
        and len(parts) < MAX_COMPONENTS
        and all(part not in ("", ".", "..") for part in parts)
        and not any(char == "\\" or unicodedata.category(char) == "Cc" for char in name)
    )


def made_by_header(info: tarfile.TarInfo) -> bool:
    """A header `header` could have made: owned 0:0 with no names and time 0, a directory 0755, a file 0755 or 0644."""
    modes = (0o755,) if info.type == tarfile.DIRTYPE else (0o755, 0o644)
    return (info.uid, info.gid, info.uname, info.gname, info.mtime) == (0, 0, "", "", 0) and info.mode in modes


def read_entries(tar: Path) -> list[str]:
    """Every entry's name (a directory's with its `/`), each file's content read to its end, in the tar's order; after
    the last entry, only the zero blocks `write` ends with (the end marker, padded to whole records)."""
    names: list[str] = []
    try:
        with tarfile.open(tar, mode="r:", encoding="utf-8", errors="surrogateescape") as archive:
            for info in archive:
                # write's USTAR headers carry no extended (pax) records, global or per entry.
                require(not archive.pax_headers and not info.pax_headers, "BUNDLE_TAR_ENTRY_TYPE")
                require(info.type in (tarfile.REGTYPE, tarfile.DIRTYPE), "BUNDLE_TAR_ENTRY_TYPE")
                # tarfile strips a directory's trailing `/`; a file's stays, and the agent refuses it (an empty part).
                require(info.type == tarfile.DIRTYPE or not info.name.endswith("/"), "BUNDLE_TAR_ENTRY_PATH")
                name = info.name + ("/" if info.type == tarfile.DIRTYPE else "")
                require(safe_name(name), "BUNDLE_TAR_ENTRY_PATH")
                require(made_by_header(info), "BUNDLE_TAR_ENTRY_MODE")
                require(len(names) < MAX_ENTRIES, "BUNDLE_TAR_ENTRY_COUNT")
                content = archive.extractfile(info) if info.type == tarfile.REGTYPE else None
                while content is not None and content.read(CHUNK):
                    pass
                names.append(name)
            end = archive.offset
    except (tarfile.TarError, EOFError):
        raise BundleTarError("BUNDLE_TAR_FORMAT") from None
    size = tar.stat().st_size
    padded = -(-(end + 2 * tarfile.BLOCKSIZE) // tarfile.RECORDSIZE) * tarfile.RECORDSIZE
    with tar.open("rb") as stream:
        stream.seek(end)
        require(size == padded and not stream.read().strip(b"\0"), "BUNDLE_TAR_FORMAT")
    return names


def check(tar: Path) -> list[str]:
    """The entry names of a tar `write` made, once it reads to its end and holds exactly what `write` writes:
    uncompressed, `bundle/` first, names sorted and unique, only directories and regular files with `write`'s owners,
    times and modes, each entry's parent present and each directory holding a file."""
    require(0 < tar.stat().st_size <= MAX_BUNDLE_BYTES, "BUNDLE_TAR_TOO_LARGE")
    names = read_entries(tar)
    require(names[:1] == [PREFIX], "BUNDLE_TAR_ENTRY_PATH")
    require(names == sorted(set(names)), "BUNDLE_TAR_ENTRY_ORDER")
    directories = {name for name in names if name.endswith("/")}
    for name in names[1:]:
        require(name.removesuffix("/").rsplit("/", 1)[0] + "/" in directories, "BUNDLE_TAR_ENTRY_PATH")
    held = {name.rsplit("/", 1)[0] + "/" for name in names if not name.endswith("/")}
    for directory in directories:
        require(any(parent.startswith(directory) for parent in held), "BUNDLE_TAR_ENTRY_PATH")
    return names


def digests(tar: Path) -> dict[str, str]:
    """Each regular file's SHA-256 (lowercase hex) by its path below `bundle/`, from a tar `check` took (read only)."""
    found: dict[str, str] = {}
    with tarfile.open(tar, mode="r:", encoding="utf-8", errors="surrogateescape") as archive:
        for info in archive:
            content = archive.extractfile(info) if info.isreg() else None
            if content is None:
                continue
            hashed = hashlib.sha256()
            while chunk := content.read(CHUNK):
                hashed.update(chunk)
            found[info.name.removeprefix(PREFIX)] = hashed.hexdigest()
    return found


def member(tar: Path, name: str) -> bytes:
    """One regular file's bytes from a tar `write` made (read only: nothing is extracted)."""
    with tarfile.open(tar, mode="r:", encoding="utf-8", errors="surrogateescape") as archive:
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
    for value, length in ((source_sha, 40), (bundle_sha256, 64)):
        require(len(value) == length and all(char in "0123456789abcdef" for char in value), "INTENT_INVALID")
    fields = {
        "bundle_bytes": bundle_bytes,
        "bundle_sha256": bundle_sha256,
        "epoch": epoch,
        "repository_id": repository_id,
        "schema_version": 1,
        "sequence": sequence,
        "source_sha": source_sha,
    }
    return json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()


def audience(intent_bytes: bytes) -> str:
    """The audience a token for these intent bytes carries."""
    return PROTOCOL + ":" + hashlib.sha256(intent_bytes).hexdigest()


def main(argv: list[str] | None = None) -> int:
    """Pack a bundle directory into `--out` (a new file; its directory is made), read it back, print one JSON line."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args(argv)
    result: dict[str, object]
    try:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        sha, size = write(args.bundle, args.out)
        check(args.out)
        if args.github_output:
            with args.github_output.open("a", encoding="utf-8") as outputs:
                outputs.write(f"bundle_sha256={sha}\nbundle_bytes={size}\n")
        result = {"event": "bundle_tar", "status": "ok", "bundle_sha256": sha, "bundle_bytes": size}
    except BundleTarError as error:
        result = {"event": "bundle_tar", "status": "failed", "code": str(error)}
    except OSError:
        result = {"event": "bundle_tar", "status": "failed", "code": "BUNDLE_TAR_IO"}
    print(json.dumps(result, sort_keys=True), flush=True)
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
