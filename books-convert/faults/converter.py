"""The converter as its image starts it, for the fault tests: `python -m books_convert`."""

import os
import runpy
import sys
import tempfile
from pathlib import Path

from books_convert import tokens

if __name__ == "__main__":
    # On the server a container of its own does this first ([deployment.prepare] in app.toml): the service has no key.
    with tempfile.TemporaryDirectory() as folder:
        for name in ("BOOKS_TOKENS_FILE", "TRACES_TOKEN_FILE"):
            os.environ[name] = str(Path(folder) / name)
        tokens.write(os.environ)
        for name in tokens.KEYS:
            os.environ.pop(name, None)
        # The conversion's own process finds the package where this one does.
        os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, sys.path))
        runpy.run_module("books_convert", run_name="__main__", alter_sys=True)
