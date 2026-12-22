"""A Worker is written on the service kit (docs/service-kit.md): python3 -m unittest discover -s .github/scripts

This is the kit's part of rule PLATFORM of tools/rules/rules.toml. An app's own build checks what its app.toml declares
(tools/service-catalog/service_check.py), but only an app whose root BUILD file calls `worker_app` has that check, so a
new app must. OLD names the apps that still write their build by hand; a pull request that converts one removes its
line, and nothing is added. An app of FILES_ONLY has no Worker code to build: the test holds it to that.
"""

import re
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog  # noqa: E402

OLD = {
    "dashboard",
    "todofy",
}
# The website is a static Next.js export: its Worker serves files and has no `main`, so the kit has nothing to build,
# to start or to fail there. Its release has its own workflow and browser checks (website/docs/release.md).
FILES_ONLY = {"website"}


class ServiceKit(unittest.TestCase):
    def test_every_new_worker_is_built_by_the_kit(self):
        catalog = load_catalog(REPO)
        coded = {worker["app"] for worker in catalog.workers if "main" in catalog.configs[worker["script"]]}
        workers = {app for app, manifest in catalog.apps.items() if manifest["target"] == "cloudflare"}
        self.assertEqual(workers - coded, FILES_ONLY)
        workers &= coded
        on_kit = {
            app
            for app in workers
            if re.search(r"^worker_app\(", (REPO / app / "BUILD.bazel").read_text(encoding="utf-8"), re.MULTILINE)
        }
        self.assertLessEqual({"links", "newsletter-console", "ui"}, on_kit)
        self.assertEqual(sorted(workers - on_kit - OLD), [], "start an app with tools/new_app.py (docs/service-kit.md)")
        self.assertEqual(sorted(OLD & on_kit), [], "converted: remove it from OLD")


if __name__ == "__main__":
    unittest.main()
