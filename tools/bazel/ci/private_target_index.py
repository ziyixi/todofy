"""Hand the private test shards positions in the private test list, not target names.

In sharded mode the Private Bazel plan job lists every private test with the planner's own query and indexes the
planner's selection against that list:

    bazel query 'tests(@private//:check)' --output=label ... > UNIVERSE
    PRIVATE_TARGET_INDEX_KEY=KEY python3 tools/bazel/ci/private_target_index.py encode \\
        --universe UNIVERSE --targets TARGETS --output INDEX

INDEX is the only file the job uploads for the shards: `{"version": 1, "universe_hmac": <hex>, "universe_count":
<n>, "selected": [<positions>]}`. KEY is the pinned private checkout's tree id (`git -C private rev-parse
'HEAD^{tree}'`), which only a private checkout has. The universe is the list of distinct labels ordered by each
label's HMAC-SHA256 under KEY, its digest is the HMAC-SHA256 under KEY of that list joined by newlines, and
`selected` holds each selected test's 0-based position in it, in the planner's order: without the tree id the
positions name no test and the digest confirms no list. Each shard runs the same query and, with the same KEY,

    PRIVATE_TARGET_INDEX_KEY=KEY python3 tools/bazel/ci/private_target_index.py decode \\
        --universe UNIVERSE --index INDEX --shard-index I --shard-count N --output SHARD_TARGETS

checks the digest and writes, one per line, the labels whose place p in `selected` has p % N == I: the round robin
`awk 'NF && (c++)%n == i'` applies to the planner's list, so each shard tests what it tested before.

Labels are normalized as the private planner normalizes them: a private label in any spelling (`@private//`,
`@@+local_repository+private//` and the like) becomes `@private//<rest>`, and blank lines are skipped. Nothing here
prints a label, a file's content, the key or a position: success prints nothing, a failure prints one fixed code on
stderr and exits with status 1, and a usage error exits with status 2.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import json
import os
import re
import sys
import tempfile
from collections.abc import Mapping

VERSION = 1
KEYS = ("version", "universe_hmac", "universe_count", "selected")
DIGEST = re.compile(r"[0-9a-f]{64}")
# The key: a Git object id, SHA-1 or SHA-256, from the environment so that no command line carries it.
KEY_VARIABLE = "PRIVATE_TARGET_INDEX_KEY"
KEY = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")

UNREADABLE = "PRIVATE_TARGET_INDEX_UNREADABLE"
UNWRITABLE = "PRIVATE_TARGET_INDEX_UNWRITABLE"
UNKNOWN_TARGET = "PRIVATE_TARGET_INDEX_UNKNOWN_TARGET"
DUPLICATE = "PRIVATE_TARGET_INDEX_DUPLICATE"
UNIVERSE_MISMATCH = "PRIVATE_TARGET_INDEX_UNIVERSE_MISMATCH"
INVALID = "PRIVATE_TARGET_INDEX_INVALID"
FAILED = "PRIVATE_TARGET_INDEX_FAILED"
SHARD_INVALID = "PRIVATE_TARGET_INDEX_SHARD_INVALID"
KEY_INVALID = "PRIVATE_TARGET_INDEX_KEY_INVALID"


class Failure(Exception):
    """A failure that reaches the log as its fixed code alone."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def normalize(label: str) -> str:
    """The private planner's normalization: `@private//<rest>` for a private label in any spelling."""
    text = label.strip()
    if "//" not in text:
        return text
    repository, rest = text.split("//", 1)
    if repository == "@private" or repository.endswith("+private"):
        return "@private//" + rest
    return text


def read_labels(path: str) -> list[str]:
    """The normalized non-blank lines of a file, in order."""
    try:
        with open(path, encoding="utf-8") as source:
            return [normalize(line) for line in source if line.strip()]
    except (OSError, ValueError):
        raise Failure(UNREADABLE) from None


def read_key(environment: Mapping[str, str]) -> bytes:
    """The index key, the private checkout's tree id, from `environment`; anything else is KEY_INVALID."""
    value = environment.get(KEY_VARIABLE, "")
    if not KEY.fullmatch(value):
        raise Failure(KEY_INVALID)
    return value.encode("ascii")


def keyed(key: bytes, purpose: bytes, text: str) -> str:
    """The hex HMAC-SHA256 under `key` of `text`, separated by `purpose` from the key's other uses."""
    return hmac.new(key, purpose + b"\0" + text.encode("utf-8"), hashlib.sha256).hexdigest()


def universe(path: str, key: bytes) -> tuple[list[str], str]:
    """The distinct normalized labels of a query's output in the key's order and the list's keyed digest."""
    labels = sorted(set(read_labels(path)), key=lambda label: (keyed(key, b"position", label), label))
    return labels, keyed(key, b"universe", "\n".join(labels))


def write(path: str, text: str) -> None:
    """Replace `path` with `text` in one step, so a failure never leaves a partial file."""
    directory = os.path.dirname(os.path.abspath(path))
    try:
        handle, temporary = tempfile.mkstemp(prefix=".private-target-index-", dir=directory)
    except OSError:
        raise Failure(UNWRITABLE) from None
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as output:
            output.write(text)
        os.replace(temporary, path)
    except OSError:
        with contextlib.suppress(OSError):
            os.unlink(temporary)
        raise Failure(UNWRITABLE) from None


def encode(universe_path: str, targets_path: str, key: bytes) -> dict[str, object]:
    """The index document of the planner's selection against the query's universe, keyed with `key`."""
    labels, digest = universe(universe_path, key)
    positions = {label: position for position, label in enumerate(labels)}
    selected: list[int] = []
    seen: set[str] = set()
    for label in read_labels(targets_path):
        if label not in positions:
            raise Failure(UNKNOWN_TARGET)
        if label in seen:
            raise Failure(DUPLICATE)
        seen.add(label)
        selected.append(positions[label])
    return {"version": VERSION, "universe_hmac": digest, "universe_count": len(labels), "selected": selected}


def integer(value: object) -> bool:
    return type(value) is int


def read_index(path: str) -> dict:
    """The index document after its shape checks; anything else is INVALID."""
    try:
        with open(path, encoding="utf-8") as source:
            document = json.load(source)
    except OSError:
        raise Failure(UNREADABLE) from None
    except (ValueError, RecursionError):
        raise Failure(INVALID) from None
    if not isinstance(document, dict) or sorted(document) != sorted(KEYS):
        raise Failure(INVALID)
    count, selected = document["universe_count"], document["selected"]
    if not (integer(document["version"]) and document["version"] == VERSION):
        raise Failure(INVALID)
    if not (isinstance(document["universe_hmac"], str) and DIGEST.fullmatch(document["universe_hmac"])):
        raise Failure(INVALID)
    if not (integer(count) and count >= 0 and isinstance(selected, list)):
        raise Failure(INVALID)
    if not all(integer(position) and 0 <= position < count for position in selected):
        raise Failure(INVALID)
    if len(set(selected)) != len(selected):
        raise Failure(INVALID)
    return document


def decode(universe_path: str, index_path: str, shard_index: int, shard_count: int, key: bytes) -> list[str]:
    """The labels of shard `shard_index` of `shard_count`, in the planner's order; `key` must be the encoder's."""
    document = read_index(index_path)
    labels, digest = universe(universe_path, key)
    if not hmac.compare_digest(document["universe_hmac"], digest):
        raise Failure(UNIVERSE_MISMATCH)
    if document["universe_count"] != len(labels):
        raise Failure(INVALID)
    selected = document["selected"]
    return [labels[position] for place, position in enumerate(selected) if place % shard_count == shard_index]


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    commands = result.add_subparsers(dest="command", required=True)
    encoder = commands.add_parser("encode", help="index the planner's selection against the private test list")
    encoder.add_argument("--universe", required=True, help="the private test query's output, one label per line")
    encoder.add_argument("--targets", required=True, help="the planner's selected labels, one per line")
    encoder.add_argument("--output", required=True, help="where to write the index document")
    decoder = commands.add_parser("decode", help="write one shard's labels from the index and the private test list")
    decoder.add_argument("--universe", required=True, help="the private test query's output, one label per line")
    decoder.add_argument("--index", required=True, help="the plan job's index document")
    decoder.add_argument("--shard-index", required=True, type=int, help="this shard, from 0")
    decoder.add_argument("--shard-count", required=True, type=int, help="the number of shards")
    decoder.add_argument("--output", required=True, help="where to write this shard's labels")
    return result


def main(argv: list[str] | None = None) -> int:
    command_line = parser()
    arguments = command_line.parse_args(argv)
    if arguments.command == "decode" and not 0 <= arguments.shard_index < arguments.shard_count:
        command_line.error(SHARD_INVALID)
    try:
        key = read_key(os.environ)
        if arguments.command == "encode":
            document = encode(arguments.universe, arguments.targets, key)
            write(arguments.output, json.dumps(document, separators=(",", ":")) + "\n")
        else:
            labels = decode(arguments.universe, arguments.index, arguments.shard_index, arguments.shard_count, key)
            write(arguments.output, "".join(label + "\n" for label in labels))
    except Failure as failure:
        print(failure.code, file=sys.stderr)
        return 1
    except Exception:  # noqa: BLE001 - an unexpected error must not print a traceback that could name a target.
        print(FAILED, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
