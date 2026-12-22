"""The converter as its image starts it, for the fault tests: `python -m books_convert`."""

import os
import runpy
import sys

if __name__ == "__main__":
    # The conversion's own process finds the package where this one does.
    os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, sys.path))
    runpy.run_module("books_convert", run_name="__main__", alter_sys=True)
