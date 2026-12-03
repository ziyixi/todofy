"""Run the existing repository audit suite on declared sources."""

import json
import sys
import unittest
from pathlib import Path

from audit_workspace import stage

# Markdown is checked by docs_test (docs_audit.py) from //:repository_doc_files. A document in this manifest
# would make every documentation edit reselect the whole-repository audits again.
markdown = [path for path in json.loads(Path(sys.argv[1]).read_text()) if path.lower().endswith(".md")]
if markdown:
    raise SystemExit(
        f"Markdown must not enter the repository audit manifest ({len(markdown)} files, first {markdown[0]}); "
        "it belongs to doc_audit_files"
    )
root = stage(sys.argv[1], git_index=True)
suite = unittest.defaultTestLoader.discover(str(root / ".github/scripts"))
if not suite.countTestCases():
    raise SystemExit("The declared repository audit suite contains no tests")
result = unittest.TextTestRunner(verbosity=1).run(suite)
raise SystemExit(not result.wasSuccessful())
