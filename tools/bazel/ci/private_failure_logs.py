"""Seal a failing private check's captured output so that only ciphertext leaves the runner.

A failing Private Bazel step keeps Bazel's output (and the rollback drill's, and the logs of failed test attempts) in
a runner directory instead of printing it, since it names private targets and quotes private test output. The job's
last step seals that directory:

    PRIVATE_FAILURE_LOGS_KEY=KEY PRIVATE_FAILURE_LOGS_SALT=SALT PRIVATE_FAILURE_LOGS_REVISION=SHA \\
        python3 tools/bazel/ci/private_failure_logs.py seal --directory DIR --output FILE

KEY is the pinned private checkout's tree id (`git -C private rev-parse 'HEAD^{tree}'`, as private_target_index.py
uses it), which only a private checkout has; SALT (optional, 64 lowercase hex = 256-bit random secret committed in
the private repository) is mixed into the KDF so knowledge of the tree id alone is not enough to derive the keys; SHA
is the pinned private commit, which the public gitlink already names. FILE is uploaded as a short-lived artifact; DIR
is removed. The private repository's `ci/failure_logs.py` opens it from a private checkout that holds the commit.

FILE is `MAGIC` (`PRIVATE-FAILURE-LOGS-1\n` without salt, or `PRIVATE-FAILURE-LOGS-2\n` with salt), one JSON header
line `{"revision", "nonce", "mac"}` and the ciphertext of a gzipped tar of DIR's files (each file's last
MAX_FILE_BYTES). When SALT is supplied, key material is
`HMAC-SHA256(bytes.fromhex(SALT), b"failure-logs-salt\\0" + KEY)` before deriving two keys with private_target_index's
keyed HMAC-SHA256 (purposes `failure-logs-encrypt` and `failure-logs-mac`): the ciphertext is the tar XORed with the
HMAC-SHA256 counter keystream of the first, and `mac` is the HMAC-SHA256 under the second of the magic line, the
revision, the nonce and the ciphertext. Standard library only, so the private helper needs nothing else either.

Nothing here prints a file's content, a name in DIR, the key, the salt or a label: success prints one fixed line, a
failure one fixed code on stderr with status 1.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import sys
import tarfile
from pathlib import Path

from private_target_index import KEY, keyed

MAGIC = b"PRIVATE-FAILURE-LOGS-1\n"
MAGIC_V2 = b"PRIVATE-FAILURE-LOGS-2\n"
KEY_VARIABLE = "PRIVATE_FAILURE_LOGS_KEY"
SALT_VARIABLE = "PRIVATE_FAILURE_LOGS_SALT"
REVISION_VARIABLE = "PRIVATE_FAILURE_LOGS_REVISION"
REVISION = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
SALT = re.compile(r"[0-9a-f]{64}")
# Each kept file's tail: Bazel prints a failing test's log after its earlier output, and the attempt logs are already
# capped by the step.
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_FILES = 64

KEY_INVALID = "PRIVATE_FAILURE_LOGS_KEY_INVALID"
UNREADABLE = "PRIVATE_FAILURE_LOGS_UNREADABLE"
UNWRITABLE = "PRIVATE_FAILURE_LOGS_UNWRITABLE"
MAC_MISMATCH = "PRIVATE_FAILURE_LOGS_MAC_MISMATCH"
FAILED = "PRIVATE_FAILURE_LOGS_FAILED"


class Failure(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def mix_key(key: bytes, salt: str | None) -> tuple[bytes, bytes]:
    """Combine tree-id key with an optional 256-bit hex salt; returns (magic, derived_root_key)."""
    if not salt:
        return MAGIC, key
    if not SALT.fullmatch(salt):
        raise Failure(KEY_INVALID)
    derived = hmac.new(bytes.fromhex(salt), b"failure-logs-salt\0" + key, hashlib.sha256).digest()
    return MAGIC_V2, derived


def keys(key: bytes, nonce: str) -> tuple[bytes, bytes]:
    """The encryption and MAC keys for one file, from the root key material and the file's nonce."""
    return (
        bytes.fromhex(keyed(key, b"failure-logs-encrypt", nonce)),
        bytes.fromhex(keyed(key, b"failure-logs-mac", nonce)),
    )


def keystream_xor(key: bytes, data: bytes) -> bytes:
    """`data` XORed with the HMAC-SHA256 counter keystream under `key` (its own inverse)."""
    stream = b"".join(
        hmac.new(key, counter.to_bytes(8, "big"), hashlib.sha256).digest() for counter in range((len(data) + 31) // 32)
    )[: len(data)]
    return (int.from_bytes(data, "big") ^ int.from_bytes(stream, "big")).to_bytes(len(data), "big")


def tag(key: bytes, magic: bytes, revision: str, nonce: str, ciphertext: bytes) -> str:
    return hmac.new(
        key, magic + revision.encode() + b"\0" + nonce.encode() + b"\0" + ciphertext, hashlib.sha256
    ).hexdigest()


def archive(directory: Path) -> tuple[bytes, int]:
    """A gzipped tar of the directory's regular files (relative names, each file's tail) and their count."""
    files = sorted(path for path in directory.rglob("*") if path.is_file() and not path.is_symlink())[:MAX_FILES]
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        for path in files:
            with path.open("rb") as source:
                size = path.stat().st_size
                source.seek(max(0, size - MAX_FILE_BYTES))
                content = source.read()
            info = tarfile.TarInfo(path.relative_to(directory).as_posix())
            info.size, info.mode = len(content), 0o600
            bundle.addfile(info, io.BytesIO(content))
    return buffer.getvalue(), len(files)


def seal(directory: Path, output: Path, key: bytes, revision: str, *, salt: str | None = None) -> int:
    """Write the sealed file for `directory` and remove the directory; returns the number of files sealed."""
    magic, root_key = mix_key(key, salt)
    plaintext, count = archive(directory)
    nonce = secrets.token_hex(16)
    encrypt, authenticate = keys(root_key, nonce)
    ciphertext = keystream_xor(encrypt, plaintext)
    header = json.dumps(
        {"revision": revision, "nonce": nonce, "mac": tag(authenticate, magic, revision, nonce, ciphertext)}
    )
    try:
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(magic + header.encode() + b"\n" + ciphertext)
    except OSError:
        raise Failure(UNWRITABLE) from None
    shutil.rmtree(directory, ignore_errors=True)
    return count


def open_sealed(data: bytes, key: bytes, *, salt: str | None = None) -> tuple[str, bytes]:
    """The revision and the gzipped tar of a sealed file, after its MAC check under `key` (and `salt` for v2)."""
    if data.startswith(MAGIC_V2):
        magic = MAGIC_V2
        if not salt:
            raise Failure(MAC_MISMATCH)
        _, root_key = mix_key(key, salt)
    elif data.startswith(MAGIC):
        magic = MAGIC
        root_key = key
    else:
        raise Failure(UNREADABLE)
    if b"\n" not in data[len(magic) :]:
        raise Failure(UNREADABLE)
    line, ciphertext = data[len(magic) :].split(b"\n", 1)
    try:
        header = json.loads(line)
        revision, nonce, mac = header["revision"], header["nonce"], header["mac"]
    except (ValueError, KeyError, TypeError):
        raise Failure(UNREADABLE) from None
    if not (isinstance(revision, str) and REVISION.fullmatch(revision)) or not re.fullmatch(r"[0-9a-f]{32}", nonce):
        raise Failure(UNREADABLE)
    encrypt, authenticate = keys(root_key, nonce)
    if not (isinstance(mac, str) and hmac.compare_digest(mac, tag(authenticate, magic, revision, nonce, ciphertext))):
        raise Failure(MAC_MISMATCH)
    return revision, keystream_xor(encrypt, ciphertext)


def read_key(environment: dict[str, str]) -> tuple[bytes, str, str | None]:
    key, revision = environment.get(KEY_VARIABLE, ""), environment.get(REVISION_VARIABLE, "")
    salt = environment.get(SALT_VARIABLE, "").strip() or None
    if not KEY.fullmatch(key) or not REVISION.fullmatch(revision):
        raise Failure(KEY_INVALID)
    if salt is not None and not SALT.fullmatch(salt):
        raise Failure(KEY_INVALID)
    return key.encode("ascii"), revision, salt


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    commands = parser.add_subparsers(dest="command", required=True)
    sealer = commands.add_parser("seal", help="seal the kept failure output and remove it")
    sealer.add_argument("--directory", required=True, type=Path, help="the kept output, removed once sealed")
    sealer.add_argument("--output", required=True, type=Path, help="the sealed file to write (never overwritten)")
    arguments = parser.parse_args(argv)
    try:
        if not arguments.directory.is_dir():
            print("PRIVATE_FAILURE_LOGS_NONE")
            return 0
        key, revision, salt = read_key(dict(os.environ))
        count = seal(arguments.directory, arguments.output, key, revision, salt=salt)
        print(f"PRIVATE_FAILURE_LOGS_SEALED files={count}")
    except Failure as failure:
        shutil.rmtree(arguments.directory, ignore_errors=True)
        print(failure.code, file=sys.stderr)
        return 1
    except Exception:  # noqa: BLE001 - an unexpected error must not print a traceback that could name a target.
        shutil.rmtree(arguments.directory, ignore_errors=True)
        print(FAILED, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
