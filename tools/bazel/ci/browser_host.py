"""Name the browsers the tests of one planned browser group start, for the step that installs their OS libraries.

Browser tests start Chromium, whose missing libraries and fonts take about 15 seconds. WebKit's are 181 more
packages (222 MB with compilers and media codecs), so only a group with a test tagged `webkit` gets them.

Prints one step output, the input of `.github/actions/browser-packages`.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from plan import GROUPS, cache_family, query_labels

WEBKIT = "webkit"


def webkit_query(targets: Sequence[str]) -> str:
    """The tests among `targets` that start WebKit (recall/extension/bazel.bzl tags them)."""
    return f'attr("tags", "[\\[ ]{WEBKIT}[,\\]]", set({" ".join(targets)}))'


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
    print(f"BROWSER_HOST group={args.group} tests={len(targets)} webkit={len(webkit)}", file=sys.stderr)
    print("browsers=" + ("chromium-webkit" if webkit else "chromium"))


if __name__ == "__main__":
    main()
