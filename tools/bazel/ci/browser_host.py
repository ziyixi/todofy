"""Install the OS libraries the browsers of one planned browser group need.

Browser tests start Chromium, whose missing libraries and fonts take about 15 seconds. WebKit's are 181 more
packages (222 MB with compilers and media codecs), so only a group with a test tagged `webkit` gets them.
"""

import argparse
import json
import subprocess
from collections.abc import Sequence
from pathlib import Path

from plan import GROUPS, cache_family, query_labels

WEBKIT = "webkit"
OPERATORS = "//tools/bazel/browser:"


def webkit_query(targets: Sequence[str]) -> str:
    """The tests among `targets` that start WebKit (recall/extension/bazel.bzl tags them)."""
    return f'attr("tags", "[\\[ ]{WEBKIT}[,\\]]", set({" ".join(targets)}))'


def operator(starts_webkit: bool) -> str:
    return OPERATORS + ("install_dependencies" if starts_webkit else "install_chromium_dependencies")


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bazel", default="bazel")
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument(
        "--group", choices=[group for group in GROUPS if cache_family(group) == "browser"], required=True
    )
    args = parser.parse_args(argv)
    targets = json.loads(args.plan.read_text())["groups"].get(args.group, [])
    if not targets:
        raise SystemExit("The selected group has no targets")
    webkit = query_labels(args.bazel, [], webkit_query(targets))
    print(f"BROWSER_HOST group={args.group} tests={len(targets)} webkit={len(webkit)}", flush=True)
    cache = Path.home() / ".cache/personal-cloud-bazel"
    caches = ["--repository_cache=" + str(cache / "repository"), "--disk_cache=" + str(cache / "actions")]
    subprocess.run([args.bazel, "run", operator(bool(webkit)), *caches], check=True)


if __name__ == "__main__":
    main()
