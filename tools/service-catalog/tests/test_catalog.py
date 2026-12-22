"""Catalog invariants, synthetic failure cases, and the pre-P5 public metadata contract."""

import dataclasses
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import catalog
import ci_jobs

DEMO = """version = 1
id = "demo"
domain = "work"
target = "cloudflare"
[[workers]]
config = "demo/wrangler.toml"
hosts = ["demo"]
entry = "demo"
role = "Synthetic Worker"
position = 1
[[entries]]
id = "demo"
name = "Demo"
description = "Synthetic catalog fixture"
group = "apps"
icon = "mail"
accent = "blue"
worker = "demo"
url_path = "/"
access = false
app_only_signals = []
order = 1
position = 1
[entries.status]
type = "none"
reason = "binding_pending"
note = "合成的入口，Home 绑定后接入"
"""
# The fixture's status, whole: tests that give the entry another status replace all of it.
NONE = 'type = "none"\nreason = "binding_pending"\nnote = "合成的入口，Home 绑定后接入"'
CONFIG = """name = "demo"
[[routes]]
pattern = "demo.ziyixi.science"
custom_domain = true
[vars]
PUBLIC_HOST = "demo.ziyixi.science"
"""
PROFILE = """version = 1
zone = "ziyixi.science"
repository = "ziyixi/todofy"
access_issuer = "https://ziyixi.cloudflareaccess.com"
workers_dev_subdomain = "cloudflare-579"
platform_hostname = "fleet.ziyixi.science"
[vps]
platform_runtime_host = "platform-runtime.ziyixi.science"
k3s_api_host = "k3s-api.ziyixi.science"
namespace = "personal-cloud"
state_root = "/srv/todofy"
observer_node_key = "vps"
expected_daemons = ["k3s", "ssh"]
"""


class CatalogTests(unittest.TestCase):
    def fixture(self, manifest=DEMO, config=CONFIG):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        (root / "config").mkdir()
        (root / "config/cloud.toml").write_text(PROFILE)
        (root / "demo").mkdir()
        (root / "demo/app.toml").write_text(manifest)
        (root / "demo/wrangler.toml").write_text(config)
        return root

    def test_existing_public_metadata_is_unchanged_except_new_ops_monitors(self):
        loaded = catalog.load_catalog()
        before = json.loads((Path(__file__).parent / "home-before-p5.json").read_text())
        keys = (
            "id",
            "name",
            "description",
            "group",
            "icon",
            "accent",
            "url",
            "access",
            "status",
            "tile_metric",
            "app_only_signals",
            "order",
        )
        existing = [
            entry for entry in before["entries"] if entry["id"] not in {"self-hosted", "newsletter", "notion-publish"}
        ]
        # Tasks replaced Todoist as the task store, which Todofy's description named, and took its planning and
        # reminder (2026-10-21).
        renamed = {"todofy": "邮件摘要与每日报告"}
        existing = [entry | {"description": renamed.get(entry["id"], entry["description"])} for entry in existing]
        # Every app has one name, the one the shared app switcher, its own bar and its tab title use (2026-12-07).
        names = {
            "fleet": "服务器",
            "model-router": "模型路由",
            "newsletter-console": "每日简报",
            "mail-hero": "邮件 › 收件",
            "todofy": "邮件 › 摘要",
            "mailsort": "邮件 › 分拣",
            "tasks": "任务",
        }
        existing = [entry | {"name": names.get(entry["id"], entry["name"])} for entry in existing]
        # The links app answers ops-v1 with its daily backup's age and failures (2026-10-28), and keeps its public probe
        # beside it.
        probe = {
            key: value
            for key, value in next(e for e in existing if e["id"] == "links")["status"].items()
            if key not in {"type", "enabled"}
        }
        # Both copy their newest backup into Dropbox, and report its two warnings in their details (2026-11-28).
        copies = ["second_copy_failed", "second_copy_stale"]
        # The TypeScript copies also check the last complete copy before the next one (2026-12-11).
        checked = [*copies, "second_copy_missing"]
        monitored = {
            "links": {
                "status": {"type": "ops_v1", "binding": "LINKS", "guard": False, "probe": probe},
                "app_only_signals": ["backup_stale", "backup_failed", *checked],
            },
            # Watch's own daily backup adds its two signals to the app-only list (2026-10-28), and its
            # monthly restore drill two more (2026-12-10).
            "watch": {
                "app_only_signals": [
                    "maintenance_mode",
                    "backup_stale",
                    "backup_failed",
                    *checked,
                    "restore_drill_failed",
                    "restore_drill_stale",
                ]
            },
            # Mail Hero's snapshots and Todofy's backups have their second copies too (2026-11-29); Mail
            # Hero's rolling retention also says when it holds another lineage's snapshots (2026-12-10).
            "mail-hero": {
                "app_only_signals": ["backup_stale", "backup_active", *checked, "second_copy_retention_held"]
            },
            "todofy": {
                "app_only_signals": ["backup_stale", "backup_failed", "backup_disabled", "backup_active", *copies]
            },
        }
        existing = [entry | monitored.get(entry["id"], {}) for entry in existing]
        existing_ids = {entry["id"] for entry in existing}
        entries = [{key: entry[key] for key in keys} for entry in loaded.entries if entry["id"] in existing_ids]
        self.assertEqual(entries, existing)
        sync = next(entry for entry in loaded.entries if entry["id"] == "notion-publish")
        self.assertEqual(sync["name"], "网站同步")
        self.assertEqual(sync["status"], {"type": "ops_v1", "binding": "NOTION_PUBLISH", "guard": False})
        # The Workers of the snapshot keep their metadata and order; a Worker added since is not in it.
        recorded = {worker["script"] for worker in before["workers"]}
        workers = [
            {key: worker[key] for key in ("script", "entry", "role")}
            for worker in loaded.workers
            if worker["script"] in recorded
        ]
        self.assertEqual(workers, before["workers"])

    def test_operation_table_rows_follow_the_declarations(self):
        loaded = catalog.load_catalog()
        watch = [op for op in loaded.operations if op["entry"] == "watch" and op["method"] == "run_op"]
        self.assertEqual(
            catalog.operation_table_rows(watch).splitlines(),
            [
                (
                    "  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, "
                    "perUtcDay: 1, via: null },"
                ),
                (
                    "  pause_checks: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, "
                    "perUtcDay: null, via: null },"
                ),
            ],
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "watch/worker/src/op-runs.ts"
            source.parent.mkdir(parents=True)
            source.write_text(
                "export const OPERATION_TABLE = {\n  // BEGIN service-catalog operation-table\n  stale: {},\n"
                "  // END service-catalog operation-table\n} as const;\n"
            )
            (root / "watch/worker/test").mkdir()
            (root / "watch/worker/test/op-runs.test.ts").write_text("  // BEGIN service-catalog operation-table\n")
            moved = catalog.Catalog(root, {"watch": loaded.apps["watch"]}, {}, [], [], [], loaded.operations)
            files = catalog.operation_table_files(moved)
            self.assertEqual(list(files), ["watch/worker/src/op-runs.ts"])
            self.assertIn(catalog.operation_table_rows(watch), files["watch/worker/src/op-runs.ts"])
            self.assertNotIn("stale", files["watch/worker/src/op-runs.ts"])
            # A second holder in the same app is refused.
            (root / "watch/worker/src/copy.ts").write_text(source.read_text())
            with self.assertRaises(catalog.CatalogError):
                catalog.operation_table_files(moved)

    def test_vault_credentials_follow_the_vault_checklist(self):
        loaded = catalog.load_catalog()
        self.assertEqual(
            catalog.vault_credentials_region("mailsort", ["GMAIL_CLIENT_ID", "GMAIL_REFRESH_TOKEN"]).splitlines(),
            [
                "// prettier-ignore",
                "export const VAULT_CREDENTIALS = {",
                "  app: 'mailsort',",
                "  names: [",
                "    'GMAIL_CLIENT_ID',",
                "    'GMAIL_REFRESH_TOKEN',",
                "  ],",
                "} as const;",
            ],
        )
        files = catalog.vault_credentials_files(loaded)
        # Every public app with a vaulted Worker secret or do_state credential reports them, but the exempt ones.
        reporting = {path.split("/")[0] for path in files}
        wanted = {row["app"] for row in catalog.vault_checklist(loaded) if row["held_in"] in catalog.VAULT_REPORTED}
        self.assertEqual(reporting, wanted - set(catalog.VAULT_REPORT_EXEMPT))
        self.assertLessEqual(set(catalog.VAULT_REPORT_EXEMPT), wanted)
        self.assertIn("    'REPORT_BASIC_AUTH_SHA256',\n", files["todofy/gateway/src/ops.ts"])
        self.assertIn("    'dropbox_refresh_token',\n", files["storage/worker/src/state.ts"])
        home = files["dashboard/worker/src/vault-copy.ts"]
        region = home[
            home.index("// BEGIN service-catalog vault-credentials") : home.index(
                "// END service-catalog vault-credentials"
            )
        ]
        self.assertIn("'PLATFORM_OPS_TOKEN'", region)
        self.assertNotIn("VAULT_FINGERPRINTS", region)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "mailsort/worker/src/ops.ts"
            source.parent.mkdir(parents=True)
            source.write_text(
                "// BEGIN service-catalog vault-credentials\nstale\n// END service-catalog vault-credentials\n"
            )
            (root / "mailsort/worker/test").mkdir()
            (root / "mailsort/worker/test/ops.test.ts").write_text("// BEGIN service-catalog vault-credentials\n")
            moved = catalog.Catalog(
                root,
                {"mailsort": loaded.apps["mailsort"]},
                {},
                [],
                [],
                [],
                loaded.operations,
                platform={"mailsort": loaded.platform["mailsort"]},
            )
            generated = catalog.vault_credentials_files(moved)
            self.assertEqual(list(generated), ["mailsort/worker/src/ops.ts"])
            self.assertIn("'GMAIL_REFRESH_TOKEN'", generated["mailsort/worker/src/ops.ts"])
            self.assertNotIn("stale", generated["mailsort/worker/src/ops.ts"])
            # A second holder, or none for an app with vaulted credentials, is refused.
            (root / "mailsort/worker/src/copy.ts").write_text(source.read_text())
            with self.assertRaises(catalog.CatalogError):
                catalog.vault_credentials_files(moved)
            (root / "mailsort/worker/src/copy.ts").unlink()
            source.unlink()
            with self.assertRaises(catalog.CatalogError):
                catalog.vault_credentials_files(moved)

    def test_capability_reports_name_each_declared_capability_evidence(self):
        loaded = catalog.load_catalog()
        rows = catalog.capability_reports(loaded)
        keyed = {(row["source"], row["capability"]): (row["from"], row["counter"]) for row in rows}
        self.assertEqual(len(keyed), len(rows))
        self.assertEqual(keyed[("tasks", "backup")], ("tasks", None))
        self.assertEqual(keyed[("tasks", "second_copy")], ("tasks", "second_copy_at_ms"))
        self.assertEqual(keyed[("personal-mcp", "restore_drill")], ("personal-mcp", "restore_drill_age_hours"))
        self.assertEqual(keyed[("dashboard", "restore_drill")], ("storage", "drill_home_age_hours"))
        self.assertEqual(keyed[("links", "restore_drill")], ("storage", "drill_links_age_hours"))
        self.assertEqual(keyed[("mail-hero", "restore_drill")], ("storage", "drill_mail_hero_age_hours"))
        self.assertEqual(keyed[("model-router", "restore_drill")], ("model-router", "restore_drill_age_hours"))
        self.assertEqual(keyed[("storage", "restore_drill")], ("storage", "drill_storage_age_hours"))
        # A VPS backup job's evidence is Storage's, under the name Storage keeps that job's copy by (the platform
        # backup's `vps`, the KV store's `kv`), for each app it backs up, under the app's status entry or first entry.
        for source, name in (("newsletter", "vps"), ("platform-runtime", "vps"), ("kv-store", "kv")):
            self.assertEqual(keyed[(source, "backup")], ("storage", f"{name}_backup_age_hours"))
            self.assertEqual(keyed[(source, "second_copy")], ("storage", f"{name}_copy_age_hours"))
            self.assertEqual(keyed[(source, "restore_drill")], ("storage", f"drill_{name}_age_hours"))
        # Home's own backup and second copy are its own conditions; an archive and an opt-out report nothing.
        self.assertEqual({capability for source, capability in keyed if source == "dashboard"}, {"restore_drill"})
        self.assertNotIn(("recall", "backup"), keyed)
        self.assertNotIn(("model-router", "second_copy"), keyed)
        # A declared capability whose evidence no status Home keeps can report is refused.
        platform = dict(loaded.platform)
        block = platform["platform"]
        platform["platform"] = {
            **block,
            "capabilities": {
                **block["capabilities"],
                "backup": {"opt_out": None, "form": "binding", "name": "X", "every_hours": None},
            },
        }
        with self.assertRaisesRegex(catalog.CatalogError, "platform.platform backup report"):
            catalog.capability_reports(dataclasses.replace(loaded, platform=platform))
        # Home's own drill is its own condition; a drill Storage runs for Home is a report.
        home = loaded.platform["dashboard"]
        own = {
            **loaded.platform,
            "dashboard": {
                **home,
                "capabilities": {**home["capabilities"], "restore_drill": {"opt_out": None, "by": "self", "job": None}},
            },
        }
        self.assertNotIn(
            "dashboard",
            {row["source"] for row in catalog.capability_reports(dataclasses.replace(loaded, platform=own))},
        )

    def test_storage_job_copies_are_the_fixed_clients_storage_keeps(self):
        """STORAGE_JOB_COPIES holds the same (name, namespace) pairs as Storage's fixed backup clients, and each job is
        a VPS backup job an app declares."""
        sources = {
            "vps-backup.ts": ("VPS_APP", "VPS_NAMESPACE"),
            "kv-backup.ts": ("KV_APP", "KV_NAMESPACE"),
        }
        pairs = set()
        for name, (app, namespace) in sources.items():
            text = (catalog.REPO / "storage/worker/src" / name).read_text()
            values = [re.search(rf"export const {key} = '([a-z0-9-]+)';", text) for key in (app, namespace)]
            self.assertTrue(all(values), name)
            pairs.add((values[0][1], values[1][1]))
        self.assertEqual({(item["name"], item["namespace"]) for item in catalog.STORAGE_JOB_COPIES.values()}, pairs)
        loaded = catalog.load_catalog()
        jobs = {
            block["capabilities"]["backup"]["name"]
            for block in loaded.platform.values()
            if block is not None
            and block["capabilities"].get("backup", {}).get("form") == "job"
            and block["capabilities"]["backup"]["opt_out"] is None
        }
        self.assertEqual(set(catalog.STORAGE_JOB_COPIES), jobs)

    def test_private_switcher_places_name_the_app_s_one_page_entry(self):
        def block(switcher):
            return catalog.platform_block(
                {
                    "target": "cloudflare",
                    "platform": {
                        "profile": "owner-app",
                        "state": "stateless",
                        "switcher": switcher,
                    },
                },
                "demo",
            )

        page = {"id": "demo", "group": "apps", "url": "https://demo.example/"}
        services = {"id": "demo-ops", "group": "services", "url": "https://demo.example/"}
        hidden = {"id": "demo-ui", "group": "hidden", "url": "https://demo-ui.example/"}
        place = block({"group": "research", "order": 2})  # an older private app.toml: `group` is not read
        self.assertEqual(
            catalog.private_switcher_places(place, [services, page]),
            [{"entry": "demo", "order": 2}],
        )
        self.assertEqual(
            catalog.private_switcher_places(place, [services, hidden])[0]["entry"],
            "demo-ui",
        )
        # A service without an apps or hidden entry: its one entry with a URL is its page.
        self.assertEqual(
            catalog.private_switcher_places(place, [services, {"id": "demo-jobs", "group": "services", "url": None}]),
            [{"entry": "demo-ops", "order": 2}],
        )
        # No declaration or an opt-out: no place. No entry with a URL, or two pages: refused, unnamed.
        self.assertEqual(catalog.private_switcher_places(None, [page]), [])
        self.assertEqual(
            catalog.private_switcher_places(block({"opt_out": "third_party_ui", "note": "自带界面"}), [page]), []
        )
        two_services = [services, {**services, "id": "demo-jobs"}]
        for entries in ([], [{**page, "url": None}], [page, hidden], two_services):
            with self.assertRaisesRegex(
                catalog.CatalogError, "^Invalid service catalog field: private switcher entry$"
            ):
                catalog.private_switcher_places(place, entries)

    def test_private_capability_reports_read_the_app_s_own_ops_status(self):
        block = catalog.platform_block(
            {
                "target": "cloudflare",
                "platform": {
                    "profile": "owner-app",
                    "state": "stateful",
                    "backup": {"job": "demo-snapshot", "every_hours": 24},
                    "second_copy": {"namespace": "private-backup-copies"},
                    "restore_drill": {"by": "self", "job": "demo-drill"},
                },
            },
            "demo",
        )
        probe = {"type": "public_http", "enabled": True, "url": "https://demo.example/healthz", "expect": [200]}
        tile = {"id": "demo", "status": {"type": "link_only"}}
        ops = {"id": "demo-ops", "status": {**probe, "body": "ops_v1"}}
        self.assertEqual(
            catalog.private_capability_reports(block, [tile, ops]),
            [
                {"source": "demo-ops", "capability": "backup", "from": "demo-ops", "counter": None},
                {"source": "demo-ops", "capability": "second_copy", "from": "demo-ops", "counter": "second_copy_at_ms"},
                {
                    "source": "demo-ops",
                    "capability": "restore_drill",
                    "from": "demo-ops",
                    "counter": "restore_drill_age_hours",
                },
            ],
        )
        # No entry Home reads as a status, or no declaration: nothing Home can watch.
        self.assertEqual(catalog.private_capability_reports(block, [tile, {"id": "demo-ops", "status": probe}]), [])
        self.assertEqual(catalog.private_capability_reports(None, [tile, ops]), [])
        # An opt-out reports nothing; two status entries are refused.
        single = catalog.platform_block(
            {
                "target": "cloudflare",
                "platform": {
                    "profile": "owner-app",
                    "state": "stateful",
                    "backup": {"process": "demo-checkpoint"},
                    "second_copy": {"opt_out": "single_copy_by_design", "note": "检查点本身就写在账号外"},
                },
            },
            "demo",
        )
        self.assertEqual([row["capability"] for row in catalog.private_capability_reports(single, [ops])], ["backup"])
        with self.assertRaisesRegex(catalog.CatalogError, "private platform status entry"):
            catalog.private_capability_reports(block, [ops, {**ops, "id": "demo-two"}])

    def test_generated_regions_are_fresh_and_deterministic(self):
        loaded = catalog.load_catalog()
        self.assertEqual(catalog.check_generated(loaded), [])
        self.assertEqual(catalog.generated_files(loaded), catalog.generated_files(catalog.load_catalog()))

    def test_private_mcp_is_monitored_without_a_launcher_url(self):
        entry = next(entry for entry in catalog.load_catalog().entries if entry["id"] == "personal-mcp")
        self.assertEqual(entry["group"], "services")
        self.assertIsNone(entry["url"])
        self.assertEqual(entry["status"], {"type": "ops_v1", "binding": "PERSONAL_MCP", "guard": True})
        self.assertEqual(entry["tile_metric"], {"kind": "counter", "name": "active_subscriptions"})

    def test_newsletter_engine_row_and_console_tile_are_named_apart(self):
        """The engine keeps its Fleet-backed services row; the console is the app tile its pages are read from. Notion
        is named as the engine's backup, never its destination."""
        entries = {entry["id"]: entry for entry in catalog.load_catalog().entries}
        engine, console = entries["newsletter"], entries["newsletter-console"]
        self.assertEqual(
            (engine["name"], engine["group"], engine["url"], engine["access"]),
            ("Newsletter 引擎", "services", None, False),
        )
        self.assertEqual(
            engine["status"], {"type": "ops_v1", "provider": "fleet", "binding": "NEWSLETTER", "guard": False}
        )
        self.assertIn("Notion 为异步备份", engine["description"])
        self.assertEqual(
            (console["name"], console["group"], console["url"], console["access"]),
            ("每日简报", "apps", "https://news.ziyixi.science/", True),
        )
        # Home reads the console's own availability through its Ops entrypoint; the engine's status is Fleet's.
        self.assertEqual(console["status"], {"type": "ops_v1", "binding": "NEWSLETTER_CONSOLE", "guard": False})
        self.assertEqual(
            console["app_only_signals"], ["access_not_configured", "ui_unavailable", "upstream_not_configured"]
        )

    def test_public_production_scan_is_independent_of_private_submodule_initialization(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for relative in ("demo/wrangler.toml", "private/demo/wrangler.toml", "private/nested/app/wrangler.toml"):
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('name = "synthetic"\n')
            self.assertEqual(catalog.production_configs(root), {"demo/wrangler.toml"})

    def test_all_production_configs_and_consumer_maps_are_covered(self):
        loaded = catalog.load_catalog()
        self.assertEqual(set(loaded.worker_configs().values()), catalog.production_configs(catalog.REPO))
        self.assertGreaterEqual(len(loaded.workers), 10)
        # Every app this catalog started with is still a Cloudflare app; a new one (tools/new_app.py) may join them.
        self.assertLessEqual(
            {
                "todofy",
                "mail-hero",
                "dashboard",
                "website",
                "links",
                "watch",
                "mailsort",
                "recall",
                "storage",
                "tasks",
                "personal-mcp",
                "model-router",
                "newsletter-console",
                "fleet",
            },
            {app for app, data in loaded.apps.items() if data["target"] == "cloudflare"},
        )
        self.assertEqual(loaded.apps["newsletter"]["image"], "ghcr.io/ziyixi/todofy-newsletter")
        self.assertEqual(loaded.apps["newsletter"]["target"], "vps")
        self.assertNotIn("newsletter", loaded.worker_configs())

    def test_access_values_are_unchanged_and_paths_are_derived(self):
        rules = {r["key"]: r for r in catalog.load_catalog().access}
        self.assertEqual(rules["links"]["destinations"], ["s.ziyixi.science/_/*", "s.ziyixi.science/_"])
        self.assertEqual(rules["mail-hero"]["name"], "Mail Hero")
        # The console's one application also gates Newsletter's read path on the data-plane tunnel host.
        self.assertEqual(
            rules["newsletter-console"]["destinations"],
            [
                "news.ziyixi.science",
                "platform-services.ziyixi.science/api/newsletter/v1/*",
            ],
        )

    def test_runtime_paths_are_exact_api_paths_on_the_profile_runtime_host(self):
        access = (
            '\n[[access]]\nkey = "demo"\nkind = "owner"\nworker = "demo"\nname = "Demo"\npaths = [""]\n'
            'runtime_paths = ["/api/demo/v1/*"]\nsession = "24h"\n'
        )
        loaded = catalog.load_catalog(self.fixture(DEMO + access))
        self.assertEqual(
            loaded.access[0]["destinations"], ["demo.ziyixi.science", "platform-runtime.ziyixi.science/api/demo/v1/*"]
        )
        self.assertNotIn("runtime_paths", loaded.access[0])
        # Never the whole runtime host (the platform's machine application), a path outside /api/, a duplicate, or a
        # host smuggled into the path.
        for paths in (
            '[""]',
            '["/"]',
            '["/*"]',
            '["/admin/*"]',
            '["/api/demo/v1/*", "/api/demo/v1/*"]',
            '["//evil.example/api/*"]',
            '["/api/../*"]',
            '"/api/demo/v1/*"',
            "[1]",
        ):
            with self.subTest(paths=paths), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO + access.replace('["/api/demo/v1/*"]', paths)))

    def test_unknown_fields_fail_at_every_level(self):
        mutations = [
            DEMO.replace("version = 1", 'version = 1\nsecret = "synthetic"'),
            DEMO.replace('role = "Synthetic Worker"', 'role = "Synthetic Worker"\nextra = 1'),
            DEMO.replace('name = "Demo"', 'name = "Demo"\nextra = 1'),
            DEMO.replace(NONE, NONE + "\nextra = 1"),
            DEMO + '\n[entries.tile_metric]\nkind = "latency"\nextra = 1\n',
            DEMO + '\n[[access]]\nkey = "demo"\nkind = "owner"\nworker = "demo"\nname = "Demo"\n'
            'paths = [""]\nsession = "24h"\nextra = 1\n',
        ]
        for manifest in mutations:
            with self.subTest(level=mutations.index(manifest)), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(manifest))

    def test_identity_and_scalar_types_fail_closed(self):
        for old, new in [
            ("version = 1", "version = true"),
            ('id = "demo"', 'id = "other"'),
            ('domain = "work"\n', ""),
            ('domain = "work"', 'domain = "tools"'),
            ('domain = "work"', 'domain = ["work"]'),
            ('target = "cloudflare"', 'target = ["cloudflare"]'),
            ("position = 1", "position = true"),
            ("access = false", "access = 1"),
            ("order = 1", "order = 0"),
            ('group = "apps"', "group = []"),
            ('type = "none"', "type = []"),
            ('worker = "demo"', "worker = []"),
        ]:
            with self.subTest(field=old), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace(old, new)))

    def test_release_written_secrets_must_be_manual_ones(self):
        worker = 'role = "Synthetic Worker"\n'
        catalog.load_catalog(
            self.fixture(DEMO.replace(worker, worker + 'manual_secrets = ["PART"]\nrelease_secrets = ["PART"]\n'))
        )
        for extra in [
            'release_secrets = ["PART"]\n',
            'manual_secrets = ["PART"]\nrelease_secrets = ["PART", "PART"]\n',
            'manual_secrets = ["PART"]\nrelease_secrets = "PART"\n',
        ]:
            with self.subTest(extra=extra), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace(worker, worker + extra)))

    def test_derived_secrets_must_be_owner_machine_ones(self):
        worker = 'role = "Synthetic Worker"\n'
        catalog.load_catalog(
            self.fixture(
                DEMO.replace(worker, worker + 'owner_machine_secrets = ["COPY"]\nderived_secrets = ["COPY"]\n')
            )
        )
        for extra in [
            'derived_secrets = ["COPY"]\n',
            'manual_secrets = ["COPY"]\nderived_secrets = ["COPY"]\n',
            'owner_machine_secrets = ["COPY"]\nderived_secrets = ["COPY", "COPY"]\n',
        ]:
            with self.subTest(extra=extra), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace(worker, worker + extra)))

    def test_private_values_are_rejected_without_echoing_them(self):
        for value in ["owner@example.test", "192.168.1.20", "a" * 32, "${var.owner}", "%{ if true }"]:
            root = self.fixture(DEMO.replace('name = "Demo"', "name = " + json.dumps(value)))
            with self.assertRaises(catalog.CatalogError) as caught:
                catalog.load_catalog(root)
            self.assertNotIn(value, str(caught.exception))

    def test_path_escape_absolute_cross_app_and_symlink_are_refused(self):
        for path in [
            "../demo/wrangler.toml",
            "/demo/wrangler.toml",
            "other/wrangler.toml",
            "demo/../demo/wrangler.toml",
            "demo//wrangler.toml",
            "demo/.private/wrangler.toml",
            "demo/node_modules/wrangler.toml",
        ]:
            with self.subTest(path=path), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace("demo/wrangler.toml", path)))
        root = self.fixture()
        config = root / "demo/wrangler.toml"
        external = root / "outside.toml"
        config.rename(external)
        config.symlink_to(external)
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)

    def test_missing_manifest_and_unregistered_production_config_fail(self):
        root = self.fixture()
        (root / "demo/app.toml").unlink()
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)
        root = self.fixture()
        (root / "forgotten").mkdir()
        (root / "forgotten/wrangler.toml").write_text('name = "forgotten"')
        with self.assertRaisesRegex(catalog.CatalogError, "coverage"):
            catalog.load_catalog(root)

    def test_unregistered_config_in_build_or_dependencies_is_ignored(self):
        root = self.fixture()
        for directory in ["node_modules", ".wrangler", ".git", "uiassets"]:
            (root / directory).mkdir()
            (root / directory / "wrangler.toml").write_text('name = "not-production"')
        self.assertEqual(catalog.load_catalog(root).worker_configs(), {"demo": "demo/wrangler.toml"})

    def test_a_worker_releases_with_its_app_unless_it_names_its_own_unit(self):
        self.assertEqual([worker["release"] for worker in catalog.load_catalog(self.fixture()).workers], ["demo"])
        own = DEMO.replace("position = 1\n[[entries]]", 'position = 1\nrelease = "demo-relay"\n[[entries]]', 1)
        self.assertEqual(
            [worker["release"] for worker in catalog.load_catalog(self.fixture(own)).workers], ["demo-relay"]
        )
        root = self.fixture(
            DEMO.replace("position = 1\n[[entries]]", 'position = 1\nrelease = "other"\n[[entries]]', 1)
        )
        (root / "other").mkdir()
        (root / "other/app.toml").write_text("")
        for invalid in (
            root,
            self.fixture(DEMO.replace("position = 1\n[[entries]]", 'position = 1\nrelease = "Demo"\n[[entries]]', 1)),
        ):
            with self.subTest(root=invalid), self.assertRaisesRegex(catalog.CatalogError, "demo.worker release"):
                catalog.load_catalog(invalid)

    def test_a_release_unit_belongs_to_one_app(self):
        root = self.fixture()
        second = (
            DEMO.replace("demo", "second").replace("position = 1", "position = 2").replace("order = 1", "order = 2")
        )
        (root / "second").mkdir()
        (root / "second/app.toml").write_text(second)
        (root / "second/wrangler.toml").write_text(CONFIG.replace("demo", "second"))
        self.assertEqual([worker["release"] for worker in catalog.load_catalog(root).workers], ["demo", "second"])
        (root / "demo/app.toml").write_text(
            DEMO.replace("position = 1\n[[entries]]", 'position = 1\nrelease = "shared"\n[[entries]]', 1)
        )
        (root / "second/app.toml").write_text(
            second.replace("position = 2\n[[entries]]", 'position = 2\nrelease = "shared"\n[[entries]]', 1)
        )
        with self.assertRaisesRegex(catalog.CatalogError, "release unit ownership"):
            catalog.load_catalog(root)

    def test_manifest_symlink_is_refused(self):
        root = self.fixture()
        manifest = root / "demo/app.toml"
        manifest.rename(root / "outside.toml")
        manifest.symlink_to(root / "outside.toml")
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)

    def test_host_and_link_source_cannot_be_overridden(self):
        for manifest, config in [
            (DEMO + '\nurl = "https://elsewhere.test"\n', CONFIG),
            (DEMO, CONFIG.replace('PUBLIC_HOST = "demo.ziyixi.science"', 'PUBLIC_HOST = "other.ziyixi.science"')),
            (DEMO, CONFIG.replace("demo.ziyixi.science", "127.0.0.1")),
        ]:
            with self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(manifest, config))
        root = self.fixture(
            manifest=DEMO.replace('hosts = ["demo"]', 'hosts = ["new-demo"]'),
            config=CONFIG.replace("demo.ziyixi.science", "new-demo.ziyixi.science"),
        )
        self.assertEqual(catalog.load_catalog(root).entries[0]["url"], "https://new-demo.ziyixi.science/")

    def test_query_traversal_and_network_path_probes_are_refused(self):
        for path in [
            "//elsewhere.test",
            "/a/../b",
            "/x?q=private",
            "/x#private",
            "/%2e%2e/secret",
            "/x\\y",
            "/x${var.owner}",
            "/space here",
            "/tab\there",
            "/control\x00",
        ]:
            with self.subTest(path=path), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace('url_path = "/"', "url_path = " + json.dumps(path))))

    def test_probe_fields_are_typed_and_same_origin(self):
        manifest = DEMO.replace(NONE, 'type = "public_http"\npath = "/health"\nexpect = [200]\nenabled = true')
        root = self.fixture(manifest)
        self.assertEqual(catalog.load_catalog(root).entries[0]["status"]["url"], "https://demo.ziyixi.science/health")
        for mutation in [
            manifest.replace("expect = [200]", "expect = [302]"),
            manifest.replace("enabled = true", 'enabled = "true"'),
            manifest.replace('path = "/health"', 'path = "https://elsewhere.test/health"'),
        ]:
            with self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(mutation))

    def test_a_probe_beside_ops_is_typed_and_same_origin(self):
        manifest = DEMO.replace(
            NONE,
            'type = "ops_v1"\nbinding = "DEMO"\nguard = false\n'
            '[entries.status.probe]\npath = "/robots.txt"\nexpect = [200]\ncontent_type = "text/plain"',
        )
        bindings = '[[services]]\nbinding = "DEMO"\nservice = "demo"\nentrypoint = "Ops"\n'
        original = catalog.read_toml

        def load(text):
            root = self.fixture(text)
            # Home's binding of the Ops entrypoint, outside the configs the catalog discovers (as for the VPS monitor).
            (root / "bindings.toml").write_text(bindings)

            def read(path):
                return original(root / "bindings.toml" if path == root / "dashboard/wrangler.toml" else path)

            with mock.patch.object(catalog, "read_toml", read):
                return catalog.load_catalog(root)

        self.assertEqual(
            load(manifest).entries[0]["status"]["probe"],
            {"url": "https://demo.ziyixi.science/robots.txt", "expect": [200], "content_type": "text/plain"},
        )
        for mutation in [
            manifest.replace("expect = [200]", "expect = [302]"),
            manifest + "enabled = true\n",
            manifest.replace('path = "/robots.txt"', 'path = "https://elsewhere.test/robots.txt"'),
        ]:
            with self.subTest(mutation=mutation), self.assertRaises(catalog.CatalogError):
                load(mutation)

    def test_personal_mcp_has_its_own_application_and_its_two_operations_connections(self):
        """One owner application on its first host, and two connections on its other hosts (infra/access.tf renders them
        into Personal MCP's operations applications), each with an audience of its own."""
        rules = [rule for rule in catalog.load_catalog().access if rule["worker"] == "personal-mcp"]
        self.assertEqual(
            [(rule["key"], rule["kind"], rule["destinations"], rule["session"]) for rule in rules],
            [
                ("personal-mcp", "owner", ["mcp.ziyixi.science"], "24h"),
                ("personal-mcp-ops", "connection", ["mcp-ops.ziyixi.science"], "24h"),
                ("personal-mcp-ops-owner", "connection", ["mcp-owner.ziyixi.science"], "24h"),
            ],
        )
        region = catalog.connections_region(catalog.load_catalog())
        self.assertEqual(
            region.splitlines(),
            [
                (
                    '    "personal-mcp-ops"       = { name = "Personal MCP operations", '
                    'domain = "mcp-ops.ziyixi.science", session = "24h" }'
                ),
                (
                    '    "personal-mcp-ops-owner" = { name = "Personal MCP owner operations", '
                    'domain = "mcp-owner.ziyixi.science", session = "24h" }'
                ),
            ],
        )
        self.assertNotIn("personal-mcp-ops", catalog.owner_region(catalog.load_catalog()))

    # A Worker with a further Access connection on its second host (CONNECTION_WORKERS names it in the tests below).
    OWNER_RULE = (
        '\n[[access]]\nkey = "demo"\nkind = "owner"\nworker = "demo"\nname = "Demo"\npaths = [""]\nsession = "24h"\n'
    )
    CONNECTION_RULE = (
        '\n[[access]]\nkey = "demo-ops"\nkind = "connection"\nworker = "demo"\nname = "Demo operations"\n'
        'host = "demo-ops"\nsession = "24h"\n'
    )
    CONNECTION = OWNER_RULE + CONNECTION_RULE
    CONNECTION_CONFIG = CONFIG.replace(
        '[[routes]]\npattern = "demo.ziyixi.science"\ncustom_domain = true\n',
        '[[routes]]\npattern = "demo.ziyixi.science"\ncustom_domain = true\n'
        '[[routes]]\npattern = "demo-ops.ziyixi.science"\ncustom_domain = true\n',
    ) + ('ACCESS_AUDIENCE = "synthetic-audience"\nOPS_HOST = "demo-ops.ziyixi.science"\nOPS_ACCESS_AUDIENCE = ""\n')

    def connection_catalog(self, manifest=None, config=None):
        manifest = (
            DEMO.replace('hosts = ["demo"]', 'hosts = ["demo", "demo-ops"]') + self.CONNECTION
            if manifest is None
            else manifest
        )
        with mock.patch.object(catalog, "CONNECTION_WORKERS", frozenset({"demo"})):
            return catalog.load_catalog(self.fixture(manifest, self.CONNECTION_CONFIG if config is None else config))

    def test_a_connection_gates_another_host_of_its_worker_with_its_own_vars(self):
        loaded = self.connection_catalog()
        connection = next(rule for rule in loaded.access if rule["kind"] == "connection")
        self.assertEqual((connection["key"], connection["destinations"]), ("demo-ops", ["demo-ops.ziyixi.science"]))
        self.assertNotIn("host", connection)
        manifest = DEMO.replace('hosts = ["demo"]', 'hosts = ["demo", "demo-ops"]') + self.CONNECTION
        refused = {
            "a Worker outside CONNECTION_WORKERS": (None, None, False),
            "paths": (manifest.replace('host = "demo-ops"\n', 'host = "demo-ops"\npaths = [""]\n'), None, True),
            "runtime paths": (
                manifest.replace('host = "demo-ops"\n', 'host = "demo-ops"\nruntime_paths = ["/api/x/*"]\n'),
                None,
                True,
            ),
            "no host": (manifest.replace('host = "demo-ops"\n', ""), None, True),
            "the primary host": (manifest.replace('host = "demo-ops"', 'host = "demo"'), None, True),
            "a host the Worker lacks": (manifest.replace('host = "demo-ops"', 'host = "other"'), None, True),
            "another key shape": (manifest.replace('key = "demo-ops"', 'key = "ops-demo"'), None, True),
            "no owner application": (
                manifest.replace(self.OWNER_RULE, ""),
                self.CONNECTION_CONFIG.replace('ACCESS_AUDIENCE = "synthetic-audience"\n', ""),
                True,
            ),
            "a host on an owner rule": (
                manifest.replace('paths = [""]\nsession', 'paths = [""]\nhost = "demo"\nsession'),
                None,
                True,
            ),
            "no audience var": (None, self.CONNECTION_CONFIG.replace('OPS_ACCESS_AUDIENCE = ""\n', ""), True),
            "no host var": (None, self.CONNECTION_CONFIG.replace('OPS_HOST = "demo-ops.ziyixi.science"\n', ""), True),
            "another host in the var": (
                None,
                self.CONNECTION_CONFIG.replace('OPS_HOST = "demo-ops.', 'OPS_HOST = "demo.'),
                True,
            ),
            "an audience var with no connection": (None, self.CONNECTION_CONFIG + 'OTHER_ACCESS_AUDIENCE = ""\n', True),
        }
        for label, (changed, config, listed) in refused.items():
            with self.subTest(mutation=label), self.assertRaises(catalog.CatalogError):
                if listed:
                    self.connection_catalog(changed, config)
                else:
                    catalog.load_catalog(self.fixture(manifest, self.CONNECTION_CONFIG))
        twice = manifest + self.CONNECTION_RULE.replace('key = "demo-ops"', 'key = "demo-ops-two"')
        with self.assertRaises(catalog.CatalogError):
            self.connection_catalog(
                twice,
                self.CONNECTION_CONFIG + 'OPS_TWO_HOST = "demo-ops.ziyixi.science"\nOPS_TWO_ACCESS_AUDIENCE = ""\n',
            )

    def test_an_audience_requires_catalog_access_application(self):
        root = self.fixture(config=CONFIG + 'ACCESS_AUDIENCE = "synthetic-audience"\n')
        with self.assertRaisesRegex(catalog.CatalogError, "Access application coverage"):
            catalog.load_catalog(root)

    def test_no_env_or_credential_file_is_read(self):
        root = self.fixture()
        (root / "demo/.env").write_text("not-a-catalog-value")
        original = Path.read_text
        reads = []

        def read(path, *args, **kwargs):
            reads.append(path.name)
            return original(path, *args, **kwargs)

        with mock.patch.object(Path, "read_text", read):
            catalog.load_catalog(root)
        self.assertEqual(set(reads), {"cloud.toml", "app.toml", "wrangler.toml"})

    def test_domain_allowlist_comes_from_exact_public_profile(self):
        root = self.fixture(config=CONFIG.replace("ziyixi.science", "example.test"))
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)
        profile = PROFILE.replace("ziyixi.science", "example.test")
        (root / "config/cloud.toml").write_text(profile)
        self.assertEqual(catalog.load_catalog(root).entries[0]["url"], "https://demo.example.test/")
        (root / "demo/wrangler.toml").write_text(CONFIG.replace("ziyixi.science", "outside.example.test.invalid"))
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)

    def test_vps_monitor_requires_exact_provider_entrypoint_and_no_guard(self):
        root = self.fixture()
        (root / "dashboard").mkdir()
        (root / "dashboard/wrangler.toml").write_text(
            '[[services]]\nbinding = "NEWSLETTER"\nservice = "fleet"\nentrypoint = "VpsOps"\n'
            'props = { app = "newsletter" }\n'
        )
        # This synthetic binding fixture is not a production config discovered by the catalog.
        (root / "dashboard/wrangler.toml").rename(root / "dashboard/bindings.toml")
        original = catalog.read_toml

        def read(path):
            return original(path.parent / "bindings.toml" if path == root / "dashboard/wrangler.toml" else path)

        (root / "newsletter").mkdir()
        manifest = """version = 1
id = "newsletter"
domain = "info"
target = "vps"
image = "ghcr.io/ziyixi/todofy-newsletter"
[[entries]]
id = "newsletter"
name = "Newsletter"
description = "Synthetic VPS receipt"
group = "services"
icon = "newspaper"
accent = "amber"
access = false
app_only_signals = []
order = 2
position = 2
[entries.status]
type = "ops_v1"
provider = "fleet"
binding = "NEWSLETTER"
guard = false
"""
        path = root / "newsletter/app.toml"
        path.write_text(manifest)
        with mock.patch.object(catalog, "read_toml", read):
            loaded = catalog.load_catalog(root)
            self.assertEqual(loaded.entries[-1]["status"]["provider"], "fleet")
            # The entry is the app's own (its workloads' part-of label names the same id).
            for old, new in [
                ('provider = "fleet"', 'provider = "other"'),
                ("guard = false", "guard = true"),
                ('id = "newsletter"\nname', 'id = "newsletter-engine"\nname'),
                ("ghcr.io/ziyixi/", "ghcr.io/other/"),
            ]:
                path.write_text(manifest.replace(old, new))
                with self.assertRaises(catalog.CatalogError):
                    catalog.load_catalog(root)
            path.write_text(manifest)
            # Home's binding is generated from the status: Fleet's one VpsOps, told the app by its props; never an Ops.
            loaded = catalog.load_catalog(root)
            self.assertEqual(
                loaded.ops_bindings,
                {
                    "newsletter": {
                        "binding": "NEWSLETTER",
                        "service": "fleet",
                        "entrypoint": "VpsOps",
                        "props": {"app": "newsletter"},
                    }
                },
            )
            self.assertEqual(
                catalog.ops_bindings_region(loaded),
                '[[services]]\nbinding = "NEWSLETTER"\nservice = "fleet"\nentrypoint = "VpsOps"\n'
                'props = { app = "newsletter" }',
            )
            self.assertEqual(catalog.fleet_status_apps_region(loaded), "  'newsletter',")

    def test_the_assistants_bindings_come_from_the_apps_that_declare_tools(self):
        def region(plugin):
            return catalog.assistant_bindings_region(catalog.load_catalog(self.fixture(DEMO + plugin)))

        plugin = '[plugins.assistant]\nentrypoint = "DemoApi"\naccess = "read"\n'
        self.assertEqual(region(""), "")
        self.assertEqual(
            region(plugin),
            '[[services]]\nbinding = "ASSISTANT_DEMO"\nservice = "demo"\nentrypoint = "DemoApi"\n'
            'props = { access = "read" }',
        )
        for old, new in [('"read"', '"write"'), ("DemoApi", "demo api"), ('access = "read"', ""), ("access", "role")]:
            with self.assertRaises(catalog.CatalogError):
                region(plugin.replace(old, new))

    def test_a_status_none_declares_why_it_is_not_monitored(self):
        """Not monitored is declared, never a silent default: a reason Home knows and a short Chinese note."""
        self.assertEqual(
            catalog.load_catalog(self.fixture()).entries[0]["status"],
            {"type": "none", "reason": "binding_pending", "note": "合成的入口，Home 绑定后接入"},
        )
        for status in [
            'type = "none"',
            'type = "none"\nreason = "binding_pending"',
            'type = "none"\nnote = "合成的说明"',
            'type = "none"\nreason = "later"\nnote = "合成的说明"',
            # Home's hand-kept entry that only names a resource; no application declares it.
            'type = "none"\nreason = "resource_only"\nnote = "合成的说明"',
            # Fleet's view is a VPS application's.
            'type = "none"\nreason = "via_fleet"\nnote = "合成的说明"',
            'type = "none"\nreason = "binding_pending"\nnote = "pending"',
            'type = "none"\nreason = "binding_pending"\nnote = "' + "长" * 41 + '"',
            # Home's registry check counts UTF-16 units and refuses control and format characters.
            'type = "none"\nreason = "binding_pending"\nnote = "合' + "\U00020000" * 20 + '"',
            'type = "none"\nreason = "binding_pending"\nnote = "合成\\u200b说明"',
            'type = "none"\nreason = "binding_pending"\nnote = "合成\\u0085说明"',
            'type = "none"\nreason = "binding_pending"\nnote = 1',
            'type = "none"\nreason = 1\nnote = "合成的说明"',
        ]:
            with self.subTest(status=status), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO.replace(NONE, status)))

    def test_a_vps_app_shown_by_fleet_offers_no_operation(self):
        """Only an entry whose own Ops entrypoint Home will bind carries operation runs; Fleet's view of one does
        not."""
        root = self.fixture()
        (root / "platform").mkdir()
        manifest = """version = 1
id = "platform"
domain = "platform"
target = "vps"
image = "ghcr.io/ziyixi/todofy-platform"
[[entries]]
id = "platform-runtime"
name = "Platform"
description = "Synthetic VPS runtime"
group = "hidden"
icon = "server"
accent = "slate"
access = false
app_only_signals = []
order = 2
position = 2
[entries.status]
type = "none"
reason = "via_fleet"
note = "合成：由服务器监控上报"
"""
        (root / "platform/app.toml").write_text(manifest)
        self.assertEqual(catalog.load_catalog(root).entries[-1]["status"]["reason"], "via_fleet")
        (root / "platform/app.toml").write_text(manifest + self.OPERATION)
        # The entry rule itself, not the missing operations_test checked after it.
        with self.assertRaisesRegex(catalog.CatalogError, "Ops entry"):
            catalog.load_catalog(root)

    NEWSLETTER = """version = 1
id = "newsletter"
domain = "info"
target = "vps"
image = "ghcr.io/ziyixi/todofy-newsletter"
{test}[[entries]]
id = "newsletter"
name = "Newsletter"
description = "Synthetic VPS engine"
group = "services"
icon = "newspaper"
accent = "amber"
access = false
app_only_signals = []
order = 2
position = 2
[entries.status]
type = "ops_v1"
provider = "fleet"
binding = "NEWSLETTER"
guard = false
"""

    def vps(self, operations, test='operations_test = "newsletter/tests/test_op_catalog_declared.py"\n'):
        """The fixture with a VPS app whose status Fleet provides (Home's binding of Fleet's VpsOps)."""
        root = self.fixture()
        (root / "newsletter").mkdir()
        (root / "newsletter/app.toml").write_text(self.NEWSLETTER.format(test=test) + operations)
        (root / "bindings.toml").write_text(
            '[[services]]\nbinding = "NEWSLETTER"\nservice = "fleet"\nentrypoint = "VpsOps"\n'
            'props = { app = "newsletter" }\n'
        )
        original = catalog.read_toml

        def read(path):
            return original(root / "bindings.toml" if path == root / "dashboard/wrangler.toml" else path)

        with mock.patch.object(catalog, "read_toml", read):
            return catalog.load_catalog(root)

    def test_a_vps_apps_operations_go_through_the_deployment_daemon(self):
        """A VPS app whose status Fleet provides declares the daemon's operations (`platform_op`), with nothing the
        daemon takes no part in, and names its own test as an operation run does; any other entry never declares one."""
        daemon = self.OPERATION.replace('method = "run_op"', 'method = "platform_op"')
        loaded = self.vps(daemon)
        self.assertEqual(
            [(op["entry"], op["id"], op["method"]) for op in loaded.operations],
            [("newsletter", "sync_now", "platform_op")],
        )
        self.assertEqual(
            self.vps(daemon.replace('tier = "T1"', 'tier = "T2"').replace('"idempotent"', '"manual"')).operations[0][
                "tier"
            ],
            "T2",
        )
        with self.assertRaisesRegex(catalog.CatalogError, "operations_test"):
            self.vps(daemon, test="")
        for change in ('target = "folder"\n', "per_utc_day = 1\n", 'via = ["agent", "owner_home"]\n'):
            with self.subTest(change=change), self.assertRaisesRegex(catalog.CatalogError, "daemon parameters"):
                self.vps(daemon + change)
        with self.assertRaisesRegex(catalog.CatalogError, "daemon parameters"):
            self.vps(daemon.replace('undo = "idempotent"', 'undo = "expires"\nuntil_max_hours = 4'))
        # An entry without Fleet's status: one Home will bind, or Home's own.
        for status in (NONE, 'type = "self"'):
            with self.subTest(status=status), self.assertRaisesRegex(catalog.CatalogError, "VPS entry"):
                catalog.load_catalog(self.operations_fixture(daemon, status=status))
        # And a run over an Ops binding never on Fleet's view of a VPS app.
        with self.assertRaisesRegex(catalog.CatalogError, "Ops entry"):
            self.vps(self.OPERATION)

    def test_duplicate_configs_entry_positions_and_names_are_refused(self):
        root = self.fixture()
        content = (root / "demo/app.toml").read_text()
        # Add a second Worker with the same path using valid TOML.
        duplicate_worker = (
            '\n[[workers]]\nconfig = "demo/wrangler.toml"\nentry = "demo"\nrole = "Duplicate"\nposition = 2\n'
        )
        (root / "demo/app.toml").write_text(content + duplicate_worker)
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)
        entry = "\n[[entries]]" + DEMO.split("[[entries]]", 1)[1]
        for changed in [entry.replace("position = 1", "position = 2"), entry.replace('id = "demo"', 'id = "second"')]:
            with self.subTest(kind="entry id or position"), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.fixture(DEMO + changed))
        for name, position in [("demo", 2), ("second", 1)]:
            root = self.fixture()
            (root / "demo/core").mkdir()
            (root / "demo/core/wrangler.toml").write_text(CONFIG.replace('name = "demo"', "name = " + json.dumps(name)))
            second = (
                '\n[[workers]]\nconfig = "demo/core/wrangler.toml"\nentry = "demo"\nrole = "Duplicate"\nposition = '
                + str(position)
                + "\n"
            )
            (root / "demo/app.toml").write_text(DEMO + second)
            with self.subTest(kind="worker name or position"), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(root)

    OPERATION = (
        '\n[[operations]]\nid = "sync_now"\ntitle = "立即同步"\ndescription = "合成的操作：立即同步一次。"\n'
        'method = "run_op"\ntier = "T1"\nundo = "idempotent"\ncost = { model_microusd = 0 }\n'
    )
    TEST = 'operations_test = "demo/test/ops-catalog-manifest.test.ts"\n'

    def operations_fixture(self, operations, test=TEST, status=NONE):
        """DEMO with these `[[operations]]` (and its pin test) after its tables, its status replaced."""
        head, tail = DEMO.split("[[workers]]", 1)
        return self.fixture(head + test + "[[workers]]" + tail.replace(NONE, status) + operations)

    def guarded(self, operations, guard="true", test=""):
        """The fixture with an ops_v1 status on Home's (synthetic) binding of the Ops entrypoint."""
        root = self.operations_fixture(operations, test, f'type = "ops_v1"\nbinding = "DEMO"\nguard = {guard}')
        (root / "bindings.toml").write_text('[[services]]\nbinding = "DEMO"\nservice = "demo"\nentrypoint = "Ops"\n')
        original = catalog.read_toml

        def read(path):
            return original(root / "bindings.toml" if path == root / "dashboard/wrangler.toml" else path)

        with mock.patch.object(catalog, "read_toml", read):
            return catalog.load_catalog(root)

    def test_operations_are_normalized_onto_the_entry_home_calls(self):
        loaded = catalog.load_catalog(self.operations_fixture(self.OPERATION))
        self.assertEqual(
            loaded.operations,
            [
                {
                    "entry": "demo",
                    "id": "sync_now",
                    "title": "立即同步",
                    "description": "合成的操作：立即同步一次。",
                    "method": "run_op",
                    "tier": "T1",
                    "undo": "idempotent",
                    "until_max_hours": None,
                    "target": None,
                    "per_utc_day": None,
                    "via": None,
                    "cost": {"source_requests": None, "storage_requests": None, "model_microusd": 0},
                    "expected_signals": [],
                }
            ],
        )
        # A T2 operation may leave every cap out (the app's own work limits bound it).
        t2 = self.OPERATION.replace('tier = "T1"', 'tier = "T2"').replace("cost = { model_microusd = 0 }\n", "")
        self.assertEqual(
            catalog.load_catalog(self.operations_fixture(t2)).operations[0]["cost"],
            {"source_requests": None, "storage_requests": None, "model_microusd": None},
        )
        full = t2.replace(
            'undo = "idempotent"',
            'undo = "expires"\nuntil_max_hours = 33\n'
            'target = "folder"\nper_utc_day = 2\nvia = ["owner_home", "agent"]\n'
            "cost = { storage_requests = 40, model_microusd = 0 }\n"
            'expected_signals = [{ source = "demo", code = "sync_active" }, '
            '{ source = "dashboard", code = "sync_late" }]',
        )
        row = catalog.load_catalog(self.operations_fixture(full)).operations[0]
        self.assertEqual(
            {key: row[key] for key in ("tier", "undo", "until_max_hours", "target", "per_utc_day", "via", "cost")},
            {
                "tier": "T2",
                "undo": "expires",
                "until_max_hours": 33,
                "target": "folder",
                "per_utc_day": 2,
                "via": ["agent", "owner_home"],
                "cost": {"source_requests": None, "storage_requests": 40, "model_microusd": 0},
            },
        )
        self.assertEqual(
            row["expected_signals"],
            [{"source": "demo", "code": "sync_active"}, {"source": "dashboard", "code": "sync_late"}],
        )

    def test_operations_refuse_unknown_fields_t3_bad_bounds_and_duplicates(self):
        op = self.OPERATION
        mutations = {
            "unknown field": op + "extra = 1\n",
            "missing field": op.replace('undo = "idempotent"\n', ""),
            "T3": op.replace('tier = "T1"', 'tier = "T3"'),
            "tier type": op.replace('tier = "T1"', "tier = 1"),
            "id": op.replace('"sync_now"', '"Sync-Now"'),
            "long id": op.replace('"sync_now"', '"' + "a" * 49 + '"'),
            "duplicate": op + op,
            "method": op.replace('"run_op"', '"rpc"'),
            "undo": op.replace('"idempotent"', '"never"'),
            "T1 manual undo": op.replace('"idempotent"', '"manual"'),
            "expires without until": op.replace('"idempotent"', '"expires"'),
            "until without expires": op + "until_max_hours = 4\n",
            "until zero": op.replace('"idempotent"', '"expires"') + "until_max_hours = 0\n",
            "until beyond a kept run": op.replace('"idempotent"', '"expires"') + "until_max_hours = 721\n",
            "until bool": op.replace('"idempotent"', '"expires"') + "until_max_hours = true\n",
            "target none": op + 'target = "none"\n',
            "target text": op + 'target = "a folder"\n',
            "per day zero": op + "per_utc_day = 0\n",
            "per day high": op + "per_utc_day = 101\n",
            "via unknown": op + 'via = ["someone"]\n',
            "via nested": op + 'via = [["agent"]]\n',
            "via empty": op + "via = []\n",
            "via twice": op + 'via = ["agent", "agent"]\n',
            "via everyone": op + 'via = ["home", "agent", "owner_mcp", "owner_home"]\n',
            "T1 without the agent": op + 'via = ["owner_home"]\n',
            "cost key": op.replace("cost = { model_microusd = 0 }", "cost = { requests = 1, model_microusd = 0 }"),
            "cost negative": op.replace(
                "cost = { model_microusd = 0 }", "cost = { source_requests = -1, model_microusd = 0 }"
            ),
            "cost high": op.replace("cost = { model_microusd = 0 }", "cost = { model_microusd = 100000001 }"),
            "cost bool": op.replace(
                "cost = { model_microusd = 0 }", "cost = { storage_requests = false, model_microusd = 0 }"
            ),
            "cost not a table": op.replace("cost = { model_microusd = 0 }", "cost = 0"),
            "T1 without a model cap": op.replace("cost = { model_microusd = 0 }\n", ""),
            "T1 cost without model": op.replace("cost = { model_microusd = 0 }", "cost = { source_requests = 0 }"),
            "signal source": op + 'expected_signals = [{ source = "other", code = "sync_active" }]\n',
            "signal source type": op + 'expected_signals = [{ source = ["demo"], code = "sync_active" }]\n',
            "signal code": op + 'expected_signals = [{ source = "demo", code = "Sync Active" }]\n',
            "signal field": op + 'expected_signals = [{ source = "demo", code = "a", severity = "info" }]\n',
            "signal twice": op
            + 'expected_signals = [{ source = "demo", code = "a" }, { source = "demo", code = "a" }]\n',
            "title not Chinese": op.replace('"立即同步"', '"Sync now"'),
            "title long": op.replace('"立即同步"', '"' + "同" * 17 + '"'),
            "description long": op.replace('"合成的操作：立即同步一次。"', '"' + "同" * 161 + '"'),
            "description private": op.replace("合成的操作", "合成的操作 owner@example.test"),
            "description line break": op.replace('"合成的操作：立即同步一次。"', '"""合成的\n操作"""'),
        }
        for name, operations in mutations.items():
            with self.subTest(name), self.assertRaises(catalog.CatalogError):
                catalog.load_catalog(self.operations_fixture(operations))

    def test_an_operation_run_names_the_apps_own_test(self):
        for test in (
            "",
            'operations_test = "other/test/a.test.ts"\n',
            'operations_test = "demo/test/a.ts"\n',
            'operations_test = "demo/../demo/a.test.ts"\n',
            'operations_test = "demo/.hidden/a.test.ts"\n',
            'operations_test = "demo/node_modules/a.test.mjs"\n',
            'operations_test = ["demo/a.test.ts"]\n',
            'operations_test = "demo/tests/ops_test.py"\n',
            'operations_test = "demo/tests/test_Ops.py"\n',
            'operations_test = "other/tests/test_ops.py"\n',
            'operations_test = "test_ops.py"\n',
        ):
            with self.subTest(test=test), self.assertRaisesRegex(catalog.CatalogError, "operations_test"):
                catalog.load_catalog(self.operations_fixture(self.OPERATION, test))
        # A Python service's pytest module is its own test too.
        python = 'operations_test = "demo/tests/test_ops_catalog.py"\n'
        self.assertEqual(
            [op["id"] for op in catalog.load_catalog(self.operations_fixture(self.OPERATION, python)).operations],
            ["sync_now"],
        )
        # Without an operation run, no test is named.
        with self.assertRaisesRegex(catalog.CatalogError, "operations_test"):
            catalog.load_catalog(self.operations_fixture(""))
        self.assertEqual(catalog.load_catalog(self.operations_fixture("", "")).operations, [])
        # A status Home reaches some other way (a probe, the analytics) has no Ops entrypoint to run it.
        status = 'type = "public_http"\npath = "/health"\nexpect = [200]\nenabled = true'
        with self.assertRaisesRegex(catalog.CatalogError, "operations entry"):
            catalog.load_catalog(self.operations_fixture(self.OPERATION, status=status))

    def test_homes_own_operations_are_its_own_entrys_only(self):
        home = self.OPERATION.replace('method = "run_op"', 'method = "home"')
        loaded = catalog.load_catalog(self.operations_fixture(home, status='type = "self"'))
        self.assertEqual(
            [(op["entry"], op["id"], op["method"]) for op in loaded.operations], [("demo", "sync_now", "home")]
        )
        # Home's own operations name the test that holds them equal to its code, as an operation run does.
        with self.assertRaisesRegex(catalog.CatalogError, "operations_test"):
            catalog.load_catalog(self.operations_fixture(home, "", status='type = "self"'))
        # Only on the entry whose status is Home's own; an app's run never on it.
        for operations, status in ((home, NONE), (self.OPERATION, 'type = "self"')):
            with self.subTest(status=status), self.assertRaisesRegex(catalog.CatalogError, "entry"):
                catalog.load_catalog(self.operations_fixture(operations, status=status))

    def test_the_guard_is_the_operation_shed_of_every_guarded_entry(self):
        shed = (
            '\n[[operations]]\nid = "shed"\ntitle = "延后后台任务"\ndescription = "合成的守护：到期前延后后台任务。"\n'
            'method = "set_guard"\ntier = "T1"\nundo = "expires"\nuntil_max_hours = 36\ncost = { model_microusd = 0 }\n'
            'expected_signals = [{ source = "demo", code = "guard_shed" }, '
            '{ source = "dashboard", code = "guard_shed" }]\n'
        )
        self.assertEqual(
            [(op["entry"], op["id"], op["method"]) for op in self.guarded(shed).operations],
            [("demo", "shed", "set_guard")],
        )
        self.assertEqual(self.guarded("", guard="false").operations, [])
        # Both directions: a guarded entry without shed, shed without the guard.
        for operations, guard in (("", "true"), (shed, "false")):
            with self.subTest(guard=guard), self.assertRaisesRegex(catalog.CatalogError, "guard"):
                self.guarded(operations, guard)
        for old, new in (
            ('id = "shed"', 'id = "defer"'),
            ('tier = "T1"', 'tier = "T2"'),
            ("until_max_hours = 36", "until_max_hours = 37"),
            ('undo = "expires"\nuntil_max_hours = 36', 'undo = "idempotent"'),
            ('method = "set_guard"', 'method = "set_guard"\ntarget = "watch"'),
            ('method = "set_guard"', 'method = "set_guard"\nper_utc_day = 1'),
            ('method = "set_guard"', 'method = "set_guard"\nvia = ["agent", "owner_mcp"]'),
        ):
            with self.subTest(change=new), self.assertRaises(catalog.CatalogError):
                self.guarded(shed.replace(old, new))
        # The guard is never on an entry Home does not bind.
        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(self.operations_fixture(shed, ""))

    def test_the_real_operations_are_declared_once_on_their_entries(self):
        loaded = catalog.load_catalog()
        self.assertEqual(
            [(op["entry"], op["id"]) for op in loaded.operations if op["method"] == "set_guard"],
            [("mail-hero", "shed"), ("todofy", "shed"), ("watch", "shed"), ("personal-mcp", "shed")],
        )
        for op in loaded.operations:
            with self.subTest(op=op["entry"] + ":" + op["id"]):
                if op["method"] == "set_guard":
                    self.assertEqual(
                        (op["until_max_hours"], op["expected_signals"]),
                        (
                            36,
                            [
                                {"source": op["entry"], "code": "guard_shed"},
                                {"source": "dashboard", "code": "guard_shed"},
                            ],
                        ),
                    )
                elif op["method"] == "home":
                    # Home's own: its test compares the manifest with the table its code runs.
                    self.assertEqual(op["entry"], "home")
                    source = (catalog.REPO / loaded.apps["dashboard"]["operations_test"]).read_text(encoding="utf-8")
                    self.assertIn("app.toml", source)
                    self.assertIn("HOME_OPERATIONS", source)
                elif op["method"] == "platform_op":
                    # The deployment daemon's: the engine's test compares the manifest with the routes the daemon calls.
                    self.assertEqual(op["entry"], "newsletter")
                    source = (catalog.REPO / loaded.apps["newsletter"]["operations_test"]).read_text(encoding="utf-8")
                    self.assertIn("app.toml", source)
                    self.assertIn("ops_api.OPERATIONS", source)
                else:
                    # An entry's id need not be its app's directory (website's notion-publish).
                    app = next(
                        data
                        for data in loaded.apps.values()
                        if any(entry["id"] == op["entry"] for entry in data["entries"])
                    )
                    test = app["operations_test"]
                    source = (catalog.REPO / test).read_text(encoding="utf-8")
                    self.assertIn("app.toml", source)
                    self.assertIn("op_catalog", source)

    def test_generated_region_diagnostics_do_not_rewrite_missing_boundaries(self):
        for original in ["unmarked", "// BEGIN service-catalog x\nmissing end"]:
            with self.assertRaises(catalog.CatalogError):
                catalog.replace_region(original, "x", "safe", "//")
        original = (
            "# BEGIN service-catalog a\na\n# END service-catalog a\n"
            "# BEGIN service-catalog a-b\nb\n# END service-catalog a-b\n"
        )
        result = catalog.replace_region(original, "a", "new", "#")
        self.assertIn("\nb\n# END service-catalog a-b", result)


def release_graph(**bindings: list[str]) -> SimpleNamespace:
    """A catalog-shaped stand-in: one Worker per release unit, each binding the units it names (service bindings)."""
    return SimpleNamespace(
        workers=[{"script": unit, "release": unit} for unit in bindings],
        configs={
            unit: {
                "services": [{"binding": callee.upper(), "service": callee, "entrypoint": "Api"} for callee in callees]
            }
            for unit, callees in bindings.items()
        },
    )


class CiJobsTests(unittest.TestCase):
    """The per-Worker release jobs (ci_jobs.py, written by catalog.py into .github/workflows/ci.yml for the units CI
    releases and into .github/workflows/deploy.yml for the controlled ones)."""

    def test_a_unit_waits_for_the_units_it_binds_but_not_for_home(self):
        graph = release_graph(dashboard=["storage", "tasks"], tasks=["storage", "dashboard"], storage=[])
        self.assertEqual(
            ci_jobs.predecessors(graph), {"dashboard": ["tasks", "storage"], "tasks": ["storage"], "storage": []}
        )

    def test_a_cycle_orders_through_the_member_that_is_not_a_placeholder(self):
        # rebuild_order stands in for `a` (the first of the pair by name): b's binding to it closes the cycle and does
        # not order, so b releases first and a after it.
        self.assertEqual(ci_jobs.predecessors(release_graph(a=["b"], b=["a"])), {"a": ["b"], "b": []})

    def test_a_binding_to_a_placeholder_outside_its_cycle_still_orders(self):
        graph = release_graph(a=["b"], b=["a"], c=["a"])
        self.assertEqual(ci_jobs.predecessors(graph)["c"], ["a"])

    def test_ui_is_the_vanguard_canary_predecessor_for_every_other_unit(self):
        graph = release_graph(dashboard=["storage", "tasks"], tasks=["storage"], storage=[], ui=[])
        self.assertEqual(
            ci_jobs.predecessors(graph),
            {"dashboard": ["tasks", "storage", "ui"], "tasks": ["storage", "ui"], "storage": ["ui"], "ui": []},
        )
        real = ci_jobs.predecessors(catalog.load_catalog())
        self.assertEqual(real["ui"], [])
        for unit, deps in real.items():
            if unit != "ui":
                self.assertIn("ui", deps, unit)

    def test_every_unit_has_a_job_and_the_hand_kept_ones_are_written_outside_the_region(self):
        """Deploy releases every unit: each has its generated job in deploy.yml (Home in its own region) or, hand-kept,
        a job outside the regions; CI (ci.yml) has a release job for none."""
        loaded = catalog.load_catalog()
        units = ci_jobs.units(loaded)
        self.assertLessEqual(set(ci_jobs.HAND_KEPT), set(units))
        self.assertEqual(ci_jobs.controlled_units(loaded), units)

        def split(path: str, name: str) -> tuple[str, str]:
            text = (catalog.REPO / path).read_text()
            region = (
                "\n"
                + text.split(f"# BEGIN service-catalog {name}\n", 1)[1].split(f"# END service-catalog {name}", 1)[0]
            )
            return region, text.replace(region[1:], "")

        ci = (catalog.REPO / ".github/workflows/ci.yml").read_text()
        deploy_region, deploy_outside = split(".github/workflows/deploy.yml", "controlled-deploys")
        home_region, _ = split(".github/workflows/deploy.yml", "home-deploy")
        for unit in units:
            with self.subTest(unit=unit):
                header = f"\n  {unit}-deploy:\n"
                self.assertNotIn(header, ci)
                self.assertEqual(header in deploy_region, unit not in ci_jobs.HAND_KEPT)
                self.assertEqual(header in home_region, unit == "dashboard")
                self.assertEqual(header in deploy_outside, unit in ci_jobs.HAND_KEPT)

    def test_the_reconcile_compares_every_unit_the_release_recipe_publishes(self):
        loaded = catalog.load_catalog()
        released = ci_jobs.released_units(loaded)
        self.assertEqual(set(released), set(ci_jobs.units(loaded)) - {"website"})
        self.assertEqual(ci_jobs.reconcile_region(loaded), "          [" + ", ".join(released) + "]")

    def test_a_generated_job_holds_for_a_failed_predecessor_only_when_that_one_releases(self):
        job = ci_jobs.deploy_job(catalog.load_catalog(), "tasks", ["storage"], name="tasks deploy")
        self.assertIn("needs: [record, storage-deploy]", job)
        self.assertIn(
            "(needs.storage-deploy.result == 'success' || needs.record.outputs.storage_deploy == 'false')", job
        )
        self.assertIn("needs.record.outputs.tasks_deploy == 'true' }}", job)
        self.assertNotIn("worker-recipe-check", job)

    def test_a_release_job_passes_only_its_units_secrets_and_explains_its_permissions(self):
        """zizmor's secrets-inherit and undocumented-permissions: a job names each secret its unit's release reads (the
        recipe's own, its action's inputs) and says what each permission is for."""
        loaded = catalog.load_catalog()
        tasks = ci_jobs.deploy_job(loaded, "tasks", ["storage"], name="tasks deploy")
        self.assertNotIn("inherit", tasks)
        self.assertIn(
            "    secrets:\n      CF_DEPLOY_TOKEN: ${{ secrets.CF_DEPLOY_TOKEN }}\n"
            "      TASKS_WORKER_SECRETS: ${{ secrets.TASKS_WORKER_SECRETS }}",
            tasks,
        )
        self.assertNotIn("DASHBOARD_WORKER_SECRETS", tasks)
        for line in ci_jobs.PERMISSIONS.splitlines():
            self.assertRegex(line, r"^      [a-z-]+: (read|write) # \S")
            self.assertIn(line, tasks)
        home = ci_jobs.home_region(loaded)
        self.assertNotIn("inherit", home)
        self.assertTrue(home.endswith("\n      TODOFY_PRIVATE_SSH_KEY: ${{ secrets.TODOFY_PRIVATE_SSH_KEY }}"))
        self.assertNotIn("TODOFY_PRIVATE_SSH_KEY", ci_jobs.deploy_job(loaded, "watch", [], name="watch deploy"))

    def test_the_release_recipe_declares_each_secret_it_reads_and_the_jobs_pass_them(self):
        """Every secret worker-release.yml reads is declared, and one read outside the units' own steps is one
        release_secrets adds (RECIPE_SECRETS for every unit, HOME_SECRETS for Home): a new step that reads another
        secret must add it there, or the units' jobs would not pass it."""
        loaded = catalog.load_catalog()
        text = (catalog.REPO / ".github/workflows/worker-release.yml").read_text()
        region = text.split("# BEGIN service-catalog release-secrets\n", 1)[1].split("# END", 1)[0]
        steps = text.split("# BEGIN service-catalog release-steps\n", 1)[1].split("# END", 1)[0]
        read = set(re.findall(r"secrets\.([A-Z][A-Z0-9_]*)", text))
        self.assertEqual(set(re.findall(r"^      ([A-Z][A-Z0-9_]*):$", region, re.MULTILINE)), read)
        outside = set(re.findall(r"secrets\.([A-Z][A-Z0-9_]*)", text.replace(steps, "").replace(region, "")))
        self.assertEqual(outside, {*ci_jobs.RECIPE_SECRETS, *ci_jobs.HOME_SECRETS})
        for unit in ci_jobs.released_units(loaded):
            with self.subTest(unit=unit):
                self.assertLessEqual(set(ci_jobs.RECIPE_SECRETS), set(ci_jobs.release_secrets(loaded, unit)))

    def test_the_release_recipe_passes_each_input_the_secret_of_its_name(self):
        self.assertEqual(ci_jobs.release_input("required"), "${{ steps.preflight.outputs.required }}")
        self.assertEqual(ci_jobs.release_input("cf-api-token"), "${{ secrets.CF_DEPLOY_TOKEN }}")
        self.assertEqual(ci_jobs.release_input("demo-worker-secrets"), "${{ secrets.DEMO_WORKER_SECRETS }}")
        self.assertEqual(ci_jobs.release_input("ops-policy-file"), "${{ runner.temp }}/ops-policy.json")
        loaded = catalog.load_catalog()
        steps = ci_jobs.release_steps_region(loaded)
        for unit in ci_jobs.released_units(loaded):
            with self.subTest(unit=unit):
                self.assertIn(
                    f"        uses: ./.github/actions/release-{unit}\n        with:\n"
                    "          required: ${{ steps.preflight.outputs.required }}\n",
                    steps,
                )

    def test_a_release_action_must_take_required_and_lowercase_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            action = root / ".github/actions/release-demo/action.yml"
            with self.assertRaisesRegex(catalog.CatalogError, "no action"):
                ci_jobs.release_action(root, "demo")
            action.parent.mkdir(parents=True)
            for inputs in ("  token:\n    default: ''\n", "  required:\n  Bad_Name:\n"):
                action.write_text("name: release-demo\ninputs:\n" + inputs + "runs:\n  using: composite\n")
                with self.subTest(inputs=inputs), self.assertRaisesRegex(catalog.CatalogError, "inputs"):
                    ci_jobs.release_action(root, "demo")
            action.write_text(
                "name: release-demo\ninputs:\n  cf-api-token:\n    default: ''\n  required:\n"
                "outputs:\n  url:\n    value: x\nruns:\n  using: composite\n"
            )
            self.assertEqual(ci_jobs.release_action(root, "demo"), (["cf-api-token", "required"], True))

    def test_a_unit_without_its_own_action_gets_the_standard_one(self):
        """A new app's release needs no action written by hand: catalog.py writes the standard one from the app's files,
        and regenerates an action whose first line says it wrote it; an action without that line stays as it is."""
        loaded = catalog.load_catalog()
        # Every committed action is the release's own or one catalog.py wrote (its first line says so).
        for unit in ci_jobs.released_units(loaded):
            with self.subTest(unit=unit):
                text = (loaded.root / ci_jobs.action_path(unit)).read_text()
                self.assertEqual(
                    unit in ci_jobs.standard_units(loaded), text.startswith(ci_jobs.GENERATED_ACTION + "\n")
                )
        text = ci_jobs.standard_action(loaded, "watch")
        self.assertTrue(text.startswith(ci_jobs.GENERATED_ACTION + "\nname: release-watch\n"))
        self.assertEqual(
            ci_jobs.release_action(loaded.root, "watch", text),
            (
                [
                    "cf-api-token",
                    "dashboard-access-owner",
                    "dashboard-access-owner-aliases",
                    "required",
                    "watch-worker-secrets",
                ],
                True,
            ),
        )
        for line in (
            "        filters: 'watch-worker... watch-web...'",
            "        WATCH_ACCESS_OWNER: ${{ inputs.dashboard-access-owner }}",
            "        WATCH_WORKER_SECRETS: ${{ inputs.watch-worker-secrets }}",
            "        bundle-size: 'true'",
            "        d1: 'false'",
            "        assets: 'true'",
            "        access-paths: /",
        ):
            self.assertIn("\n" + line + "\n", text)
        # A Worker that borrows Home's identity takes Home's map; one whose Access application is not created yet
        # has no Access answer to check.
        console = ci_jobs.standard_action(dataclasses.replace(loaded, access=[]), "newsletter-console")
        self.assertIn("\n        DASHBOARD_WORKER_SECRETS: ${{ inputs.dashboard-worker-secrets }}\n", console)
        self.assertIn("\n        access-paths: ''\n", console)
        # Nor one whose application is declared but "Infra apply" has not created it: no ACCESS_AUDIENCE recorded yet.
        pending = {**loaded.configs, "watch": {**loaded.configs["watch"], "vars": {}}}
        watch = ci_jobs.standard_action(dataclasses.replace(loaded, configs=pending), "watch")
        self.assertIn("\n        access-paths: ''\n", watch)
        for unit, reason in (
            ("todofy", "one Worker"),
            ("links", "whole-host"),
        ):
            with self.subTest(unit=unit), self.assertRaisesRegex(catalog.CatalogError, reason + ".*needs its own"):
                ci_jobs.standard_action(loaded, unit)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            moved = dataclasses.replace(loaded, root=root)
            self.assertEqual(ci_jobs.standard_units(moved), ci_jobs.released_units(loaded))
            with self.assertRaisesRegex(catalog.CatalogError, "deploy/deploy-vars.mjs.*needs its own"):
                ci_jobs.standard_action(moved, "watch")
            kept, written = root / ci_jobs.action_path("watch"), root / ci_jobs.action_path("tasks")
            for path, first in ((kept, "name: release-watch"), (written, ci_jobs.GENERATED_ACTION)):
                path.parent.mkdir(parents=True)
                path.write_text(first + "\n")
            self.assertNotIn("watch", ci_jobs.standard_units(moved))
            self.assertIn("tasks", ci_jobs.standard_units(moved))

    def test_the_registration_lists_name_each_app(self):
        """The workspace, audit roots and tests' data list every app's directory; the rest of each file stays."""
        loaded = catalog.load_catalog()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path, name, prefix in (
                ("pnpm-workspace.yaml", "app-packages", "  #"),
                ("BUILD.bazel", "app-roots", "#"),
                ("tools/BUILD.bazel", "app-test-data", "#"),
            ):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text(
                    f"kept\n{prefix} BEGIN service-catalog {name}\nstale\n{prefix} END service-catalog {name}\n"
                )
            for package in ("watch/worker", "watch/web", "todofy", "watch/worker/node_modules/x", "watch/.cache"):
                (root / package).mkdir(parents=True, exist_ok=True)
                (root / package / "package.json").write_text("{}")
            outputs = catalog.registration_files(dataclasses.replace(loaded, root=root))
        self.assertEqual(
            outputs["pnpm-workspace.yaml"],
            'kept\n  # BEGIN service-catalog app-packages\n  - "todofy"\n'
            '  - "watch/web"\n  - "watch/worker"\n  # END service-catalog app-packages\n',
        )
        apps = sorted(loaded.apps)
        self.assertIn("APP_ROOTS = [\n" + "".join(f'    "//{app}",\n' for app in apps) + "]", outputs["BUILD.bazel"])
        self.assertIn(
            '    "//platform:static_deployment_inputs",\n    "//recall:config",\n', outputs["tools/BUILD.bazel"]
        )
        self.assertTrue(outputs["tools/BUILD.bazel"].startswith("kept\n"))


if __name__ == "__main__":
    unittest.main()
