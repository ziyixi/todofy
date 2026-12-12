"""Materialize Bazel-built `//proto:materialized` outputs into the source tree via `bazel run //proto:materialize`."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

KEEP_DIRS = frozenset({"node_modules", "__pycache__"})


def make_writable(root: Path) -> None:
    """Ensure copied Bazel outputs are writable so later refreshes and cleanups succeed."""
    root.chmod(0o755)
    for dirpath, dirnames, filenames in os.walk(root):
        current = Path(dirpath)
        for name in dirnames:
            (current / name).chmod(0o755)
        for name in filenames:
            (current / name).chmod(0o644)


def staged_file(stage: Path, name: str) -> Path:
    if name.startswith("ts/"):
        return stage / name
    prefix = "python/src/ziyixi_proto/"
    if name.startswith(prefix):
        return stage / "py" / name.removeprefix(prefix)
    raise SystemExit(f"proto: unexpected generated output: {name}")


def materialize(tree: Path, proto_dir: Path) -> int:
    manifest = json.loads((tree / "manifest.json").read_text(encoding="utf-8"))
    outputs = manifest.get("outputs")
    if manifest.get("version") != 2 or not isinstance(outputs, dict) or not outputs:
        raise SystemExit("proto: invalid Bazel materialization manifest")

    stage = Path(tempfile.mkdtemp(prefix=".generate-", dir=proto_dir))
    try:
        for language in ("ts", "py"):
            destination = stage / language
            shutil.copytree(tree / language, destination)
            make_writable(destination)
        for name, expected in outputs.items():
            actual = hashlib.sha256(staged_file(stage, name).read_bytes()).hexdigest()
            if actual != expected:
                raise SystemExit(f"proto: Bazel output does not match manifest: {name}")
        targets = {
            "ts": proto_dir / "ts",
            "py": proto_dir / "python" / "src" / "ziyixi_proto",
        }
        for language, destination in targets.items():
            destination.mkdir(parents=True, exist_ok=True)
            for entry in destination.iterdir():
                if entry.is_dir() and entry.name not in KEEP_DIRS:
                    shutil.rmtree(entry)
            for entry in (stage / language).iterdir():
                entry.rename(destination / entry.name)
        stamp = proto_dir / ".generated.json"
        tmp_stamp = proto_dir / ".generated.json.tmp"
        tmp_stamp.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        tmp_stamp.replace(stamp)
    finally:
        if stage.exists():
            make_writable(stage)
            shutil.rmtree(stage)
    print(f"proto: materialized {len(outputs)} Bazel-generated files", file=sys.stderr)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tree", type=Path, required=True, help="Built //proto:materialized output directory")
    args = parser.parse_args(argv)
    workspace = os.environ.get("BUILD_WORKSPACE_DIRECTORY")
    if not workspace:
        raise SystemExit("Run through `bazel run //proto:materialize`.")
    return materialize(args.tree.resolve(), Path(workspace) / "proto")


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
