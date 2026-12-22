"""What a release takes, read from an application's own files (release_unit.py), on a made-up application."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
from release_unit import UnitError, github_secrets, release_table, secret_inputs, workers, wrapper_inputs

CORE = """
name = "demo-core"
account_id = "0123"
[[d1_databases]]
binding = "DB"
"""
EDGE = """
name = "demo"
account_id = "0123"
[assets]
directory = "../dist"
[[services]]
binding = "CORE"
service = "demo-core"
[[services]]
binding = "OTHER"
service = "elsewhere"
[vars]
PUBLIC_HOST = "demo.example.com"
ACCESS_AUDIENCE = "aud"
LIMITS = { ignored = true }
"""
MANIFEST = """
id = "demo"
[[workers]]
config = "demo/edge/wrangler.toml"
[workers.release]
access_paths = ["/", "/api/v1/things"]
take_hosts = ["dns:demo.example.com"]
[[workers]]
config = "demo/wrangler.toml"
[[access]]
kind = "owner"
worker = "demo"
paths = [""]
"""


class UnitTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.write("demo/app.toml", MANIFEST)
        self.write("demo/wrangler.toml", CORE)
        self.write("demo/edge/wrangler.toml", EDGE)
        self.write("demo/deploy/deploy-vars.mjs", "// deploy-vars-inputs exec: GITHUB_SHA\n")
        self.write(
            "demo/edge/deploy/deploy-vars.mjs",
            "// deploy-vars-inputs exec: GITHUB_SHA\n"
            "// deploy-vars-inputs secrets: DEMO_ACCESS_OWNER DEMO_ACCESS_OWNER_ALIASES\n"
            "// deploy-vars-inputs secrets: DEMO_REPORT_KEY\n",
        )
        self.write(
            "config/github-secrets.toml",
            "[secrets]\nDASHBOARD_ACCESS_OWNER = {}\nDASHBOARD_ACCESS_OWNER_ALIASES = {}\nDEMO_REPORT_KEY = {}\n"
            "DEMO_WORKER_SECRETS = {}\n",
        )
        self.spec("demo", "DEMO_WORKER_SECRETS")
        self.spec("demo-core", "DEMO_CORE_WORKER_SECRETS")

    def write(self, path, text):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def spec(self, worker, secret, required=()):
        self.write(
            f"tools/cloud-config/secrets/{worker}.json",
            json.dumps({"github_secret": secret, "required": list(required)}),
        )

    def test_a_worker_is_read_from_its_own_files_and_ships_after_the_one_it_binds(self):
        core, edge = workers(self.root, "demo")
        self.assertEqual((core.name, core.directory, core.d1, core.assets), ("demo-core", "demo", "DB", False))
        self.assertEqual((core.host, core.access_paths, core.inputs), ("", (), {}))
        self.assertEqual((edge.name, edge.directory, edge.d1, edge.assets), ("demo", "demo/edge", None, True))
        self.assertEqual((edge.host, edge.access_paths), ("demo.example.com", ("/", "/api/v1/things")))
        self.assertEqual((edge.remove_hosts, edge.take_hosts), ((), ("dns:demo.example.com",)))
        self.assertEqual(edge.variables, {"PUBLIC_HOST": "demo.example.com", "ACCESS_AUDIENCE": "aud"})

    def test_workers_that_bind_each_other_have_no_order(self):
        self.write("demo/wrangler.toml", CORE + '[[services]]\nbinding = "EDGE"\nservice = "demo"\n')
        with self.assertRaisesRegex(UnitError, "bind each other"):
            workers(self.root, "demo")

    def test_access_is_not_asked_before_its_application_exists(self):
        self.write("demo/edge/wrangler.toml", EDGE.replace('ACCESS_AUDIENCE = "aud"', 'ACCESS_AUDIENCE = ""'))
        self.assertEqual(workers(self.root, "demo")[1].access_paths, ())

    def test_the_applications_own_check_is_the_script_beside_its_configuration(self):
        self.assertIsNone(workers(self.root, "demo")[1].check)
        self.write("demo/edge/deploy/check.mjs", "")
        self.assertEqual(workers(self.root, "demo")[1].check, "deploy/check.mjs")

    def test_an_input_is_the_github_secret_of_its_name_and_a_missing_owner_is_homes(self):
        self.assertEqual(
            secret_inputs(self.root, "demo/edge", "demo"),
            {
                "DEMO_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
                "DEMO_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
                "DEMO_REPORT_KEY": "DEMO_REPORT_KEY",
                "DEMO_WORKER_SECRETS": "DEMO_WORKER_SECRETS",
            },
        )
        self.assertEqual(
            github_secrets(self.root, "demo"),
            ["DASHBOARD_ACCESS_OWNER", "DASHBOARD_ACCESS_OWNER_ALIASES", "DEMO_REPORT_KEY", "DEMO_WORKER_SECRETS"],
        )

    def test_an_input_that_no_github_secret_holds_is_refused(self):
        self.write("demo/edge/deploy/deploy-vars.mjs", "// deploy-vars-inputs secrets: DEMO_UNKNOWN\n")
        with self.assertRaisesRegex(UnitError, "DEMO_UNKNOWN"):
            workers(self.root, "demo")
        # The same for the map of a Worker that cannot run without it.
        self.spec("demo-core", "DEMO_CORE_WORKER_SECRETS", ["KEY"])
        with self.assertRaisesRegex(UnitError, "DEMO_CORE_WORKER_SECRETS"):
            secret_inputs(self.root, "demo", "demo-core")

    def test_a_mode_may_take_several_lines(self):
        text = "// deploy-vars-inputs exec: A B\n// deploy-vars-inputs exec: C\n// inputs exec: D\n"
        self.assertEqual(wrapper_inputs(text), {"exec": ["A", "B", "C"]})

    def table(self, release, paths=("",)):
        manifest = {"access": [{"kind": "owner", "worker": "demo", "paths": list(paths)}]} if paths else {}
        return release_table("demo", {"release": release}, manifest, {"name": "demo"})

    def test_a_worker_whose_whole_host_is_guarded_is_asked_at_its_root(self):
        self.assertEqual(self.table({}), {"access_paths": ["/"]})
        self.assertEqual(self.table({}, paths=()), {"access_paths": []})
        self.assertEqual(self.table({"access_paths": []}), {"access_paths": []})
        with self.assertRaisesRegex(UnitError, "name what it must answer"):
            self.table({}, paths=("_",))
        with self.assertRaisesRegex(UnitError, "no .* rule of kind owner"):
            self.table({"access_paths": ["/"]}, paths=())

    def test_a_release_table_holds_only_checked_values(self):
        for table in (
            {"notes": "x"},
            {"access_paths": "/"},
            {"access_paths": ["/", "/"]},
            {"access_paths": [""]},
            {"access_paths": ["/a b"]},
            {"access_paths": ["/$(id)"]},
            {"remove_hosts": ["worker:old.example.com"]},
            {"remove_hosts": ["-"]},
            {"take_hosts": ["old.example.com"]},
            {"take_hosts": [1]},
        ):
            with self.subTest(table=table), self.assertRaises(UnitError):
                self.table(table)
        table = {"access_paths": ["/"], "remove_hosts": ["old.example.com/*"], "take_hosts": ["route:a.example.com/*"]}
        self.assertEqual(self.table(table), table)


if __name__ == "__main__":
    unittest.main()
