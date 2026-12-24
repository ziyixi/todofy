"""An app's service sections and what its plugins need of it: synthetic manifests show what is taken and refused."""

import json
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
from service_check import WITHOUT_PLUGIN, check, package_problems
from service_sections import SectionError, check_dependencies, go_source, service_sections

SCRIPTS = Path(__file__).absolute().parents[1]
MANIFEST = """
id = "notes"
target = "cloudflare"
[[workers]]
config = "notes/wrangler.toml"
manual_secrets = ["TOKEN"]
[[access]]
kind = "owner"
[[dependencies]]
id = "router"
app = "model-router"
service = "modelrouter.inference.v1.ModelService"
via = "binding"
name = "ROUTER"
attempt_ms = 130000
deadline_ms = 130000
attempts = 1
[plugins.ai]
[platform]
profile = "owner-app"
state = "stateless"
[platform.switcher]
order = 1
"""
CONFIG = """
name = "notes"
[vars]
MODE = "on"
[observability.traces]
enabled = true
destinations = ["traces"]
persist = false
[[services]]
binding = "ROUTER"
service = "model-router"
entrypoint = "Models"
"""
WITH_TASKS = tomllib.loads(CONFIG + '[[services]]\nbinding = "TASKS"\nservice = "tasks"\n')
BUNDLE = "export {\n  Notes as Ops,\n  handler as default\n};\n"
AI = {"plugin": "ai", "dependencies": [{"app": "model-router", "attempt_ms": 130000, "attempts": 1}]}


def problems(*needs: dict, manifest: str = MANIFEST) -> list[str]:
    return check(tomllib.loads(manifest), [tomllib.loads(CONFIG)], [BUNDLE], list(needs))


class Platform(unittest.TestCase):
    def test_a_store_the_worker_binds_is_declared(self):
        config = tomllib.loads(CONFIG + '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "notes"\n')
        refused = check(tomllib.loads(MANIFEST), [config], [BUNDLE], [AI])
        self.assertEqual(
            [problem.split()[0] for problem in refused], ["PLATFORM_STATE_NOTE_MISSING", "PLATFORM_DATA_MISSING"]
        )

    def test_a_job_on_the_vps_may_fill_the_backup_bucket(self):
        config = tomllib.loads(CONFIG + '[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "notes-backups"\n')
        manifest = MANIFEST.replace('state = "stateless"', 'state = "stateful"') + (
            '[platform.backup]\njob = "notes-snapshot"\n'
            '[platform.second_copy]\nnamespace = "notes-copies"\n'
            '[platform.restore_drill]\nby = "self"\njob = "notes-drill"\n'
            '[[platform.data]]\nname = "备份"\nkind = "files"\nwhere = "r2:BACKUPS"\nloss = "rebuildable"\nmax_gb = 1\n'
        )
        undeclared = [
            [item for item in check(tomllib.loads(text), [config], [BUNDLE], [AI]) if "PLATFORM_UNDECLARED" in item]
            for text in (manifest, manifest + '[platform.vps]\nnamespace = "notes"\n')
        ]
        self.assertEqual([len(found) for found in undeclared], [1, 0])

    def test_a_feature_only_cloudflare_has_is_named_with_what_replaces_it(self):
        config = tomllib.loads(CONFIG + '[browser]\nbinding = "BROWSER"\n')
        named = MANIFEST + '[platform.cloudflare_only]\nbrowser = "VPS 上另跑一个浏览器服务"\n'
        self.assertIn("browser 只有 Cloudflare 有", check(tomllib.loads(MANIFEST), [config], [BUNDLE], [AI])[0])
        self.assertEqual(check(tomllib.loads(named), [config], [BUNDLE], [AI]), [])
        self.assertIn("应用没有用 browser", problems(AI, manifest=named)[0])

    def test_a_call_to_another_service_is_a_dependency(self):
        self.assertIn("绑定 TASKS", check(tomllib.loads(MANIFEST), [WITH_TASKS], [BUNDLE], [AI])[0])
        of_a_plugin = {**WITH_TASKS, "services": [{"binding": "ASSISTANT_WATCH", "service": "watch"}]}
        found = check(tomllib.loads(MANIFEST), [of_a_plugin], [BUNDLE], [AI])
        self.assertFalse(any("ASSISTANT_WATCH" in problem for problem in found))

    def test_what_one_of_two_workers_has_the_app_has(self):
        core = tomllib.loads('name = "notes-core"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "notes"\n')
        needs = {"plugin": "ai", "exports": ["Ops"], "resources": [{"kind": "database", "name": "DB"}]}
        found = check(
            tomllib.loads(MANIFEST), [tomllib.loads(CONFIG), core], [BUNDLE, "export {\n  Core\n};\n"], [needs]
        )
        self.assertEqual(
            {problem.split()[0] for problem in found}, {"PLATFORM_STATE_NOTE_MISSING", "PLATFORM_DATA_MISSING"}
        )
        self.assertIn("绑定 TASKS", check(tomllib.loads(MANIFEST), [core, WITH_TASKS], [BUNDLE], [AI])[-1])


class Needs(unittest.TestCase):
    def test_an_app_may_use_one_plugin_more_than_once(self):
        self.assertEqual(problems(AI, AI), [])

    def test_every_need_that_is_met(self):
        resources = [
            {"kind": "service", "name": "ROUTER", "entrypoint": "Models"},
            {"kind": "var", "name": "MODE"},
            {"kind": "secret", "name": "TOKEN"},
            {"kind": "span_export", "name": "traces"},
        ]
        needs = AI | {"resources": resources, "exports": ["Ops"], "access": "owner", "platform": ["switcher"]}
        self.assertEqual(problems(needs), [])

    def test_every_need_that_is_not_met_is_named(self):
        cases = {
            "attempt_ms 小于": {"dependencies": [{"app": "model-router", "attempt_ms": 130001}]},
            "attempts 要等于 2": {"dependencies": [{"app": "model-router", "attempts": 2}]},
            "依赖 tasks": {"dependencies": [{"app": "tasks"}]},
            "unknown fields ['url']": {"dependencies": [{"app": "tasks", "url": "x"}]},
            "名为 DB 的 database 绑定": {"resources": [{"kind": "database", "name": "DB"}]},
            "entrypoint 要是 Other": {"resources": [{"kind": "service", "name": "ROUTER", "entrypoint": "Other"}]},
            "没有 OTHER": {"resources": [{"kind": "secret", "name": "OTHER"}]},
            'destinations = ["elsewhere"]': {"resources": [{"kind": "span_export", "name": "elsewhere"}]},
            "kind 只能是": {"resources": [{"kind": "d1", "name": "DB"}]},
            "没有导出 Tools": {"exports": ["Tools"]},
            'kind = "machine"': {"access": "machine"},
            "[platform.backup]": {"platform": ["backup"]},
            "needs 的字段不对": {"provider": "x"},
        }
        for expected, need in cases.items():
            with self.subTest(expected):
                found = problems({"plugin": "ai"} | need)
                self.assertEqual(len(found), 1, found)
                self.assertIn(expected, found[0])

    def test_the_build_file_and_app_toml_name_the_same_plugins(self):
        for needs, manifest in (((), MANIFEST), ((AI,), MANIFEST.replace("[plugins.ai]", ""))):
            found = problems(*needs, manifest=manifest)
            self.assertEqual(len(found), 1, found)
            self.assertIn("两边要一样", found[0])

    def test_a_plugins_package_is_not_used_past_the_plugin(self):
        plugins = {"ai-kit": "ai", "backup-kit": "backup"}
        used = [{"dependencies": {"@ziyixi/ai-kit": "workspace:*", "@ziyixi/worker-kit": "workspace:*", "pdfjs": "1"}}]
        both = [*used, {"dependencies": {"@ziyixi/backup-kit": "workspace:*"}}]
        self.assertEqual(package_problems("notes", {"ai"}, used, plugins), [])
        self.assertEqual(package_problems("notes", {"ai", "backup"}, both, plugins), [])
        (found,) = package_problems("notes", {"ai"}, both, plugins)
        self.assertIn("没有插件 backup", found)
        with patch.dict(WITHOUT_PLUGIN, {"notes": {"backup-kit": "invented"}}):
            self.assertEqual(package_problems("notes", {"ai"}, both, plugins), [])
            (unused,) = package_problems("notes", {"ai"}, used, plugins)
            self.assertIn("已经用不着", unused)
        # The package of `ai` hands over no needs (OWN_NEEDS) and is held to the same.
        without = tomllib.loads(MANIFEST.replace("[plugins.ai]", ""))
        (alone,) = check(without, [tomllib.loads(CONFIG)], [BUNDLE], [], packages=used)
        self.assertIn("没有插件 ai", alone)

    def test_a_capability_the_profile_needs_is_not_forgotten(self):
        found = problems(AI, manifest=MANIFEST.replace('state = "stateless"', 'state = "stateful"'))
        for capability in ("backup", "second_copy", "restore_drill"):
            self.assertTrue(any(f"PLATFORM_CAPABILITY_MISSING {capability}" in line for line in found), found)

    def test_the_command_fails_without_writing_its_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "app.toml").write_text(MANIFEST)
            (root / "need.json").write_text(json.dumps(AI | {"exports": ["Tools"]}))
            command = [sys.executable, SCRIPTS / "service_check.py", root / "app.toml", "--needs", root / "need.json"]
            result = subprocess.run([*command, "--out", root / "ok"], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1)
            self.assertIn("没有导出 Tools", result.stderr)
            self.assertFalse((root / "ok").exists())


class Sections(unittest.TestCase):
    def test_a_section_that_is_wrong_is_refused_without_its_value(self):
        changes = {
            'via = "binding"': 'via = "pipe"',
            'name = "ROUTER"': 'name = "secret-value"',
            "attempts = 1": "attempts = 99",
            "attempt_ms = 130000": "attempt_ms = 130001",
            "[plugins.ai]": "[plugins.Secret-Value]",
        }
        for old, new in changes.items():
            with self.subTest(new), self.assertRaises(SectionError) as caught:
                service_sections(tomllib.loads(MANIFEST.replace(old, new, 1)), "notes")
            self.assertNotIn("ecret-", str(caught.exception))

    def test_an_app_over_http_names_its_proto_or_says_why_not(self):
        over_http = MANIFEST.replace('via = "binding"', 'via = "http"')
        proto = 'service = "modelrouter.inference.v1.ModelService"'
        self.assertIn(proto, over_http)
        without = 'no_proto = "older routes"\nhost = "daily"'
        named = service_sections(tomllib.loads(over_http.replace(proto, without)), "notes")
        self.assertEqual(named["dependencies"][0]["host"], "daily")
        for wrong in (
            over_http.replace(proto, ""),
            over_http.replace(proto, 'host = "daily"'),
            over_http.replace(proto, 'no_proto = " "'),
            over_http.replace(proto, f'{proto}\nno_proto = "older routes"'),
            MANIFEST.replace(proto, f'{proto}\nhost = "daily"'),
        ):
            with self.assertRaises(SectionError):
                service_sections(tomllib.loads(wrong), "notes")

    def test_a_worker_declares_every_service_binding_or_none(self):
        router = {"dependencies": [], "plugins": {}}
        config = {"name": "notes", "services": [{"binding": "ROUTER", "service": "model-router"}]}
        configs = {"notes": [config], "model-router": [{"name": "model-router"}]}
        sections = {"notes": service_sections(tomllib.loads(MANIFEST), "notes"), "model-router": router}
        # The binding of another app's declared tools is written by the catalog, and that app declares it.
        config["services"].append({"binding": "ASSISTANT_WATCH", "service": "watch"})
        check_dependencies(sections, configs)
        config["services"].append({"binding": "HOME", "service": "dashboard"})
        with self.assertRaisesRegex(SectionError, "undeclared service bindings"):
            check_dependencies(sections, configs)

    def test_go_gets_the_dependencies_it_calls_over_http(self):
        manifest = tomllib.loads(MANIFEST.replace('via = "binding"', 'via = "http"'))
        source = go_source("notes", "declared", service_sections(manifest, "notes"))
        self.assertIn("var Router = goservice.DependencySpec{", source)
        self.assertIn('OriginVariable: "ROUTER"', source)
        self.assertIn("Attempt:        130000 * time.Millisecond", source)

    def test_a_call_over_http_names_its_proto_service_or_why_it_has_none(self):
        service = 'service = "modelrouter.inference.v1.ModelService"'
        http = MANIFEST.replace('via = "binding"', 'via = "http"')
        without = http.replace(service, 'no_proto = "versioned JSON"')
        self.assertEqual(service_sections(tomllib.loads(without), "notes")["dependencies"][0]["id"], "router")
        for text in (http.replace(service, ""), http.replace(service, service + '\nno_proto = "x"')):
            with self.assertRaisesRegex(SectionError, "names its proto service, or says"):
                service_sections(tomllib.loads(text), "notes")
        with self.assertRaisesRegex(SectionError, "no_proto"):
            service_sections(tomllib.loads(http.replace(service, 'no_proto = ""')), "notes")


if __name__ == "__main__":
    unittest.main()
