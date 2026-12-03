"""Run the documentation checks (docs_audit.py) on the declared Markdown and the sources the documents name."""

import json
import sys
import unittest
from pathlib import Path

from audit_workspace import stage

sources, documents = sys.argv[1:3]
declared = json.loads(Path(documents).read_text())
if not declared or any(not path.endswith(".md") for path in declared):
    raise SystemExit("The documentation manifest must hold Markdown files only, and at least one")
stage(sources, documents, git_index=True)
import docs_audit  # noqa: E402  (the staged copy: stage() put the workspace's .github/scripts first on sys.path)

suite = unittest.defaultTestLoader.loadTestsFromModule(docs_audit)
if not suite.countTestCases():
    raise SystemExit("The documentation checks contain no tests")
result = unittest.TextTestRunner(verbosity=1).run(suite)
raise SystemExit(not result.wasSuccessful())
