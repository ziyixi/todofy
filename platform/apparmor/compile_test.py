"""Compile the observer policy with the pinned Ubuntu parser, without loading it into the kernel."""

import subprocess
import sys
from pathlib import Path

# --base changes the parser's working directory. Keep paths absolute and inside the runfiles tree.
parser, policy = (Path(arg).absolute() for arg in sys.argv[1:])
etc = parser.parent.parent / "etc"
includes = etc / "apparmor.d"
subprocess.run(
    [
        parser,
        "--config-file",
        etc / "apparmor/parser.conf",
        "--base",
        includes,
        "--kernel-features",
        includes / "abi/4.0",
        "--skip-kernel-load",
        "--skip-cache",
        "--quiet",
        policy,
    ],
    check=True,
)
