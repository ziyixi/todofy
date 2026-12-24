"""Platform capabilities: the repository's own declarations pass; synthetic apps show each finding and each refused
shape."""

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
import signals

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


FAULT_TEST = "demo/faults/demo.fault.test.ts"


def card(code: str, extra: str = f'test = "{FAULT_TEST}"\n') -> str:
    """A signal card, with a fault test unless `extra` says otherwise."""
    return (
        f'[[signals]]\ncode = "{code}"\nname = "演示错误"\nloss = "later"\nloss_text = "演示会少的东西"\n'
        f'repair = "claude"\n{extra}'
    )


def manifest(app: str, position: int, platform: str, signals: str = "", domain: str = "work") -> str:
    none = "" if signals else 'signals_none = "合成的应用，没有可报的错"\n'
    return f'''version = 1
id = "{app}"
domain = "{domain}"
target = "cloudflare"
{none}[[workers]]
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
order = {position}
position = {position}
[entries.status]
type = "none"
reason = "binding_pending"
note = "合成的入口，Home 绑定后接入"
{signals}{platform}'''


def config(app: str, extra: str = "") -> str:
    return f'''name = "{app}"
[[routes]]
pattern = "{app}.ziyixi.science"
custom_domain = true
[vars]
PUBLIC_HOST = "{app}.ziyixi.science"
{extra}'''


def store(where: str, loss: str = "rebuildable", name: str = "演示数据", kind: str = "files", size: str = "1") -> str:
    """One `[[platform.data]]` entry."""
    return f'[[platform.data]]\nname = "{name}"\nkind = "{kind}"\nwhere = "{where}"\nloss = "{loss}"\nmax_gb = {size}\n'


DEMO_DATA = store("r2:BACKUPS", name="演示备份")
DEMO_PLATFORM = f"""[platform]
profile = "owner-app"
state = "stateful"
{DEMO_DATA}[platform.backup]
binding = "BACKUPS"
[platform.second_copy]
namespace = "demo-copies"
[platform.restore_drill]
by = "storage"
[platform.switcher]
order = 1
"""
DEMO_BINDINGS = """[[r2_buckets]]
binding = "BACKUPS"
bucket_name = "demo-backups"
[[services]]
binding = "BACKUP_COPIES"
service = "storage"
entrypoint = "BackupObjects"
props = { app = "demo", namespace = "demo-copies" }
"""
STORAGE_PLATFORM = f"""[platform]
profile = "owner-app"
state = "stateful"
{store("r2:STORAGE_BACKUPS", name="存储备份")}[platform.backup]
binding = "STORAGE_BACKUPS"
[platform.second_copy]
opt_out = "single_copy_by_design"
note = "副本存回自己护不住自己"
[platform.restore_drill]
by = "self"
[platform.switcher]
order = 1
"""
DRILL_CARDS = card("restore_drill_failed") + card("restore_drill_stale")
CALLERS = {"demo": "demo-copies", "private-backup": "private-backup-copies"}
APPS_TS = """export const APPS: readonly ShellApp[] = [
  { id: 'demo', name: '演示', group: 'work', icon: 'mail', hue: 'blue', host: 'demo', path: '/' },
  { id: 'storage', name: '存储', group: 'platform', icon: 'database', hue: 'slate', host: 'storage', path: '/' },
]
"""


def workload(kind: str, name: str, app: str | None, alias: str | None = None, pods: str | None = None) -> str:
    """A k3s workload document: Fleet's alias (`alias`, default its name) on it and on its Pods (`pods`, default the
    same; "" leaves it off), and the app it is part of (None leaves the label off)."""
    alias = name if alias is None else alias
    pods = alias if pods is None else pods
    own = "".join(
        f"\n    {key}: {value}"
        for key, value in (("app.kubernetes.io/part-of", app), ("fleet.ziyixi.science/workload", alias))
        if value
    )
    template = f"\n      labels:\n        fleet.ziyixi.science/workload: {pods}" if pods else ""
    body = f"template:\n    metadata:{template}\n    spec:\n      containers: []"
    if kind == "CronJob":
        template = template.replace("\n      ", "\n          ")
        body = (
            f"jobTemplate:\n    spec:\n      template:\n        metadata:{template}\n"
            "        spec:\n          containers: []"
        )
    return f"kind: {kind}\nmetadata:\n  name: {name}\n  labels:{own or ' {}'}\nspec:\n  {body}\n"


def rebuild_build(*lists: tuple[str, ...]) -> str:
    """The rebuild drill's BUILD file, with these lists of apps."""
    return "".join(
        f'LIST_{number} = ["//%s/faults:service" % app for app in [\n'
        + "".join(f'    "{app}",\n' for app in apps)
        + "]]\n"
        for number, apps in enumerate(lists)
    )


class Fixture:
    def __init__(self, test: unittest.TestCase):
        temporary = tempfile.TemporaryDirectory()
        test.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.write("config/cloud.toml", PROFILE)
        self.write("handoff/demo-gap.md", "# Demo gap\n")
        self.write("packages/ui-shell/src/apps.ts", APPS_TS)
        self.write("platform/k3s/demo.yaml", "")
        self.rebuild("demo-copies")
        self.demo()
        self.storage()

    def write(self, relative: str, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def demo(self, platform: str = DEMO_PLATFORM, bindings: str = DEMO_BINDINGS, signals: str = "") -> None:
        self.write("demo/app.toml", manifest("demo", 1, platform, signals))
        self.write("demo/wrangler.toml", config("demo", bindings))

    def storage(
        self,
        callers: dict | None = None,
        platform: str = STORAGE_PLATFORM,
        signals: str = DRILL_CARDS,
        domain: str = "platform",
    ) -> None:
        callers = CALLERS if callers is None else callers
        self.write("storage/app.toml", manifest("storage", 2, platform, signals, domain))
        self.write(
            "storage/wrangler.toml",
            config("storage", f"BACKUP_OBJECT_CALLERS = '{json.dumps(callers)}'\n")
            + '[[r2_buckets]]\nbinding = "STORAGE_BACKUPS"\nbucket_name = "storage-backups"\n',
        )

    def rebuild(self, namespace: str, *lists: tuple[str, ...], name: str = "demo") -> None:
        part = f"  name: '{name}',\n  namespace: '{namespace}',\n"
        self.write("tools/rebuild-drill/apps/demo.ts", f"export const demo = {{\n{part}}};\n")
        self.write("tools/rebuild-drill/BUILD.bazel", rebuild_build(*(lists or (("storage", "demo"),))))

    def findings(self) -> list[tuple[str, str, str]]:
        """Every finding but the clocks', which have a test of their own."""
        found = completeness.check(catalog.load_catalog(self.root))
        return [(f.code, f.app, f.capability) for f in found if f.code != "PLATFORM_CLOCK"]

    def clocks(self) -> list[tuple[str, str]]:
        found = completeness.check(catalog.load_catalog(self.root))
        return [(f.app, f.hint) for f in found if f.code == "PLATFORM_CLOCK"]


class RepositoryTests(unittest.TestCase):
    def test_every_public_app_declares_its_platform_capabilities(self):
        loaded = catalog.load_catalog()
        self.assertEqual([app for app, platform in loaded.platform.items() if platform is None], [])
        self.assertEqual([finding.render() for finding in completeness.check(loaded)], [])

    def test_no_public_platform_capability_is_pending(self):
        loaded = catalog.load_catalog()
        pending = sorted(
            (app, name, item["handoff"])
            for app, platform in loaded.platform.items()
            for name, item in platform["capabilities"].items()
            if item["opt_out"] == "pending"
        )
        self.assertEqual(pending, [])

    def test_the_drill_leaves_out_only_the_private_copy(self):
        self.assertEqual(completeness.drill_excluded(catalog.load_catalog().root), frozenset({"private-backup"}))

    def test_vault_checklist_names_manual_owner_machine_and_held_credentials(self):
        rows = completeness.vault_checklist(catalog.load_catalog())
        names = {(row["app"], row["name"]) for row in rows}
        self.assertIn(("storage", "dropbox_refresh_token"), names)
        self.assertIn(("mailsort", "GMAIL_REFRESH_TOKEN"), names)
        self.assertIn(("model-router", "ANTHROPIC_ADMIN_KEY"), names)
        # Held credentials kept out of the vault on purpose stay out of the checklist.
        self.assertNotIn(("codex-gateway", "codex_login"), names)
        # So do the secrets every Home release writes again from the private source.
        for name in ("PRIVATE_CATALOG", "PRIVATE_CATALOG_07"):
            self.assertNotIn(("dashboard", name), names)
        # And the vault's own fingerprints, which the owner's machine writes from the vault.
        self.assertNotIn(("dashboard", "VAULT_FINGERPRINTS"), names)
        self.assertTrue(all(set(row) == {"app", "name", "held_in", "source"} for row in rows))

    def test_the_coverage_table_shows_each_declaration_or_why_there_is_none(self):
        table = catalog.platform_table_region(catalog.load_catalog())
        rows = {line.split(" | ")[0].strip("| `"): line for line in table.splitlines()[2:]}
        self.assertEqual(
            set(rows), {app for app, block in catalog.load_catalog().platform.items() if block is not None}
        )
        self.assertIn("| `mail-hero-copies` | by storage | 2 |", rows["mail-hero"])
        self.assertIn("| `storage-copies` | by self | 4 |", rows["storage"])
        self.assertIn("| one copy by design | by self | 6 |", rows["recall"])
        self.assertTrue(rows["website"].endswith("| site | stateless | — | — | — | 5 (更多) | — |"))
        self.assertTrue(rows["website-relay"].endswith("| service | stateless | — | — | — | — | — |"))
        self.assertIn("`newsletter-config`, `newsletter-data`", rows["newsletter"])

    def test_the_document_tables_name_every_app_and_release_unit(self):
        import ci_jobs

        loaded = catalog.load_catalog()
        table = [row.split(" | ") for row in catalog.app_table_region(loaded).splitlines()[2:]]
        apps = [cells[1].split("](", 1)[0].removeprefix("[") for cells in table]
        self.assertEqual(sorted(apps), sorted(loaded.apps))
        self.assertEqual(
            [cells[0] for cells in table], [f"| {catalog.DOMAINS[loaded.apps[app]['domain']]}" for app in apps]
        )
        domains = catalog.domain_table_region(loaded)
        self.assertEqual([line.split("`")[1] for line in domains.splitlines()[2:]], list(catalog.DOMAINS))
        self.assertEqual([app for app in apps if domains.count(f"`{app}`") < 1], [])
        copies = {row.split(" | ")[0].strip("| `") for row in catalog.second_copy_table_region(loaded).splitlines()[2:]}
        self.assertEqual(
            copies, {app for app, block in loaded.platform.items() if block and block["state"] == "stateful"}
        )
        units = [row.split(" | ")[0].strip("| `") for row in ci_jobs.release_table_region(loaded).splitlines()[2:]]
        self.assertEqual(units, ci_jobs.units(loaded))

    def test_the_generated_document_regions_are_current(self):
        loaded = catalog.load_catalog()
        docs = catalog.generated_docs(loaded)
        self.assertEqual(sorted(docs), sorted(catalog.GENERATED_DOCS))
        for path, text in docs.items():
            self.assertEqual((loaded.root / path).read_text(), text, f"{path}: run tools/service-catalog/catalog.py")

    def test_cli_reports_no_findings(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(completeness.main([]), 0)
        self.assertIn("0 findings", output.getvalue())


class FindingTests(unittest.TestCase):
    def test_fixture_is_complete(self):
        self.assertEqual(Fixture(self).findings(), [])

    def test_a_card_names_the_fault_test_that_proves_it(self):
        """A new card without one is a finding; one of the baseline is not, until it has one."""
        fixture = Fixture(self)
        fixture.demo(signals=card("sync_failed", extra=""))
        unproven = [("PLATFORM_SIGNAL_UNPROVEN", "demo", "signals")]
        self.assertEqual(fixture.findings(), unproven)
        fixture.write(signals.BASELINE, signals.baseline_text(["demo/sync_failed"]))
        self.assertEqual(fixture.findings(), [])
        # The baseline only shrinks: writing it drops the proved card and adds no new one.
        fixture.demo(signals=card("sync_failed") + card("sync_late", extra=""))
        self.assertEqual(sorted(fixture.findings()), [("PLATFORM_SIGNAL_BASELINE", "demo", "signals"), *unproven])
        with contextlib.redirect_stdout(io.StringIO()):
            completeness.main(["--root", str(fixture.root), "--write-baseline"])
        self.assertEqual((fixture.root / signals.BASELINE).read_text(), signals.baseline_text([]))
        self.assertEqual(fixture.findings(), unproven)

    def test_a_dependency_without_a_card_for_its_failure(self):
        """An app Home does not read itself: only a card of the app that needs it says that it failed."""
        fixture = Fixture(self)
        needs = (
            '[[dependencies]]\nid = "copies"\napp = "storage"\nvia = "binding"\nname = "BACKUP_COPIES"\n'
            "attempt_ms = 1000\ndeadline_ms = 1000\nattempts = 1\n"
        )
        fixture.demo(platform=needs + DEMO_PLATFORM)
        self.assertIn(("PLATFORM_SIGNAL_DEPENDENCY", "demo", "signals"), fixture.findings())
        proved = f'test = "{FAULT_TEST}"\ndependencies = ["demo/copies"]\n'
        fixture.demo(platform=needs + DEMO_PLATFORM, signals=card("copies_unreachable", extra=proved))
        self.assertNotIn(("PLATFORM_SIGNAL_DEPENDENCY", "demo", "signals"), fixture.findings())

    def test_an_app_without_a_platform_block(self):
        fixture = Fixture(self)
        fixture.demo(platform="")
        self.assertIn(("PLATFORM_DECLARATION_MISSING", "demo", ""), fixture.findings())

    def test_a_required_capability_left_out(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM.replace("[platform.switcher]\norder = 1\n", ""))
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
        platform = DEMO_PLATFORM.replace(
            'namespace = "demo-copies"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"'
        )
        fixture.demo(
            platform=platform.replace('by = "storage"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"')
        )
        findings = fixture.findings()
        self.assertIn(("PLATFORM_UNDECLARED", "demo", "second_copy"), findings)
        self.assertIn(("PLATFORM_UNOWNED", "", "second_copy"), findings)

    def test_a_pending_capability_whose_handoff_is_archived(self):
        fixture = Fixture(self)
        fixture.demo(
            platform=DEMO_PLATFORM.replace('by = "storage"', 'opt_out = "pending"\nhandoff = "demo-gap"\nnote = "暂缺"')
        )
        self.assertEqual(fixture.findings(), [])
        (fixture.root / "handoff/demo-gap.md").unlink()
        self.assertEqual(fixture.findings(), [("PLATFORM_PENDING_WITHOUT_HANDOFF", "demo", "restore_drill")])

    def test_a_storage_drill_without_a_copy_storage_holds(self):
        fixture = Fixture(self)
        platform = DEMO_PLATFORM.replace(
            'namespace = "demo-copies"', 'opt_out = "single_copy_by_design"\nnote = "只留一份"'
        )
        fixture.demo(platform=platform, bindings='[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "demo-backups"\n')
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "restore_drill")])

    def test_a_storage_drill_of_a_copy_the_drill_leaves_out(self):
        fixture = Fixture(self)
        fixture.write(
            "storage/worker/src/drill.ts",
            "export const DRILL_EXCLUDED: ReadonlySet<string> = new Set(['private-backup']);\n",
        )
        self.assertEqual(fixture.findings(), [])
        fixture.write(
            "storage/worker/src/drill.ts",
            "export const DRILL_EXCLUDED: ReadonlySet<string> = new Set(['demo', 'private-backup']);\n",
        )
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "restore_drill")])
        fixture.write("storage/worker/src/drill.ts", "export const DRILL_EXCLUDED = new Set();\n")
        with self.assertRaises(catalog.CatalogError):
            fixture.findings()

    def test_a_self_drill_without_its_signals(self):
        fixture = Fixture(self)
        fixture.storage(signals="")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "storage", "restore_drill")])

    def test_covered_by_needs_the_other_app_to_declare_it(self):
        fixture = Fixture(self)
        fixture.demo(
            platform=DEMO_PLATFORM.replace(
                'by = "storage"', 'opt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"'
            )
        )
        self.assertEqual(fixture.findings(), [])
        fixture.demo(
            platform=DEMO_PLATFORM.replace(
                "[platform.switcher]\norder = 1",
                '[platform.switcher]\nopt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"',
            ).replace(
                '[platform.restore_drill]\nby = "storage"\n',
                '[platform.restore_drill]\nopt_out = "covered_by"\napp = "storage"\nnote = "由存储代管"\n',
            )
        )
        self.assertIn(("PLATFORM_UNOWNED", "demo", "switcher"), fixture.findings())

    def test_a_switcher_row_without_a_declaration_and_a_declaration_without_a_row(self):
        fixture = Fixture(self)
        fixture.write("packages/ui-shell/src/apps.ts", APPS_TS.replace("group: 'work'", "group: 'mail'"))
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "switcher")])
        ghost = "  { id: 'ghost', name: '幽灵', group: 'work', icon: 'mail', hue: 'blue', host: 'ghost', path: '/' },\n"
        fixture.write("packages/ui-shell/src/apps.ts", APPS_TS.replace("\n]\n", "\n" + ghost + "]\n"))
        self.assertEqual(fixture.findings(), [("PLATFORM_UNOWNED", "", "switcher")])

    def test_a_stateless_app_with_storage_states_why(self):
        fixture = Fixture(self)
        fixture.demo(
            platform='[platform]\nprofile = "owner-app"\nstate = "stateless"\n'
            + store("d1:DB", kind="table")
            + "[platform.switcher]\norder = 1\n",
            bindings='[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo"\n'
            'database_id = "00000000-0000-0000-0000-000000000000"\n',
        )
        self.assertEqual(
            fixture.findings(), [("PLATFORM_STATE_NOTE_MISSING", "demo", ""), ("PLATFORM_UNOWNED", "", "second_copy")]
        )
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        fixture.demo(
            platform='[platform]\nprofile = "owner-app"\nstate = "stateless"\nnote = "只是缓存，可以重建"\n'
            + store("d1:DB", kind="table")
            + "[platform.switcher]\norder = 1\n",
            bindings='[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo"\n'
            'database_id = "00000000-0000-0000-0000-000000000000"\n',
        )
        self.assertEqual(fixture.findings(), [])

    def test_a_capability_the_profile_does_not_use(self):
        fixture = Fixture(self)
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        fixture.demo(
            platform='[platform]\nprofile = "site"\nstate = "stateless"\n[platform.switcher]\norder = 1\n'
            '[platform.restore_drill]\nby = "self"\n',
            bindings="",
        )
        self.assertEqual(
            fixture.findings(),
            [("PLATFORM_CAPABILITY_NOT_APPLICABLE", "demo", "restore_drill")],
        )

    def test_a_public_site_may_have_a_switcher_row_and_need_not(self):
        fixture = Fixture(self)
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        site = '[platform]\nprofile = "site"\nstate = "stateless"\n'
        fixture.demo(platform=site + "[platform.switcher]\norder = 1\nmore = true\n", bindings="")
        self.assertEqual(fixture.findings(), [])
        fixture.demo(platform=site, bindings="")
        self.assertEqual(fixture.findings(), [("PLATFORM_UNOWNED", "demo", "switcher")])

    def test_vps_backup_job_volumes_and_unowned_units(self):
        fixture = Fixture(self)
        fixture.write(
            "platform/k3s/demo.yaml",
            """apiVersion: batch/v1
kind: CronJob
metadata:
  name: vps-backup
  labels:
    x: y
spec:
  schedule: '35 11 * * *'
  jobTemplate:
    spec:
      activeDeadlineSeconds: 1800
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
""",
        )
        findings = fixture.findings()
        self.assertIn(("PLATFORM_UNOWNED", "", "backup"), findings)
        self.assertIn(("PLATFORM_UNOWNED", "", "vps"), findings)
        # Fleet cannot see the job (no alias) nor place it under an app (no part-of).
        self.assertIn(("PLATFORM_WORKLOAD_UNLABELLED", "", "vps"), findings)
        self.assertIn(("PLATFORM_WORKLOAD_UNOWNED", "", "vps"), findings)
        self.assertEqual(
            completeness.k3s_objects(fixture.root),
            [
                {
                    "kind": "CronJob",
                    "name": "vps-backup",
                    "schedule": "35 11 * * *",
                    "deadline": 1800,
                    "suspended": False,
                    "databases": ["demo", "other"],
                    "claims": [],
                    "hosts": [],
                    "labels": {"x": "y"},
                    "pod_labels": {},
                },
                {
                    "kind": "PersistentVolumeClaim",
                    "name": "demo-data",
                    "schedule": "",
                    "deadline": 0,
                    "suspended": False,
                    "databases": [],
                    "claims": [],
                    "hosts": [],
                    "labels": {},
                    "pod_labels": {},
                },
            ],
        )

    def test_vps_workloads_carry_their_alias_and_app(self):
        """Fleet finds a workload by its alias, on it and on its Pods, and shows it under the app its part-of label
        names, which must declare [platform.vps]; aliases are unique."""
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM + "[platform.vps]\n")
        fixture.write(
            "platform/k3s/demo.yaml",
            workload("Deployment", "demo-web", "demo", alias="demo")
            + "---\n"
            + workload("CronJob", "demo-sync", "demo"),
        )
        self.assertEqual(fixture.findings(), [])
        objects = completeness.k3s_objects(fixture.root)
        self.assertEqual(
            [(o["labels"], o["pod_labels"]) for o in objects],
            [
                (
                    {"app.kubernetes.io/part-of": "demo", "fleet.ziyixi.science/workload": "demo"},
                    {"fleet.ziyixi.science/workload": "demo"},
                ),
                (
                    {"app.kubernetes.io/part-of": "demo", "fleet.ziyixi.science/workload": "demo-sync"},
                    {"fleet.ziyixi.science/workload": "demo-sync"},
                ),
            ],
        )
        cases = {
            "no alias": (
                workload("Deployment", "demo-web", "demo", alias=""),
                ("PLATFORM_WORKLOAD_UNLABELLED", "demo", "vps"),
            ),
            "alias not on the Pods": (
                workload("CronJob", "demo-sync", "demo", pods=""),
                ("PLATFORM_WORKLOAD_UNLABELLED", "demo", "vps"),
            ),
            "another alias on the Pods": (
                workload("Deployment", "demo-web", "demo", pods="other"),
                ("PLATFORM_WORKLOAD_UNLABELLED", "demo", "vps"),
            ),
            "not an alias": (
                workload("Deployment", "demo-web", "demo", alias="Demo.Web"),
                ("PLATFORM_WORKLOAD_UNLABELLED", "demo", "vps"),
            ),
            "no app": (workload("Deployment", "demo-web", None), ("PLATFORM_WORKLOAD_UNOWNED", "", "vps")),
            "no such app": (workload("Deployment", "demo-web", "nobody"), ("PLATFORM_WORKLOAD_UNOWNED", "", "vps")),
            "an app off the VPS": (
                workload("Deployment", "demo-web", "storage"),
                ("PLATFORM_WORKLOAD_UNOWNED", "storage", "vps"),
            ),
            "one alias twice": (
                workload("Deployment", "demo-web", "demo", alias="demo-sync"),
                ("PLATFORM_WORKLOAD_DUPLICATE", "demo", "vps"),
            ),
        }
        for name, (document, finding) in cases.items():
            with self.subTest(name):
                fixture.write("platform/k3s/demo.yaml", document + "---\n" + workload("CronJob", "demo-sync", "demo"))
                self.assertEqual(fixture.findings(), [finding])
        # Flow-style labels, and a part-of label the directory's kustomization adds to the objects it lists.
        fixture.write(
            "platform/k3s/demo.yaml",
            "kind: Deployment\nmetadata:\n  name: demo-web\n  labels: {fleet.ziyixi.science/workload: demo}\n"
            "spec:\n  template:\n    metadata:\n      labels: {app: web, 'fleet.ziyixi.science/workload': demo}\n",
        )
        self.assertEqual(fixture.findings(), [("PLATFORM_WORKLOAD_UNOWNED", "", "vps")])
        fixture.write(
            "platform/k3s/kustomization.yaml",
            "resources:\n  - demo.yaml\nlabels:\n  - pairs:\n      app.kubernetes.io/part-of: demo\n",
        )
        self.assertEqual(fixture.findings(), [])
        fixture.write(
            "platform/k3s/kustomization.yaml",
            "resources:\n  - other.yaml\ncommonLabels:\n  app.kubernetes.io/part-of: demo\n",
        )
        self.assertEqual(fixture.findings(), [("PLATFORM_WORKLOAD_UNOWNED", "", "vps")])
        fixture.write(
            "platform/k3s/kustomization.yaml",
            "resources:\n  - demo.yaml\ncommonLabels:\n  app.kubernetes.io/part-of: demo\n",
        )
        self.assertEqual(fixture.findings(), [])

    def test_a_clock_is_the_look_of_a_job_or_a_poll(self):
        """A Worker's cron and a CronJob each belong to a declared job, or are named as a poll with the reason."""
        fixture = Fixture(self)
        fixture.write("packages/worker-jobs/plugin.toml", 'id = "jobs"\nsignals_none = "合成的插件，没有可报的错"\n')
        job = (
            '[[jobs]]\nid = "demo-sync"\ntitle = "每日核对"\nschedule = "17 10 * * *"\ntime_zone = "Etc/UTC"\n'
            'catch_up = "latest"\ntimeout_minutes = 1\ngive_up_hours = 22\n[plugins.jobs]\n'
        )

        def demo(cron: str, tables: str = "") -> list[tuple[str, str]]:
            fixture.demo(platform=tables + DEMO_PLATFORM + "[platform.vps]\n")
            fixture.write("demo/wrangler.toml", config("demo", f'{DEMO_BINDINGS}[triggers]\ncrons = ["{cron}"]\n'))
            return fixture.clocks()

        self.assertEqual([app for app, _ in demo("17 10 * * *")], ["demo"])
        self.assertEqual(demo("17 * * * *", job), [])
        # The job's own time as its trigger would never look again after a failure.
        self.assertIn("17 10 * * *", demo("17 10 * * *", job)[0][1])
        polls = '[platform.polls]\n"*/30 * * * *" = "漏一次由下一次补上"\n'
        self.assertEqual(demo("*/30 * * * *", polls), [])
        self.assertEqual(len(demo("5 * * * *", polls)), 2)  # one not named, and one named that is gone
        # On the VPS: a job's CronJob has its name, another one is a poll.
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "demo-poll", "demo"))
        self.assertIn("demo-poll", demo("17 * * * *", job)[0][1])
        self.assertEqual(demo("17 * * * *", job + '[platform.polls]\ndemo-poll = "漏一次由下一次补上"\n'), [])

    def test_a_vps_backup_copied_by_storage(self):
        """by = "storage": Storage copies a VPS backup job's backups into its R2 bucket; it says so by reporting the
        copy's stale signal (vps_copy_stale for the platform backup, kv_copy_stale for the KV store's), and only the
        backups of a job Storage keeps a fixed client for are copied."""
        fixture = Fixture(self)
        fixture.rebuild("vps-copies")
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "platform-backup", "demo"))
        platform = (
            DEMO_PLATFORM.replace('binding = "BACKUPS"', 'job = "platform-backup"').replace(
                'namespace = "demo-copies"', 'by = "storage"'
            )
        ).replace(DEMO_DATA, "") + "[platform.vps]\n"
        fixture.demo(platform=platform, bindings="")
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy")])
        fixture.storage(
            callers={"private-backup": "private-backup-copies"},
            signals=DRILL_CARDS + card("vps_copy_stale"),
        )
        self.assertEqual(fixture.findings(), [])
        loaded = catalog.load_catalog(fixture.root)
        self.assertEqual(
            loaded.platform["demo"]["capabilities"]["second_copy"],
            {"opt_out": None, "namespace": None, "by": "storage"},
        )
        self.assertIn(
            "| `demo` | owner-app | stateful | job `platform-backup` | by storage | by storage |",
            catalog.platform_table_region(loaded),
        )
        # No copy binding comes from it: Storage's allowlist keeps only the private pair.
        self.assertEqual(
            catalog.second_copy_callers_region(loaded),
            'BACKUP_OBJECT_CALLERS = \'{"private-backup":"private-backup-copies"}\'',
        )
        # The KV store's job: its copy reports kv_copy_stale, not the platform backup's signal.
        fixture.rebuild("kv-copies")
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "kv-store-backup", "demo"))
        fixture.demo(platform=platform.replace('job = "platform-backup"', 'job = "kv-store-backup"'), bindings="")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy")])
        fixture.storage(
            callers={"private-backup": "private-backup-copies"},
            signals=DRILL_CARDS + card("kv_copy_stale"),
        )
        self.assertEqual(fixture.findings(), [])
        # A job Storage keeps no client for is not copied.
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "other-backup", "demo"))
        fixture.demo(platform=platform.replace('job = "platform-backup"', 'job = "other-backup"'), bindings="")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy")])
        fixture.demo(
            platform=platform.replace('job = "platform-backup"', 'binding = "BACKUPS"'),
            bindings='[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "demo-backups"\n',
        )
        self.assertIn(("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy"), fixture.findings())

    def test_a_second_copy_no_rebuild_drill_brings_back(self):
        fixture = Fixture(self)
        missing = [("PLATFORM_EVIDENCE_MISSING", "demo", "second_copy")]
        # A file for another namespace, and an app the drill's account does not run.
        fixture.rebuild("other-copies")
        self.assertEqual(fixture.findings(), missing)
        fixture.rebuild("demo-copies", ("storage",))
        self.assertEqual(fixture.findings(), missing)
        # A Worker below the app's directory, and a program on the VPS in the second list.
        fixture.rebuild("demo-copies", ("storage", "demo/gateway"))
        self.assertEqual(fixture.findings(), [])
        fixture.rebuild("demo-copies", ("storage",), ("demo",))
        self.assertEqual(fixture.findings(), [])
        # No drill at all is not taken for a complete one.
        (fixture.root / "tools/rebuild-drill/BUILD.bazel").unlink()
        self.assertEqual(fixture.findings(), missing)
        # The backup job's copy is the namespace that job writes.
        fixture.rebuild("demo-copies")
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "platform-backup", "demo"))
        by_storage = DEMO_PLATFORM.replace('binding = "BACKUPS"', 'job = "platform-backup"').replace(DEMO_DATA, "")
        fixture.demo(
            platform=by_storage.replace('namespace = "demo-copies"', 'by = "storage"') + "[platform.vps]\n",
            bindings="",
        )
        fixture.storage(
            callers={"private-backup": "private-backup-copies"},
            signals=DRILL_CARDS + card("vps_copy_stale"),
        )
        self.assertEqual(fixture.findings(), missing)
        # Another app of the same job has its file; this one has none.
        fixture.rebuild("vps-copies", name="other")
        self.assertEqual(fixture.findings(), missing)
        fixture.rebuild("vps-copies")
        self.assertEqual(fixture.findings(), [])

    def test_a_self_drill_run_by_a_cronjob(self):
        fixture = Fixture(self)
        on_vps = STORAGE_PLATFORM + "[platform.vps]\n"
        platform = on_vps.replace('by = "self"', 'by = "self"\njob = "storage-drill"')
        fixture.storage(platform=platform, signals="")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "storage", "restore_drill")])
        fixture.write("platform/k3s/demo.yaml", workload("CronJob", "storage-drill", "storage"))
        self.assertEqual(fixture.findings(), [])
        fixture.storage(platform=on_vps, signals=DRILL_CARDS)
        self.assertEqual(fixture.findings(), [("PLATFORM_UNOWNED", "", "backup")])

    def test_a_backup_its_own_process_writes_reports_staleness(self):
        fixture = Fixture(self)
        platform = DEMO_PLATFORM.replace('binding = "BACKUPS"', 'process = "checkpoint"')
        platform = platform.replace("r2:BACKUPS", "r2:ARCHIVE")
        fixture.demo(platform=platform, bindings=DEMO_BINDINGS.replace("BACKUPS", "ARCHIVE"))
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "backup")])
        fixture.demo(
            platform=platform, bindings=DEMO_BINDINGS.replace("BACKUPS", "ARCHIVE"), signals=card("backup_stale")
        )
        self.assertEqual(fixture.findings(), [])

    def test_shared_rules_for_another_repositorys_apps(self):
        """The private repository loads its own app.toml files and runs the same declaration and ownership rules; a
        cover may name a public app."""
        fixture = Fixture(self)
        public = catalog.load_catalog(fixture.root).platform
        raw = catalog.tomllib.loads(
            'target = "cloudflare"\n'
            + DEMO_PLATFORM.replace('by = "storage"', 'by = "self"\njob = "other-drill"').replace(
                "[platform.switcher]\norder = 1\n",
                '[platform.switcher]\nopt_out = "third_party_ui"\nnote = "第三方界面"\n',
            )
            + store("volume:other-data", kind="table")
        )
        other = catalog.platform_block(raw, "other")
        platforms = {**public, "other": other}
        self.assertEqual(
            completeness.declaration_findings("other", other, "other/app.toml", fixture.root / "handoff", platforms), []
        )
        missing = catalog.platform_block(
            {"target": "cloudflare", "platform": {"profile": "service", "state": "stateful"}}, "other"
        )
        self.assertEqual(
            [
                (f.code, f.capability)
                for f in completeness.declaration_findings(
                    "other", missing, "other/app.toml", fixture.root / "handoff", platforms
                )
            ],
            [
                ("PLATFORM_CAPABILITY_MISSING", "backup"),
                ("PLATFORM_CAPABILITY_MISSING", "second_copy"),
                ("PLATFORM_CAPABILITY_MISSING", "restore_drill"),
            ],
        )
        fixture.write(
            "other/k3s/jobs.yaml",
            "kind: CronJob\nmetadata:\n  name: other-drill\n---\nkind: CronJob\nmetadata:\n  name: other-snapshot\n"
            "---\nkind: PersistentVolumeClaim\nmetadata:\n  name: other-data\n",
        )
        objects = completeness.manifest_objects([fixture.root / "other/k3s/jobs.yaml"])
        cronjobs = {o["name"]: o for o in objects if o["kind"] == "CronJob"}
        volumes = {o["name"] for o in objects if o["kind"] == "PersistentVolumeClaim"}
        self.assertEqual(completeness.job_findings("other", other, cronjobs, volumes, "other/k3s"), [])
        self.assertEqual(
            [
                (f.code, f.capability)
                for f in completeness.ownership_findings(cronjobs, volumes, {"other": other}, "other/k3s")
            ],
            [("PLATFORM_UNOWNED", "backup")],
        )

    def test_private_workloads_under_the_same_rules(self):
        """The workload rule for a private checkout: the same labels, each naming the application that holds it."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        fixture.write(
            "private/alpha/app.toml",
            'target = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n'
            'note = "合成"\n[platform.vps]\n[platform.polls]\nalpha-sync = "漏一次由下一次补上"\n',
        )
        fixture.write(
            "private/alpha/k3s/kustomization.yaml",
            "labels:\n  - pairs:\n      app.kubernetes.io/part-of: alpha\nresources:\n  - jobs.yaml\n",
        )
        fixture.write("private/alpha/k3s/jobs.yaml", workload("CronJob", "alpha-sync", None))
        public = catalog.load_catalog(fixture.root).platform

        def findings(taken: frozenset[str] = frozenset()) -> list[tuple[str, str, str]]:
            return [(f.code, f.app, f.capability) for f in completeness.private_check(private, public, taken)]

        self.assertEqual(findings(), [])
        self.assertEqual(findings(frozenset({"alpha-sync"})), [("PLATFORM_WORKLOAD_DUPLICATE", "alpha", "vps")])
        beta = 'target = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n'
        fixture.write("private/beta/app.toml", beta)
        fixture.write("private/beta/k3s/run.yaml", workload("CronJob", "beta-sync", "alpha"))
        self.assertEqual(findings(), [("PLATFORM_WORKLOAD_UNOWNED", "beta", "vps")])
        fixture.write("private/beta/app.toml", beta + '[platform.polls]\nbeta-sync = "漏一次由下一次补上"\n')
        fixture.write("private/beta/k3s/run.yaml", workload("CronJob", "beta-sync", "beta"))
        self.assertEqual(findings(), [("PLATFORM_WORKLOAD_UNOWNED", "beta", "vps")])
        fixture.write("private/beta/k3s/run.yaml", workload("CronJob", "beta-sync", "beta", pods=""))
        self.assertEqual(
            findings(), [("PLATFORM_WORKLOAD_UNLABELLED", "beta", "vps"), ("PLATFORM_WORKLOAD_UNOWNED", "beta", "vps")]
        )

    def test_a_private_clock_is_the_look_of_a_job_or_a_named_poll(self):
        """Each Worker cron and CronJob of a private app, but a suspended one, which a release or a person starts."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        public = catalog.load_catalog(fixture.root).platform
        app_toml = 'target = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n[platform.vps]\n'
        named = '[platform.polls]\n"*/5 * * * *" = "漏一次由下一次补上"\nalpha-sweep = "漏一次由下一次补上"\n'
        cron = '[triggers]\ncrons = ["*/5 * * * *"]\n'
        sweep = workload("CronJob", "alpha-sweep", "alpha")

        def clocks(polls: str, crons: str, jobs: str) -> int:
            fixture.write("private/alpha/app.toml", app_toml + polls)
            fixture.write("private/alpha/wrangler.toml", f'name = "alpha"\n{crons}')
            fixture.write("private/alpha/k3s/jobs.yaml", jobs)
            return sum(found.code == "PLATFORM_CLOCK" for found in completeness.private_check(private, public))

        self.assertEqual(clocks("", cron, sweep), 2)
        self.assertEqual(clocks(named, cron, sweep), 0)
        self.assertEqual(clocks(named, "", ""), 2)  # named, and gone
        self.assertEqual(clocks("", "", sweep.replace("spec:\n", "spec:\n  suspend: true\n", 1)), 0)

    def test_the_cards_of_private_apps_under_the_same_rules(self):
        fixture = Fixture(self)
        private = fixture.root / "private"
        public = catalog.load_catalog(fixture.root)

        def findings() -> list[tuple[str, str]]:
            return [(f.code, f.app) for f in completeness.private_signal_findings(public, private)]

        needs = '[[dependencies]]\nid = "engine"\napp = "external"\n'
        fixture.write("private/alpha/app.toml", needs)
        self.assertEqual(findings(), [])
        test = "alpha/tests/test_status.py"
        proved = f'test = "{test}"\ndependencies = ["alpha/engine"]\n'
        fixture.write("private/alpha/app.toml", needs + card("engine_silent", extra=""))
        self.assertEqual(
            findings(), [("PLATFORM_SIGNAL_DEPENDENCY", "alpha"), ("PLATFORM_SIGNAL_UNPROVEN", "alpha-ops")]
        )
        fixture.write("private/ops/signal_baseline.json", signals.baseline_text(["alpha-ops/engine_silent"]))
        fixture.write("private/alpha/app.toml", needs + card("engine_silent", extra=proved))
        self.assertEqual(findings(), [("PLATFORM_SIGNAL_BASELINE", "alpha-ops"), ("PLATFORM_SIGNAL_TEST", "alpha-ops")])
        fixture.write(f"private/{test}", "engine_silent")
        with contextlib.redirect_stdout(io.StringIO()):
            completeness.main(["--root", str(fixture.root), "--private", str(private), "--write-baseline"])
        self.assertEqual(findings(), [])

    def test_private_checkout_under_the_same_rules(self):
        """A synthetic private checkout: each directory with an app.toml is an application; its files are the evidence,
        and a Worker config or workload outside any application is a finding. The CLI prints codes only."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        app_toml = (
            'domain = "money"\ntarget = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateful"\n'
            '[platform.backup]\njob = "alpha-snapshot"\n[platform.second_copy]\nnamespace = "private-backup-copies"\n'
            '[platform.restore_drill]\nby = "self"\njob = "alpha-drill"\n'
            '[platform.switcher]\norder = 1\n[platform.polls]\nalpha-snapshot = "合成"\nalpha-drill = "合成"\n'
            + store("volume:alpha-data", "irreplaceable")
            + store("volume:alpha-state", "irreplaceable", name="状态")
            + store("r2:BACKUPS", name="备份")
        )
        fixture.write("private/alpha/app.toml", app_toml)
        fixture.write(
            "private/alpha/gateway/wrangler.toml",
            'name = "alpha"\n[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "b"\n'
            '[[services]]\nbinding = "BACKUP_COPIES"\nservice = "storage"\nentrypoint = "BackupObjects"\n'
            'props = { app = "private-backup", namespace = "private-backup-copies" }\n',
        )
        # The directory's kustomization names the app; each job carries its own alias.
        fixture.write(
            "private/alpha/k3s/kustomization.yaml",
            "namespace: alpha\nlabels:\n  - pairs:\n      app.kubernetes.io/part-of: alpha\n"
            "resources:\n  - jobs.yaml\n",
        )
        fixture.write(
            "private/alpha/k3s/jobs.yaml",
            workload("CronJob", "alpha-snapshot", None)
            + "---\n"
            + workload("CronJob", "alpha-drill", None)
            + "---\nkind: PersistentVolumeClaim\nmetadata:\n  name: alpha-data\n",
        )
        fixture.write(
            "private/alpha/deploy/install.py",
            'resource(\n    "PersistentVolumeClaim",\n    "alpha-state",\n)\n'
            '{"kind": "PersistentVolumeClaim", "metadata": {}}\n',
        )
        fixture.write(
            "private/alpha/deploy/tests/test_install.py", 'resource("PersistentVolumeClaim", "fixture-only")\n'
        )
        fixture.write(
            "private/alpha/web/App.tsx",
            "const A = { id: 'alpha', group: 'money' };\nmountAppSwitcher(slot, { current: A.id, extra: [A] });\n",
        )
        public = catalog.load_catalog(fixture.root).platform

        def findings() -> list[tuple[str, str, str]]:
            return [(f.code, f.app, f.capability) for f in completeness.private_check(private, public)]

        self.assertEqual(findings(), [])
        fixture.write("private/beta/wrangler.toml", 'name = "beta"\n')
        fixture.write("private/beta/k3s/run.yaml", workload("CronJob", "beta-backup", "beta"))
        self.assertEqual(
            findings(), [("PLATFORM_UNOWNED", "", ""), ("PLATFORM_UNOWNED", "", ""), ("PLATFORM_UNOWNED", "", "backup")]
        )
        fixture.write(
            "private/beta/app.toml", 'target = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n'
        )
        # beta declares nothing on the VPS, so its job belongs to no app there either, and no clock of its is named.
        self.assertEqual(
            findings(),
            [
                ("PLATFORM_CLOCK", "beta", "jobs"),
                ("PLATFORM_UNOWNED", "", "backup"),
                ("PLATFORM_WORKLOAD_UNOWNED", "beta", "vps"),
            ],
        )
        (private / "beta/k3s/run.yaml").unlink()
        self.assertEqual(findings(), [])
        fixture.write(
            "private/alpha/app.toml",
            app_toml.replace(store("volume:alpha-state", "irreplaceable", name="状态"), "")
            .replace('domain = "money"', 'domain = "work"')
            .replace('job = "alpha-drill"', 'job = "alpha-check"'),
        )
        self.assertEqual(
            findings(),
            [
                ("PLATFORM_DATA_MISSING", "alpha", "data"),
                ("PLATFORM_EVIDENCE_MISSING", "alpha", "restore_drill"),
                ("PLATFORM_EVIDENCE_MISSING", "alpha", "switcher"),
                ("PLATFORM_UNOWNED", "", "backup"),
                ("PLATFORM_UNOWNED", "", "vps"),
            ],
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(completeness.main(["--root", str(fixture.root), "--private", str(private)]), 1)
        self.assertNotIn("alpha", output.getvalue())
        self.assertIn("::error::PRIVATE_PLATFORM_INCOMPLETE", output.getvalue())
        fixture.write("private/alpha/app.toml", app_toml.replace('profile = "owner-app"', 'profile = "nobody"'))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(completeness.main(["--root", str(fixture.root), "--private", str(private)]), 1)
        self.assertEqual(output.getvalue(), "::error::PRIVATE_PLATFORM_INVALID\n")

    def test_private_switcher_places_by_order(self):
        """Home's private catalogue gets each private app's switcher place, naming its own page entry."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        base = 'target = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateless"\n'
        fixture.write("private/alpha/app.toml", base + "[platform.switcher]\norder = 2\n")
        fixture.write("private/beta/app.toml", base + "[platform.switcher]\norder = 1\n")
        fixture.write(
            "private/gamma/app.toml", base + '[platform.switcher]\nopt_out = "third_party_ui"\nnote = "自带界面"\n'
        )
        entries = [
            {"id": "alpha", "group": "apps", "url": "https://alpha.example/"},
            {"id": "alpha-ops", "group": "services", "url": "https://alpha.example/"},
            {"id": "beta-ui", "group": "hidden", "url": "https://beta.example/"},
            {"id": "beta-ops", "group": "services", "url": "https://beta.example/"},
            {"id": "gamma", "group": "apps", "url": "https://gamma.example/"},
        ]
        self.assertEqual(
            completeness.private_switcher(private, entries),
            [
                {"entry": "beta-ui", "order": 1},
                {"entry": "alpha", "order": 2},
            ],
        )
        # Without its apps entry, alpha's one linked service entry is its page; with a second one, it has none.
        self.assertEqual(completeness.private_switcher(private, entries[1:])[1]["entry"], "alpha-ops")
        with self.assertRaises(catalog.CatalogError):
            completeness.private_switcher(private, [{**entries[1], "id": "alpha-jobs"}, *entries[1:]])

    def test_private_domains_name_the_one_app_that_owns_each_entry(self):
        """Home's private catalogue gets each entry's domain, its app's; an entry no app owns is refused unnamed."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        fixture.write("private/alpha/app.toml", 'domain = "money"\n')
        fixture.write("private/nested/beta/app.toml", 'domain = "info"\n')
        entries = [{"id": "beta-ops"}, {"id": "alpha"}, {"id": "alpha-ops"}]
        self.assertEqual(
            completeness.private_domains(private, entries), {"beta-ops": "info", "alpha": "money", "alpha-ops": "money"}
        )
        with self.assertRaises(catalog.CatalogError) as refused:
            completeness.private_domains(private, [{"id": "gamma"}])
        self.assertNotIn("gamma", str(refused.exception))
        fixture.write("private/alpha/app.toml", 'target = "cloudflare"\n')
        with self.assertRaises(catalog.CatalogError):
            completeness.private_domains(private, entries)

    def test_private_fix_roots_name_each_entry_s_app_directory(self):
        """Home's private catalogue gets each entry's app directory, as the parent sees it, for the fix scope."""
        fixture = Fixture(self)
        private = fixture.root / "private"
        base = 'target = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateless"\n'
        fixture.write("private/alpha/app.toml", base)
        fixture.write("private/nested/beta/app.toml", base)
        entries = [{"id": "beta-ops"}, {"id": "alpha"}, {"id": "alpha-ops"}, {"id": "other"}]
        self.assertEqual(
            completeness.private_fix_roots(private, entries),
            [
                {"entry": "alpha", "root": "private/alpha"},
                {"entry": "alpha-ops", "root": "private/alpha"},
                {"entry": "beta-ops", "root": "private/nested/beta"},
            ],
        )

    def test_held_credential_already_a_worker_secret(self):
        fixture = Fixture(self)
        fixture.demo(
            platform=DEMO_PLATFORM
            + '[[platform.held_credentials]]\nname = "api_key"\nheld_in = "external"\nvault = true\n'
        )
        text = (
            (fixture.root / "demo/app.toml")
            .read_text()
            .replace("position = 1\n[[entries]]", 'position = 1\nmanual_secrets = ["API_KEY"]\n[[entries]]', 1)
        )
        fixture.write("demo/app.toml", text)
        self.assertEqual(fixture.findings(), [("PLATFORM_CREDENTIAL_DUPLICATE", "demo", "held_credentials")])


class DataStoreTests(unittest.TestCase):
    """`[[platform.data]]` against what the app's files configure."""

    D1 = '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo"\n'

    def test_each_kind_of_store_without_its_declaration(self):
        fixture = Fixture(self)
        fixture.demo(
            bindings=DEMO_BINDINGS
            + self.D1
            + '[[r2_buckets]]\nbinding = "PAGES"\nbucket_name = "demo-pages"\n'
            + '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Kept", "Dropped", "Old"]\n'
            + '[[migrations]]\ntag = "v2"\ndeleted_classes = ["Dropped"]\n'
            + 'renamed_classes = [{ from = "Old", to = "New" }]\n'
        )
        hints = [f.hint for f in completeness.check(catalog.load_catalog(fixture.root))]
        self.assertEqual(fixture.findings(), [("PLATFORM_DATA_MISSING", "demo", "data")] * 4)
        for where in ("d1:DB", "r2:PAGES", "do:Kept", "do:New"):
            self.assertTrue(any(f'where = "{where}"' in hint for hint in hints), where)
        fixture.demo(
            platform=DEMO_PLATFORM
            + store("d1:DB", "irreplaceable", "主库", "table")
            + store("r2:PAGES", "expires", "页面", size="0.5")
            + store("do:Kept", name="甲", kind="table")
            + store("do:New", name="乙", kind="table"),
            bindings=(fixture.root / "demo/wrangler.toml").read_text().split("PUBLIC_HOST", 1)[1].split("\n", 1)[1],
        )
        self.assertEqual(fixture.findings(), [])

    def test_a_class_bound_from_another_worker_is_that_workers(self):
        fixture = Fixture(self)
        fixture.demo(
            bindings=DEMO_BINDINGS
            + '[[durable_objects.bindings]]\nname = "OTHER"\nclass_name = "Theirs"\nscript_name = "storage"\n'
        )
        self.assertEqual(fixture.findings(), [])

    def test_a_declared_store_nothing_configures(self):
        fixture = Fixture(self)
        fixture.demo(platform=DEMO_PLATFORM + store("d1:DB", kind="table"))
        self.assertEqual(fixture.findings(), [("PLATFORM_DATA_UNKNOWN", "demo", "data")])

    def test_two_bindings_of_one_bucket_are_one_store(self):
        fixture = Fixture(self)
        again = '[[r2_buckets]]\nbinding = "SAME"\nbucket_name = "demo-backups"\n'
        fixture.demo(bindings=DEMO_BINDINGS + again)
        self.assertEqual(fixture.findings(), [])
        fixture.demo(platform=DEMO_PLATFORM + store("r2:SAME"), bindings=DEMO_BINDINGS + again)
        self.assertEqual(fixture.findings(), [("PLATFORM_DATA_DUPLICATE", "demo", "data")])

    def test_a_bucket_of_two_apps(self):
        fixture = Fixture(self)
        fixture.demo(bindings=DEMO_BINDINGS.replace("demo-backups", "storage-backups"))
        self.assertEqual(fixture.findings(), [("PLATFORM_DATA_DUPLICATE", "", "data")])

    def test_an_irreplaceable_store_without_a_backup(self):
        fixture = Fixture(self)
        fixture.storage(callers={"private-backup": "private-backup-copies"})
        platform = (
            '[platform]\nprofile = "owner-app"\nstate = "stateless"\nnote = "只是缓存"\n'
            + store("d1:DB", "irreplaceable", kind="table")
            + "[platform.switcher]\norder = 1\n"
        )
        fixture.demo(platform=platform, bindings=self.D1)
        self.assertEqual(fixture.findings(), [("PLATFORM_DATA_UNPROTECTED", "demo", "data")])
        fixture.demo(platform=platform.replace("irreplaceable", "expires"), bindings=self.D1)
        self.assertEqual(fixture.findings(), [])

    def test_volume_stores_are_the_apps_claims(self):
        fixture = Fixture(self)
        claim = "kind: PersistentVolumeClaim\nmetadata:\n  name: demo-data\n"
        fixture.write("platform/k3s/demo.yaml", claim)
        self.assertEqual(fixture.findings(), [("PLATFORM_UNOWNED", "", "vps")])
        fixture.demo(platform=DEMO_PLATFORM + store("volume:demo-data", "irreplaceable", kind="table"))
        self.assertEqual(fixture.findings(), [])
        block = catalog.load_catalog(fixture.root).platform["demo"]
        self.assertEqual(block["vps"], {"namespace": None, "volumes": ["demo-data"]})
        fixture.write("platform/k3s/demo.yaml", "")
        self.assertEqual(fixture.findings(), [("PLATFORM_EVIDENCE_MISSING", "demo", "vps")])

    def test_a_private_app_declares_every_store(self):
        fixture = Fixture(self)
        private = fixture.root / "private"
        base = 'target = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\nnote = "合成"\n'
        fixture.write("private/alpha/app.toml", base)
        fixture.write(
            "private/alpha/wrangler.toml",
            'name = "alpha"\n' + self.D1 + '[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "alpha-files"\n',
        )
        public = catalog.load_catalog(fixture.root).platform

        def findings() -> list[tuple[str, str, str]]:
            return [(f.code, f.app, f.capability) for f in completeness.private_check(private, public)]

        self.assertEqual(findings(), [("PLATFORM_DATA_MISSING", "alpha", "data")] * 2)
        fixture.write("private/alpha/app.toml", base + store("d1:DB", kind="table"))
        self.assertEqual(findings(), [("PLATFORM_DATA_MISSING", "alpha", "data")])
        fixture.write("private/alpha/app.toml", base + store("d1:DB", kind="table") + store("r2:FILES", name="文件"))
        self.assertEqual(findings(), [])

    def test_the_overview_names_the_resource_behind_each_store(self):
        table = catalog.data_table_region(catalog.load_catalog(Fixture(self).root))
        self.assertIn("| `demo` | 演示备份 | R2 `demo-backups` | rebuildable | 1 GB |", table)
        self.assertTrue(table.endswith("Declared sizes by type of store: R2 2 GB in 2."))

    def test_the_overview_has_every_public_store(self):
        loaded = catalog.load_catalog()
        rows = catalog.data_table_region(loaded).splitlines()[2:-2]
        declared = sum(len(block["data"]) for block in loaded.platform.values() if block["data"])
        self.assertEqual(len(rows), declared)
        self.assertIn("| `tasks` | Tasks 任务库 | D1 `tasks` | irreplaceable | 1 GB |", rows)
        self.assertIn("| `todofy` | todofy 调度状态 | Durable Object `TodofyCore` | rebuildable | 0.1 GB |", rows)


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
        self.refused(
            base + '[platform.backup]\nopt_out = "third_party_ui"\nnote = "第三方"\n', "demo.platform.backup opt_out"
        )
        self.refused(
            base + '[platform.backup]\nopt_out = "pending"\nhandoff = "x"\nnote = "no chinese"\n',
            "demo.platform.backup note",
        )
        self.refused(base + '[platform.second_copy]\nnamespace = "demo"\n', "demo.platform.second_copy namespace")
        self.refused(
            base + '[platform.second_copy]\nnamespace = "demo-copies"\nby = "storage"\n',
            "demo.platform.second_copy form",
        )
        self.refused(base + '[platform.second_copy]\nby = "self"\n', "demo.platform.second_copy by")
        self.refused(base + '[platform.restore_drill]\nby = "nobody"\n', "demo.platform.restore_drill by")
        self.refused(base + "[platform.switcher]\nplace = 1\norder = 1\n", "demo.platform.switcher")
        self.refused(base + "[platform.switcher]\norder = 0\n", "demo.platform.switcher order")
        self.refused(base + '[platform.switcher]\norder = 1\nmore = "yes"\n', "demo.platform.switcher more")
        self.refused(base + '[platform.vps]\nnamespace = "Bad"\n', "demo.platform.vps namespace")
        self.refused(base + store("volume:a") + '[platform.vps]\nvolumes = ["a"]\n', "demo.platform.vps")
        self.refused(base + "[platform.data]\nx = 1\n", "demo.platform.data")
        for bad in ("BACKUPS", "r2:", "r2:lower", "kv:NAME", "do:lower", "volume:Upper", "d1:DB/x"):
            self.refused(base + store(bad), "demo.platform.data where")
        self.refused(base + store("d1:DB"), "demo.platform.data kind")
        self.refused(base + store("r2:FILES", kind="table"), "demo.platform.data kind")
        self.refused(base + store("r2:FILES", loss="lost"), "demo.platform.data loss")
        self.refused(base + store("r2:FILES", name="english only"), "demo.platform.data name")
        self.refused(base + store("r2:FILES", name="长" * 25), "demo.platform.data name")
        for size in ("0", "-1", "true", '"1"', "nan", "inf", "1001"):
            self.refused(base + store("r2:FILES", size=size), "demo.platform.data max_gb")
        self.refused(base + store("d1:DB", kind="table", size="11"), "demo.platform.data max_gb")
        self.refused(base + store("r2:A") + store("r2:A", name="另一份"), "demo.platform.data where")
        self.refused(base + store("r2:A") + store("r2:B"), "demo.platform.data name")
        self.refused(
            base + '[platform.restore_drill]\nby = "storage"\njob = "demo-drill"\n', "demo.platform.restore_drill job"
        )
        self.refused(
            base + '[platform.restore_drill]\nby = "self"\njob = "Demo Drill"\n', "demo.platform.restore_drill job"
        )
        self.refused(
            base + '[[platform.held_credentials]]\nname = "x"\nheld_in = "do_state"\nvault = false\n',
            "demo.platform.held_credentials note",
        )
        self.refused(
            base + '[[platform.held_credentials]]\nname = "x"\nheld_in = "drawer"\nvault = true\n',
            "demo.platform.held_credentials held_in",
        )
        self.refused(base + "extra = 1\n", "demo.platform")

    def test_two_apps_in_one_switcher_place(self):
        fixture = Fixture(self)
        fixture.storage(domain="work")
        with self.assertRaisesRegex(catalog.CatalogError, "switcher order"):
            catalog.load_catalog(fixture.root)

    def test_generated_switcher_rows_and_storage_callers(self):
        fixture = Fixture(self)
        loaded = catalog.load_catalog(fixture.root)
        self.assertEqual(
            catalog.switcher_region(loaded).splitlines(),
            [
                (
                    "  { id: 'demo', name: 'Demo', group: 'work', icon: 'mail', hue: 'blue', host: 'demo', path: '/', "
                    "order: 1 },"
                ),
                (
                    "  { id: 'storage', name: 'Demo', group: 'platform', icon: 'mail', hue: 'blue', host: 'storage', "
                    "path: '/', order: 1 },"
                ),
            ],
        )
        # The private pairs stay as the file holds them; the public ones follow the declarations.
        self.assertEqual(
            catalog.second_copy_callers_region(loaded),
            'BACKUP_OBJECT_CALLERS = \'{"demo":"demo-copies","private-backup":"private-backup-copies"}\'',
        )
        fixture.storage(callers={"private-backup": "private-backup-copies", "stale": "stale-copies"})
        self.assertEqual(
            catalog.second_copy_callers_region(catalog.load_catalog(fixture.root)),
            'BACKUP_OBJECT_CALLERS = \'{"demo":"demo-copies","private-backup":"private-backup-copies"}\'',
        )

    def test_normalized_block(self):
        fixture = Fixture(self)
        loaded = catalog.load_catalog(fixture.root)
        self.assertEqual(
            loaded.platform["demo"],
            {
                "profile": "owner-app",
                "state": "stateful",
                "note": None,
                "data": [
                    {"name": "演示备份", "kind": "files", "where": "r2:BACKUPS", "loss": "rebuildable", "max_gb": 1}
                ],
                "vps": None,
                "cloudflare_only": {},
                "polls": {},
                "held_credentials": [],
                "capabilities": {
                    "backup": {"opt_out": None, "form": "binding", "name": "BACKUPS", "every_hours": None},
                    "second_copy": {"opt_out": None, "namespace": "demo-copies", "by": None},
                    "restore_drill": {"opt_out": None, "by": "storage", "job": None},
                    "switcher": {"opt_out": None, "order": 1, "more": False},
                },
            },
        )


if __name__ == "__main__":
    unittest.main()
