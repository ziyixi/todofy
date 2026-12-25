"""Format workspace TypeScript/JavaScript/CSS, Python and Go files with Bazel's locked Prettier, Ruff and gofmt.

Invoked through root `bazel run` targets (`//:format`, `//:format_ts`, `//:format_py`, `//:format_go`) so formatting
uses the repository's pinned toolchains rather than host-installed binaries.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

TS_SUFFIXES = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".css"})
PY_SUFFIX = ".py"
GO_SUFFIX = ".go"
CHUNK_SIZE = 200


def resolve_repo(raw: str | None) -> Path:
    """Resolve the target repository root against BUILD_WORKSPACE_DIRECTORY when run via `bazel run`."""
    workspace = os.environ.get("BUILD_WORKSPACE_DIRECTORY")
    if raw is None:
        if not workspace:
            raise SystemExit("Run through `bazel run //:format` or pass --repo <path>.")
        return Path(workspace).resolve()
    candidate = Path(raw)
    if not candidate.is_absolute() and workspace:
        candidate = Path(workspace) / candidate
    return candidate.resolve()


def list_repo_files(repo: Path) -> list[str]:
    """Return tracked and non-ignored untracked files in `repo`, using git so bazel-* and node_modules are skipped."""
    result = subprocess.run(
        ["git", "-C", str(repo), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        capture_output=True,
        check=True,
        text=True,
    )
    return [path for path in result.stdout.split("\0") if path and (repo / path).is_file()]


def select_files(repo: Path, requested: list[str], suffixes: frozenset[str]) -> list[str]:
    """Filter explicit paths or repository files to those matching `suffixes`."""
    if not requested:
        return [path for path in list_repo_files(repo) if Path(path).suffix in suffixes]
    selected: list[str] = []
    for raw in requested:
        target = Path(raw)
        full = target if target.is_absolute() else (repo / target)
        if full.is_dir():
            for child in sorted(full.rglob("*")):
                if child.is_file() and child.suffix in suffixes:
                    selected.append(str(child.relative_to(repo)) if child.is_relative_to(repo) else str(child))
        elif full.is_file() and full.suffix in suffixes:
            selected.append(str(full.relative_to(repo)) if full.is_relative_to(repo) else str(full))
    return selected


def run_prettier(
    prettier: Path,
    repo: Path,
    workspace: Path,
    files: list[str],
    *,
    check: bool,
) -> None:
    """Format or check TS/JS/CSS files with the root `.prettierrc.yaml` and `.prettierignore`."""
    if not files:
        return
    base = [
        str(prettier),
        "--config",
        str(workspace / ".prettierrc.yaml"),
        "--ignore-path",
        str(workspace / ".prettierignore"),
        "--log-level",
        "warn",
        "--check" if check else "--write",
    ]
    env = {**os.environ, "BAZEL_BINDIR": ".", "JS_BINARY__NO_CD_BINDIR": "1"}
    for start in range(0, len(files), CHUNK_SIZE):
        subprocess.run([*base, *files[start : start + CHUNK_SIZE]], cwd=repo, env=env, check=True)


def run_ruff(ruff: Path, repo: Path, files: list[str], *, check: bool) -> None:
    """Format or check Python files with Bazel's locked Ruff executable.

    Ruff formats a file named on its command line even where its configuration excludes it, unless told otherwise. The
    feature groups of packages/research-datasets are excluded because their exact source text keys stored features.
    """
    if not files:
        return
    base = [str(ruff), "format", "--no-cache", "--force-exclude"]
    if check:
        base.append("--check")
    for start in range(0, len(files), CHUNK_SIZE):
        subprocess.run([*base, *files[start : start + CHUNK_SIZE]], cwd=repo, check=True)


def run_gofmt(go_check: Path, repo: Path, files: list[str], *, check: bool) -> None:
    """Format or check Go files with Bazel's locked Go go/format checker."""
    if not files:
        return
    base = [str(go_check), "-mode=format", "-root", str(repo)]
    if not check:
        base.append("-write")
    for start in range(0, len(files), CHUNK_SIZE):
        subprocess.run([*base, *files[start : start + CHUNK_SIZE]], cwd=repo, check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Format workspace files using Bazel's pinned Prettier, Ruff and Go formatter."
    )
    parser.add_argument("--prettier", type=Path, required=True, help="Bazel-built Prettier binary")
    parser.add_argument("--ruff", type=Path, required=True, help="Bazel-locked Ruff binary")
    parser.add_argument("--go-check", type=Path, required=True, help="Bazel-built Go format checker")
    parser.add_argument("--mode", choices=("all", "ts", "py", "go"), default="all")
    parser.add_argument("--check", action="store_true", help="Verify formatting without modifying files")
    parser.add_argument("--repo", default=None, help="Target repository directory (default: BUILD_WORKSPACE_DIRECTORY)")
    parser.add_argument("paths", nargs="*", help="Optional files or directories relative to the repository root")
    args = parser.parse_args(argv)

    prettier = args.prettier.resolve()
    ruff = args.ruff.resolve()
    go_check = args.go_check.resolve()
    workspace = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[1])).resolve()
    repo = resolve_repo(args.repo)

    if args.mode in ("all", "ts"):
        run_prettier(prettier, repo, workspace, select_files(repo, args.paths, TS_SUFFIXES), check=args.check)
    if args.mode in ("all", "py"):
        run_ruff(ruff, repo, select_files(repo, args.paths, frozenset({PY_SUFFIX})), check=args.check)
    if args.mode in ("all", "go"):
        run_gofmt(go_check, repo, select_files(repo, args.paths, frozenset({GO_SUFFIX})), check=args.check)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
