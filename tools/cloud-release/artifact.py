"""Build and stage a Worker release archive without credentials or a second compilation."""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tomllib
from pathlib import Path

from control import WORKERS

ROOT = Path(__file__).resolve().parents[2]
OBJECT_ID = re.compile(r"[0-9a-f]{40}")


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def source_tree(root: Path) -> str:
    """The code tree of the checkout at `root`: commits with one tree build one archive."""
    tree = subprocess.check_output(
        ["git", "-C", str(root), "rev-parse", "HEAD^{tree}"], text=True
    ).strip()
    if not OBJECT_ID.fullmatch(tree):
        raise ValueError("The source checkout has no readable code tree")
    return tree


def build(app: str, sha: str, directory: Path, target: str) -> None:
    """Save the canonical Bazel target and its source identity for the release job."""
    if app not in WORKERS or not OBJECT_ID.fullmatch(sha):
        raise ValueError("A Worker application and full source SHA are required")
    head = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
    ).strip()
    if head != sha:
        raise ValueError("The release SHA must match the checked-out source")
    tree = source_tree(ROOT)
    cache = Path.home() / ".cache/personal-cloud-bazel"
    # Stamp the tree, not the commit: a squash merge of the same tree then builds the same bytes (Tasks' UI build).
    options = [
        "--stamp",
        "--embed_label=" + tree,
        "--repository_cache=" + str(cache / "repository"),
        "--disk_cache=" + str(cache / "actions"),
    ]
    subprocess.run(["bazel", "build", target, *options], cwd=ROOT, check=True)
    outputs = subprocess.check_output(
        ["bazel", "cquery", target, *options, "--output=files"], cwd=ROOT, text=True
    ).splitlines()
    if len(outputs) != 1:
        raise ValueError("The application must produce one release archive")
    directory.mkdir(parents=True, exist_ok=False)
    archive = directory / "worker.tar.gz"
    shutil.copyfile(ROOT / outputs[0], archive)
    # The tree is the archive's identity; source_sha only records which commit built it.
    (directory / "manifest.json").write_text(
        json.dumps(
            {
                "app": app,
                "tree": tree,
                "source_sha": sha,
                "archive_sha256": digest(archive),
            },
            sort_keys=True,
        )
        + "\n"
    )


def stage(app: str, sha: str, directory: Path, source: Path) -> None:
    """Verify the checked archive and expose compiled files beside the original configuration.

    An archive built from another commit with the same code tree is the same release: the manifest must name this
    app, the selected source's tree and the archive's checksum. A repair that rebuilds a source older than tree
    identities runs that source's own artifact.py, whose manifest names the exact release SHA instead.
    """
    manifest = json.loads((directory / "manifest.json").read_text())
    archive = directory / "worker.tar.gz"
    checksum = digest(archive)
    built_from = manifest.get("source_sha") if isinstance(manifest, dict) else None
    current = {
        "app": app,
        "tree": source_tree(source),
        "source_sha": built_from,
        "archive_sha256": checksum,
    }
    legacy = {"app": app, "sha": sha, "archive_sha256": checksum}
    if app not in WORKERS or not (
        (
            manifest == current
            and isinstance(built_from, str)
            and OBJECT_ID.fullmatch(built_from)
        )
        or manifest == legacy
    ):
        raise ValueError("Worker artifact identity or checksum mismatch")
    root = source / ("website" if app == "website-relay" else app)
    destination = root / ".compiled"
    destination.mkdir(exist_ok=False)
    with tarfile.open(archive) as bundle:
        bundle.extractall(destination, filter="data")
    for config in WORKERS[app]:
        original = source / config
        relative = original.relative_to(root)
        packaged = destination / ("config" if app == "todofy" else "") / relative
        if original.read_bytes() != packaged.read_bytes():
            raise ValueError(
                "The archive configuration differs from the selected source"
            )
    if app == "todofy":
        # base_dir stays `worker` in the authoritative Python config. These are only ephemeral checkout files.
        shutil.rmtree(root / "worker")
        shutil.copytree(
            destination / "core",
            root / "worker",
            ignore=shutil.ignore_patterns("python_modules"),
        )
        shutil.copytree(
            destination / "core/python_modules",
            root / "python_modules",
            dirs_exist_ok=True,
        )
        gateway = tomllib.loads((root / "gateway/wrangler.toml").read_text())
        assets = root / "gateway" / gateway["assets"]["directory"]
        shutil.copytree(destination / "assets", assets, dirs_exist_ok=True)
    else:
        config = tomllib.loads((source / WORKERS[app][0]).read_text())
        if assets := config.get("assets"):
            relative = Path(assets["directory"])
            shutil.copytree(destination / relative, root / relative, dirs_exist_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("build", "stage"))
    parser.add_argument("--app", choices=sorted(WORKERS), required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument(
        "--target",
        help="The archive target declared by the application's release facade",
    )
    parser.add_argument("--source-root", type=Path, default=Path(".release-source"))
    args = parser.parse_args()
    if args.command == "build":
        if not args.target:
            parser.error(
                "--target is required when building the declared release archive"
            )
        build(args.app, args.sha, args.directory, args.target)
    else:
        stage(args.app, args.sha, args.directory, args.source_root)
