"""The contract's base bundle (contracts/host-converge-v1/fixtures/tar-cases.json `base_entries`) as a directory, for
the bundle tar's tests here and the drill's input tests (tools/vps-bootstrap/drill/tests)."""

import hashlib
import json
import shlex
import sys
from pathlib import Path

ROOT = Path(__file__).absolute().parents[4]
FIXTURES = ROOT / "contracts/host-converge-v1/fixtures"
TAR_CASES = json.loads((FIXTURES / "tar-cases.json").read_text())
# The fixtures' synthetic commit (intent.json's source_sha).
SOURCE = "45afe59ffdc2ad5213cf9b4f8ec85ae93b1abd6b"


def fixture_bundle(directory: Path, source: str = SOURCE, bodies: dict[str, bytes] | None = None) -> Path:
    """`directory`/bundle with the base entries and the manifest the cases build for them, naming `source`; `bodies`
    replaces files' bodies by their path below `bundle/` before the manifest is made."""
    bundle = directory / "bundle"
    for entry in TAR_CASES["base_entries"]:
        path = directory / entry["name"]
        if entry["type"] == "dir":
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.write_bytes((bodies or {}).get(entry["name"].removeprefix("bundle/"), entry["body"].encode()))
        path.chmod(entry["mode"])
    files = {
        path.relative_to(bundle).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(bundle.rglob("*"))
        if path.is_file()
    }
    manifest = {"files": files, "images": {}, "profile": {}, "schema_version": 1, "source_sha": source}
    (bundle / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, separators=(",", ":")))
    return bundle


def stand_in(program: Path) -> str:
    """An executable that runs `program` with this interpreter. It goes through /bin/sh because a shebang naming a
    sandboxed interpreter can be longer than the kernel reads."""
    return f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(program))} "$@"\n'
