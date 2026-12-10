"""Platform capabilities: the repository's own declarations pass; synthetic apps show each finding and each refused shape."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import catalog
import completeness

PROFILE = '''version = 1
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
expected_daemons = ["k3s", "ssh", "cloudflared_platform"]
'''


def manifest(app: str, position: int, platform: str, signals: str = "[]") -> str:
    return f'''version = 1
id = "{app}"
target = "cloudflare"
[[workers]]
config = "{app}/wrangler.toml"
hosts = ["{app}"]
entry = "{app}"
role = "Synthetic Worker"
position = {position}
[[entries]]
id = "{app}"
name = "Demo"
description = "Synthetic catalog fixture"
group = "apps"
icon = "mail"
accent = "blue"
worker = "{app}"
url_path = "/"
access = false
app_only_signals = {signals}
order = {position}
position = {position}
[entries.status]
type = "none"
reason = "binding_pending"
note = "合成的入口，Home 绑定后接入"
{platform}'''


def config(app: str, extra: str = "") -> str:
    return f'''name = "{app}"
[[routes]]
pattern = "{app}.ziyixi.science"
custom_domain = true
[vars]
PUBLIC_HOST = "{app}.ziyixi.science"
{extra}'''


DEMO_PLATFORM = '''[platform]
profile = "owner-app"
state = "stateful"
[platform.backup]
binding = "BACKUPS"
[platform.second_copy]
namespace = "demo-copies"
[platform.restore_drill]
by = "storage"
[platform.switcher]
group = "daily"
order = 1
'''
DEMO_BINDINGS = '''[[r2_buckets]]
binding = "BACKUPS"
bucket_name = "demo-backups"
[[services]]
binding = "BACKUP_COPIES"
service = "storage"
entrypoint = "BackupObjects"
props = { app = "demo", namespace = "demo-copies" }
'''
STORAGE_PLATFORM = '''[platform]
profile = "owner-app"
state = "stateful"
[platform.backup]
binding = "STORAGE_BACKUPS"
[platform.second_copy]
opt_out = "single_copy_by_design"
note = "副本存回自己护不住自己"
[platform.restore_drill]
by = "self"
[platform.switcher]
group = "ops"
order = 1
'''
CALLERS = {"demo": "demo-copies", "private-backup": "private-backup-copies"}
APPS_TS = '''export const APPS: readonly ShellApp[] = [
  { id: 'demo', name: '演示', group: 'daily', icon: 'mail', hue: 'blue', host: 'demo', path: '/' },
  { id: 'storage', name: '存储', group: 'ops', icon: 'database', hue: 'slate', host: 'storage', path: '/' },
]
'''


class Fixture:
    def __init__(self, test: unittest.TestCase):
        temporary = tempfile.TemporaryDirectory()
        test.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.write("config/cloud.toml", PROFILE)
        self.write("handoff/demo-gap.md", "# Demo gap\n")
        self.write("packages/ui-shell/src/apps.ts", APPS_TS)
        self.write("platform/k3s/demo.yaml", "")
        self.demo()
        self.storage()

    def write(self, relative: str, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def demo(self, platform: str = DEMO_PLATFORM, bindings: str = DEMO_BINDINGS, signals: str = "[]") -> None:
        self.write("demo/app.toml", manifest("demo", 1, platform, signals))
        self.write("demo/wrangler.toml", config("demo", bindings))

    def storage(self, callers: dict | None = None, platform: str = STORAGE_PLATFORM,
                signals: str = '["restore_drill_failed", "restore_drill_stale"]') -> None:
        callers = CALLERS if callers is None else callers
        self.write("storage/app.toml", manifest("storage", 2, platform, signals))
        self.write("storage/wrangler.toml", config("storage", f"BACKUP_OBJECT_CALLERS = '{json.dumps(callers)}'\n")
                   + '[[r2_buckets]]\nbinding = "STORAGE_BACKUPS"\nbucket_name = "storage-backups"\n')

    def findings(self) -> list[tuple[str, str, str]]:
        return [(f.code, f.app, f.capability) for f in completeness.check(catalog.load_catalog(self.root))]


class RepositoryTests(unittest.TestCase):
    def test_every_public_app_declares_its_platform_capabilities(self):
        loaded = catalog.load_catalog()
        self.assertEqual([app for app, platform in loaded.platform.items() if platform is None], [])
        self.assertEqual([finding.render() for finding in completeness.check(loaded)], [])

    def test_the_known_gaps_are_pending_on_open_handoffs(self):
        loaded = catalog.load_catalog()
        pending = sorted((app, name, item["handoff"]) for app, platform in loaded.platform.items()
                         for name, item in platform["capabilities"].items() if item["opt_out"] == "pending")
        self.assertEqual(pending, [
            ("mail-hero", "restore_drill", "mail-hero-copy-drill"),
            ("model-router", "restore_drill", "platform-capability-gaps"), ("newsletter", "second_copy", "platform-capability-gaps"),
            ("platform", "second_copy", "platform-capability-gaps"), ("recall", "restore_drill", "platform-capability-gaps"),
        ])

    def test_the_drill_leaves_out_the_private_copy_and_mail_hero(self):
        self.assertEqual(completeness.drill_excluded(catalog.load_catalog().root), frozenset({"mail-hero", "private-backup"}))

    def test_vault_checklist_names_manual_owner_machine_and_held_credentials(self):
        rows = completeness.vault_checklist(catalog.load_catalog())
        names = {(row["app"], row["name"]) for row in rows}
        self.assertIn(("storage", "dropbox_refresh_token"), names)
        self.assertIn(("mailsort", "GMAIL_REFRESH_TOKEN"), names)
        self.assertIn(("model-router", "ANTHROPIC_ADMIN_KEY"), names)
        # Held credentials kept out of the vault on purpose stay out of the checklist.
        self.assertNotIn(("codex-gateway", "codex_login"), names)
        self.assertTrue(all(set(row) == {"app", "name", "held_in", "source"} for row in rows))

    def test_cli_reports_no_findings(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(completeness.main([]), 0)
        self.assertIn("0 findings", output.getvalue())


class FindingTests(unittest.TestCase):
    def test_fixture_is_complete(self):
        self.assertEqual(Fixture(self).findings(), [])

    def test_an_app_without_a_platform_block(self):
        fixture = Fixture(self)
        fixture.demo(platform="")
        self.assertIn(("PLATFORM_DECLARATION_MISSING", "demo", ""), fixture.findings())

    def test_a_required_capability_left_out(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM.replace('[platform.switcher]\ngroup = "daily"\norder = 1\n', ""))
        self.assertIn(("PLATFORM_CAPABILITY_MISSING", "demo", "switcher"), fixture.findings())

    def test_a_backup_bucket_the_declaration_does_not_name(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM.replace('binding = "BACKUPS"', 'binding = "OTHER"'))
        findings = fixture.findings()
        self.assertIn(("PLATFORM_EVIDENCE_MISSING", "demo", "backup"), findings)
        self.assertIn(("PLATFORM_UNDECLARED", "demo", "backup"), findings)

    def test_a_second_copy_storage_does_not_allow(self):
        fixture = Fixture(self)
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        self.assertIn(("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy"), fixture.findings())

    def test_a_storage_caller_no_app_declares(self):
        fixture = Fixture(self)
        fixture.storage(callers={**CALLERS, "ghost": "ghost-copies"})
        self.assertIn(("PLATFORM_UNOWNED", "", "second_copy"), fixture.findings())

    def test_a_copy_binding_without_its_declaration(self):
        fixture = Fixture(self)
        platform = DEMO_PLATFORM.replace('namespace = "demo-copies"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"')
        fixture.demo(platform=platform.replace('by = "storage"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"'))
        findings = fixture.findings()
        self.assertIn(("PLATFORM_UNDECLARED", "demo", "second_copy"), findings)
        self.assertIn(("PLATFORM_UNOWNED", "", "second_copy"), findings)

    def test_a_pending_capability_whose_handoff_is_archived(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM.replace('by = "storage"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"'))
        self.assertEqual(fixture.findings(), [])
        (fixture.root / "handoff/demo-gap.md").unlink()
        self.assertEqual(fixture.findings(), [("PLATFORM_PENDING_WITHOUT_HANDOFF", "demo", "restore_drill")])

    def test_a_storage_drill_without_a_copy_storage_holds(self):
        fixture = Fixture(self)
        platform = DEMO_PLATFORM.replace('namespace = "demo-copies"', 'opt_out = "single_copy_by_design"\nnote = "只留一份"')
        fixture.demo(platform=platform, bindings='[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "demo-backups"\n')
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "restore_drill")])

    def test_a_storage_drill_of_a_copy_the_drill_leaves_out(self):
        fixture = Fixture(self)
        fixture.write("storage/worker/src/drill.ts", "export const DRILL_EXCLUDED: ReadonlySet<string> = new Set(['private-backup']);\n")
        self.assertEqual(fixture.findings(), [])
        fixture.write("storage/worker/src/drill.ts", "export const DRILL_EXCLUDED: ReadonlySet<string> = new Set(['demo', 'private-backup']);\n")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "restore_drill")])
        fixture.write("storage/worker/src/drill.ts", "export const DRILL_EXCLUDED = new Set();\n")
        with self.assertRaises(catalog.CatalogError):
            fixture.findings()

    def test_a_self_drill_without_its_signals(self):
        fixture = Fixture(self)
        fixture.storage(signals="[]")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "storage", "restore_drill")])

    def test_covered_by_needs_the_other_app_to_declare_it(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM.replace('by = "storage"', 'opt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"'))
        self.assertEqual(fixture.findings(), [])
        fixture.demo(platform=DEMO_PLATFORM.replace('group = "daily"\norder = 1', 'opt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"')
                     .replace('[platform.restore_drill]\nby = "storage"\n', '[platform.restore_drill]\nopt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"\n'))
        self.assertIn(("PLATFORM_UNOWNED", "demo", "switcher"), fixture.findings())

    def test_a_switcher_row_without_a_declaration_and_a_declaration_without_a_row(self):
        fixture = Fixture(self)
        fixture.write("packages/ui-shell/src/apps.ts", APPS_TS.replace("group: 'daily'", "group: 'ops'"))
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "switcher")])
        ghost = "  { id: 'ghost', name: '幽灵', group: 'daily', icon: 'mail', hue: 'blue', host: 'ghost', path: '/' },\n"
        fixture.write("packages/ui-shell/src/apps.ts", APPS_TS.replace("\n]\n", "\n" + ghost + "]\n"))
        self.assertEqual(fixture.findings(), [("PLATFORM_UNOWNED", "", "switcher")])

    def test_a_stateless_app_with_storage_states_why(self):
        fixture = Fixture(self)
        fixture.demo(platform='[platform]\nprofile = "owner-app"\nstate = "stateless"\n[platform.switcher]\ngroup = "daily"\norder = 1\n',
                     bindings='[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n')
        self.assertEqual(fixture.findings(), [("PLATFORM_STATE_NOTE_MISSING", "demo", ""), ("PLATFORM_UNOWNED", "", "second_copy")])
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        fixture.demo(platform='[platform]\nprofile = "owner-app"\nstate = "stateless"\nnote = "只是缓存，可以重建"\n'
                              '[platform.switcher]\ngroup = "daily"\norder = 1\n',
                     bindings='[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n')
        self.assertEqual(fixture.findings(), [])

    def test_a_capability_the_profile_does_not_use(self):
        fixture = Fixture(self)
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        fixture.demo(platform='[platform]\nprofile = "site"\nstate = "stateless"\n[platform.switcher]\ngroup = "daily"\norder = 1\n', bindings="")
        fixture.write("packages/ui-shell/src/apps.ts", APPS_TS)
        self.assertIn(("PLATFORM_CAPABILITY_NOT_APPLICABLE", "demo", "switcher"), fixture.findings())

    def test_vps_backup_job_volumes_and_unowned_units(self):
        fixture = Fixture(self)
        fixture.write("platform/k3s/demo.yaml", '''apiVersion: batch/v1
kind: CronJob
metadata:
  name: vps-backup
  labels:
    x: y
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: backup
              env:
                - name: BACKUP_DATABASES
                  value: demo=/var/lib/demo.sqlite3,other=/var/lib/other.sqlite3
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: demo-data
  namespace: personal-cloud
''')
        findings = fixture.findings()
        self.assertIn(("PLATFORM_UNOWNED", "", "backup"), findings)
        self.assertIn(("PLATFORM_UNOWNED", "", "vps"), findings)
        self.assertEqual(completeness.k3s_objects(fixture.root), [
            {"kind": "CronJob", "name": "vps-backup", "databases": ["demo", "other"]},
            {"kind": "PersistentVolumeClaim", "name": "demo-data", "databases": []},
        ])

    def test_held_credential_already_a_worker_secret(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM + '[[platform.held_credentials]]\nname = "api_key"\nheld_in = "external"\nvault = true\n')
        text = (fixture.root / "demo/app.toml").read_text().replace('position = 1\n[[entries]]',
                                                                       'position = 1\nmanual_secrets = ["API_KEY"]\n[[entries]]', 1)
        fixture.write("demo/app.toml", text)
        self.assertEqual(fixture.findings(), [("PLATFORM_CREDENTIAL_DUPLICATE", "demo", "held_credentials")])


class ShapeTests(unittest.TestCase):
    def refused(self, platform: str, field: str) -> None:
        fixture = Fixture(self)
        fixture.demo(platform=platform)
        with self.assertRaisesRegex(catalog.CatalogError, field):
            catalog.load_catalog(fixture.root)

    def test_refused_shapes(self):
        base = '[platform]\nprofile = "owner-app"\nstate = "stateful"\n'
        self.refused('[platform]\nprofile = "app"\nstate = "stateful"\n', "demo.platform profile")
        self.refused('[platform]\nprofile = "vps-service"\nstate = "stateful"\n', "demo.platform profile target")
        self.refused('[platform]\nprofile = "owner-app"\n', "demo.platform")
        self.refused(base + '[platform.backup]\nbinding = "BACKUPS"\njob = "x"\n', "demo.platform.backup form")
        self.refused(base + '[platform.backup]\nopt_out = "pending"\nnote = "暂缺"\n', "demo.platform.backup handoff")
        self.refused(base + '[platform.backup]\nopt_out = "third_party_ui"\nnote = "第三方"\n', "demo.platform.backup opt_out")
        self.refused(base + '[platform.backup]\nopt_out = "pending"\nhandoff = "x"\nnote = "no chinese"\n', "demo.platform.backup note")
        self.refused(base + '[platform.second_copy]\nnamespace = "demo"\n', "demo.platform.second_copy namespace")
        self.refused(base + '[platform.restore_drill]\nby = "nobody"\n', "demo.platform.restore_drill by")
        self.refused(base + '[platform.switcher]\ngroup = "misc"\norder = 1\n', "demo.platform.switcher group")
        self.refused(base + '[platform.switcher]\ngroup = "daily"\norder = 0\n', "demo.platform.switcher order")
        self.refused(base + '[platform.vps]\nvolumes = []\n', "demo.platform.vps")
        self.refused(base + '[[platform.held_credentials]]\nname = "x"\nheld_in = "do_state"\nvault = false\n',
                     "demo.platform.held_credentials note")
        self.refused(base + '[[platform.held_credentials]]\nname = "x"\nheld_in = "drawer"\nvault = true\n',
                     "demo.platform.held_credentials held_in")
        self.refused(base + 'extra = 1\n', "demo.platform")

    def test_two_apps_in_one_switcher_place(self):
        fixture = Fixture(self)
        fixture.storage(platform=STORAGE_PLATFORM.replace('group = "ops"', 'group = "daily"'))
        with self.assertRaisesRegex(catalog.CatalogError, "switcher order"):
            catalog.load_catalog(fixture.root)

    def test_generated_switcher_rows_and_storage_callers(self):
        fixture = Fixture(self)
        loaded = catalog.load_catalog(fixture.root)
        self.assertEqual(catalog.switcher_region(loaded).splitlines(), [
            "  { id: 'demo', name: 'Demo', group: 'daily', icon: 'mail', hue: 'blue', host: 'demo', path: '/' },",
            "  { id: 'storage', name: 'Demo', group: 'ops', icon: 'mail', hue: 'blue', host: 'storage', path: '/' },",
        ])
        # The private pairs stay as the file holds them; the public ones follow the declarations.
        self.assertEqual(catalog.second_copy_callers_region(loaded),
                         'BACKUP_OBJECT_CALLERS = \'{"demo":"demo-copies","private-backup":"private-backup-copies"}\'')
        fixture.storage(callers={"private-backup": "private-backup-copies", "stale": "stale-copies"})
        self.assertEqual(catalog.second_copy_callers_region(catalog.load_catalog(fixture.root)),
                         'BACKUP_OBJECT_CALLERS = \'{"demo":"demo-copies","private-backup":"private-backup-copies"}\'')

    def test_normalized_block(self):
        fixture = Fixture(self)
        loaded = catalog.load_catalog(fixture.root)
        self.assertEqual(loaded.platform["demo"], {
            "profile": "owner-app", "state": "stateful", "note": None, "vps": None, "held_credentials": [],
            "capabilities": {
                "backup": {"opt_out": None, "form": "binding", "name": "BACKUPS", "every_hours": None},
                "second_copy": {"opt_out": None, "namespace": "demo-copies"},
                "restore_drill": {"opt_out": None, "by": "storage"},
                "switcher": {"opt_out": None, "group": "daily", "order": 1},
            },
        })


if __name__ == "__main__":
    unittest.main()
