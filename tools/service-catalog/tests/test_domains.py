"""The rules between the five domains (rule ISOLATION), on synthetic apps: what may cross, what is refused and what a
ledger entry covers. The repository's own apps are checked in .github/scripts/test_app_domains.py, with every source."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import catalog
import completeness
import domains

NO_OBJECTS: list[dict] = []


def app(domain: str, config: dict | None = None, volumes: tuple[str, ...] = (), source: str = "") -> domains.App:
    return domains.App(domain, (config,) if config else (), volumes, {"src/index.ts": source} if source else {})


def binds(name: str, service: str, entrypoint: str | None = None) -> dict:
    bound = {"binding": "X", "service": service}
    return {"name": name, "services": [bound if entrypoint is None else {**bound, "entrypoint": entrypoint}]}


def found(apps: dict[str, domains.App], objects: list[dict] = NO_OBJECTS) -> list[tuple[str, str]]:
    return [(finding.code, finding.key) for finding in domains.findings_of(apps, objects)]


def objects(text: str) -> list[dict]:
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "workloads.yaml"
        path.write_text(text, encoding="utf-8")
        return completeness.manifest_objects([path])


class BindingTests(unittest.TestCase):
    def test_a_business_domain_calls_the_platform_and_other_domains_through_proto_services(self):
        apps = {
            "watch": app("info", binds("watch", "tasks", "TaskInbox")),
            "tasks": app("work", binds("tasks", "model-router", "Inference")),
            "model-router": app("platform", {"name": "model-router"}),
        }
        self.assertEqual(found(apps), [])

    def test_the_platform_calls_a_business_app_only_through_its_own_or_a_shared_contract(self):
        apps = {
            "dashboard": app("platform", binds("home", "tasks", "Ops")),
            "tasks": app("work", {"name": "tasks"}),
        }
        self.assertEqual(found(apps), [])
        apps["dashboard"] = app("platform", binds("home", "tasks", "TasksApi"))
        self.assertEqual(found(apps), [("DOMAIN_PLATFORM_DEPENDS", "dashboard -> tasks (binding TasksApi)")])
        # Inside one domain the direction is free.
        apps["tasks"] = app("platform", {"name": "tasks"})
        self.assertEqual(found(apps), [])

    def test_the_front_door_calls_every_domain_but_only_through_proto_services(self):
        apps = {
            "personal-mcp": app("platform", binds("personal-mcp", "tasks", "TasksApi")),
            "tasks": app("work", {"name": "tasks"}),
        }
        self.assertEqual(found(apps), [])
        apps["personal-mcp"] = app("platform", binds("personal-mcp", "tasks", "Shortcut"))
        self.assertEqual(
            found(apps),
            [
                ("DOMAIN_NO_CONTRACT", "tasks Shortcut"),
                ("DOMAIN_PLATFORM_DEPENDS", "personal-mcp -> tasks (binding Shortcut)"),
            ],
        )

    def test_an_entrypoint_without_a_proto_service_is_a_finding_whoever_calls_it(self):
        source = (
            "export class Notes extends WorkerEntrypoint<Env> {}\n"
            "export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService {}\n"
            "export default class Default extends WorkerEntrypoint<Env> {}\n"
        )
        apps = {"tasks": app("work", {"name": "tasks"}, source=source)}
        self.assertEqual(found(apps), [("DOMAIN_NO_CONTRACT", "tasks Notes")])

    def test_a_binding_to_another_domain_names_an_entrypoint(self):
        apps = {"watch": app("info", binds("watch", "tasks")), "tasks": app("work", {"name": "tasks"})}
        self.assertEqual(found(apps), [("DOMAIN_NO_CONTRACT", "watch -> tasks (binding default)")])

    def test_a_service_of_no_known_app_is_left_to_the_run_that_knows_it(self):
        self.assertEqual(found({"tasks": app("work", binds("tasks", "elsewhere", "Api"))}), [])


class StorageTests(unittest.TestCase):
    def test_no_resource_is_bound_in_two_domains(self):
        for config, kind in (
            ({"d1_databases": [{"binding": "DB", "database_id": "one"}]}, "d1_databases"),
            ({"kv_namespaces": [{"binding": "KV", "id": "one"}]}, "kv_namespaces"),
            ({"r2_buckets": [{"binding": "R2", "bucket_name": "one"}]}, "r2_buckets"),
            ({"queues": {"consumers": [{"queue": "one"}]}}, "queues"),
        ):
            with self.subTest(kind=kind):
                apps = {
                    "tasks": app("work", {"name": "tasks", **config}),
                    "watch": app("info", {"name": "watch", **config}),
                }
                self.assertEqual(found(apps), [("DOMAIN_READS_DATA", f"watch -> tasks (resource {kind})")])
                apps["watch"] = app("work", {"name": "watch", **config})
                self.assertEqual(found(apps), [])

    def test_no_durable_object_of_another_domain_is_bound(self):
        config = {"name": "watch", "durable_objects": {"bindings": [{"name": "X", "script_name": "tasks"}]}}
        own = {"name": "tasks", "durable_objects": {"bindings": [{"name": "X"}]}}
        self.assertEqual(
            found({"watch": app("info", config), "tasks": app("work", own)}),
            [("DOMAIN_READS_DATA", "watch -> tasks (resource durable_objects)")],
        )

    def test_no_workload_mounts_or_calls_another_domains_service(self):
        manifests = objects(
            "kind: CronJob\nmetadata:\n  name: backup\n  labels:\n    app.kubernetes.io/part-of: platform\n"
            "spec:\n  volumes:\n    - persistentVolumeClaim:\n        claimName: news-data\n"
            "  env:\n    - value: http://news.personal-cloud.svc:8080/status\n"
            "---\nkind: Deployment\nmetadata:\n  name: news\n  labels:\n    app.kubernetes.io/part-of: news\n"
            "spec:\n  volumes:\n    - persistentVolumeClaim:\n        claimName: news-data\n"
            "---\nkind: Service\nmetadata:\n  name: news\n"
        )
        apps = {"platform": app("platform"), "news": app("info", volumes=("news-data",))}
        self.assertEqual(
            found(apps, manifests),
            [
                ("DOMAIN_PLATFORM_DEPENDS", "platform -> news (http news)"),
                ("DOMAIN_READS_DATA", "platform -> news (volume news-data)"),
            ],
        )
        # The same address in a shipped source, and none of it inside one domain.
        apps["platform"] = app("platform", source='ORIGIN = "http://news:8080"')
        self.assertEqual(
            found(apps, [item for item in manifests if item["name"] == "news"]),
            [("DOMAIN_PLATFORM_DEPENDS", "platform -> news (http news)")],
        )
        self.assertEqual(found({**apps, "news": app("platform", volumes=("news-data",))}, manifests), [])

    def test_a_declared_http_call_names_a_proto_service(self):
        def calls(domain: str, service: str | None) -> domains.App:
            return domains.App(domain, (), (), {}, ({"app": "tasks", "service": service},))

        tasks = app("work", {"name": "tasks"})
        contract, key = "tasks.ui.v1.TasksUiService", "news -> tasks (http tasks)"
        self.assertEqual(found({"news": calls("info", contract), "tasks": tasks}), [])
        self.assertEqual(found({"news": calls("info", None), "tasks": tasks}), [("DOMAIN_NO_CONTRACT", key)])
        # Inside one domain a call needs none, and the platform calls no business app through that app's own contract.
        self.assertEqual(found({"news": calls("work", None), "tasks": tasks}), [])
        self.assertEqual(
            found({"news": calls("platform", contract), "tasks": tasks}), [("DOMAIN_PLATFORM_DEPENDS", key)]
        )

    def test_a_declaration_says_the_contract_of_the_same_call_in_a_manifest(self):
        manifests = objects(
            "kind: Deployment\nmetadata:\n  name: tasks\n  labels:\n    app.kubernetes.io/part-of: tasks\n"
            "---\nkind: Service\nmetadata:\n  name: tasks\n"
        )
        source = {"src/client.ts": 'ORIGIN = "http://tasks:8080"'}
        call = {"app": "tasks", "service": "tasks.ui.v1.TasksUiService"}
        apps = {"news": domains.App("info", (), (), source, (call,)), "tasks": app("work")}
        self.assertEqual(found(apps, manifests), [])
        self.assertEqual([edge.contract for edge in domains.edges_of(apps, manifests)], [call["service"]])


class SourceTests(unittest.TestCase):
    def test_the_platform_imports_no_business_contract(self):
        tasks = app("work", {"name": "tasks"})
        for source, package in (
            ("import { Task } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_wire'", "tasks.ui.v1"),
            ("from ziyixi_proto.tasks.ui.v1 import tasks_ui_pb2", "tasks.ui.v1"),
            ('import tasksv1 "github.com/example/todofy/proto/tasks/ui/v1"', "tasks.ui.v1"),
        ):
            with self.subTest(source=source):
                self.assertEqual(
                    found({"fleet": app("platform", source=source), "tasks": tasks}),
                    [("DOMAIN_PLATFORM_DEPENDS", f"fleet -> tasks (proto {package})")],
                )
                self.assertEqual(found({"watch": app("info", source=source), "tasks": tasks}), [])
        shared = "import { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire'\nimport { rpc } from '@ziyixi/proto/rpc'"
        self.assertEqual(found({"fleet": app("platform", source=shared), "tasks": tasks}), [])

    def test_only_shipped_sources_count(self):
        for path in ("worker/src/index.ts", "src/app/reader.py", "go/server/server.go"):
            self.assertTrue(domains.shipped(PurePosixPath(path)), path)
        for path in (
            "worker/test/index.ts",
            "worker/src/index.test.ts",
            "tests/test_reader.py",
            "go/server/server_test.go",
            "deploy/deploy-vars.mjs",
            "tools/export.py",
            "wrangler.toml",
        ):
            self.assertFalse(domains.shipped(PurePosixPath(path)), path)

    def test_a_contract_belongs_to_the_app_its_first_segment_names(self):
        apps = ("mail-hero", "personal-mcp", "platform")
        self.assertEqual(domains.proto_owner("mailhero.ui.v2", apps), "mail-hero")
        self.assertEqual(domains.proto_owner("assistant.records.v1", apps), "personal-mcp")
        self.assertIsNone(domains.proto_owner("ops.v1", apps))
        self.assertIsNone(domains.proto_owner("elsewhere.v1", apps))


class LedgerTests(unittest.TestCase):
    def root(self, data: object) -> Path:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        (root / domains.BASELINE).parent.mkdir(parents=True)
        (root / domains.BASELINE).write_text(json.dumps(data), encoding="utf-8")
        return root

    def test_the_ledger_only_loses_entries(self):
        baseline = {"a -> b (http b)", "c Api"}
        still = [domains.Finding("DOMAIN_NO_CONTRACT", "c Api", ""), domains.Finding("DOMAIN_NO_CONTRACT", "d Api", "")]
        self.assertEqual(json.loads(domains.lowered(baseline, still)), {"known": ["c Api"]})

    def test_a_ledger_of_another_shape_is_refused(self):
        self.assertEqual(domains.read_baseline(self.root({"known": ["a", "b"]})), {"a", "b"})
        for data in ({"known": ["b", "a"]}, {"known": ["a", "a"]}, {"known": [1]}, {"known": []} | {"more": 1}, []):
            with self.subTest(data=data), self.assertRaises(catalog.CatalogError):
                domains.read_baseline(self.root(data))


class PrivateTests(unittest.TestCase):
    MANIFEST = 'domain = "{domain}"\ntarget = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n'

    def checkout(self, files: dict[str, str]) -> Path:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        for name, text in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text, encoding="utf-8")
        return root

    def test_a_private_app_is_read_like_a_public_one(self):
        root = self.checkout(
            {
                "alpha/app.toml": self.MANIFEST.format(domain="money"),
                "alpha/worker/wrangler.toml": 'name = "alpha"\n[[services]]\nbinding = "T"\nservice = "tasks"\n'
                'entrypoint = "TasksApi"\n',
                "alpha/worker/src/index.ts": "export class Side extends WorkerEntrypoint<Env> {}\n",
                "alpha/worker/test/index.ts": "export class Fake extends WorkerEntrypoint<Env> {}\n",
            }
        )
        apps, manifests = domains.private_side(root, {})
        self.assertEqual((apps["alpha"].domain, len(apps["alpha"].sources), manifests), ("money", 1, []))
        public = {"tasks": app("work", {"name": "tasks"})}
        self.assertEqual(found({**public, **apps}), [("DOMAIN_NO_CONTRACT", "alpha Side")])

    def test_a_private_app_names_its_domain(self):
        root = self.checkout({"alpha/app.toml": self.MANIFEST.replace('domain = "{domain}"\n', "")})
        with self.assertRaises(catalog.CatalogError):
            domains.private_side(root, {})

    def test_a_private_run_prints_codes_only(self):
        root = self.checkout({"alpha/app.toml": self.MANIFEST.format(domain="elsewhere")})
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = domains.private_main(catalog.Catalog(root, {}, {}, [], [], [], []), root, names=False)
        self.assertEqual(status, 1)
        self.assertRegex(output.getvalue(), r"\A::error::PRIVATE_DOMAINS_[A-Z]+\n\Z")


if __name__ == "__main__":
    unittest.main()
