"""The signal cards: how an app's, its plugins' and Home's own cards come together, each refused shape, what the
repository's checks ask of them, and the files written from them."""

import json
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import signals

NOW = 'loss = "now"\nloss_text = "收不到新邮件"\nrepair = "claude"\n'
QUIET = 'loss = "nothing"\nrepair = "self"\n'
AGAIN = 'proof_hours = 48\nfails_again = ["count"]\n'
COPY = """id = "copy"
[[signals]]
code = "copy_failed"
name = "复制失败"
loss = "later"
loss_text = "多一份的备份没有更新"
repair = "op"
op = "backup_now"
wait_minutes = 60
[[signals]]
code = "copy_held"
extra = true
name = "复制暂停"
loss = "nothing"
repair = "self"
"""


def app(
    name: str, *rows: str, plugins: tuple[str, ...] = (), ops: tuple[str, ...] = (), status: str = "ops_v1"
) -> dict:
    """A manifest as catalog.load_catalog holds it, cut to what the cards are read from. Each row is a card's text."""
    text = "".join(f"[[signals]]\n{row}\n" for row in rows)
    text += "".join(f'[[operations]]\nid = "{op}"\ntier = "T1"\n' for op in ops)
    text += "[plugins]\n" + "".join(f"{plugin} = {{}}\n" for plugin in plugins)
    return {"entries": [{"id": name, "status": {"type": status}}], **tomllib.loads(text)}


def row(code: str, rest: str = NOW, name: str = "演示错误") -> str:
    return f'code = "{code}"\nname = "{name}"\n{rest}'


class Case(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.write("packages/copy-kit/plugin.toml", COPY)

    def write(self, relative: str, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def load(self, **apps: dict) -> signals.Signals:
        return signals.load(self.root, apps)

    def refused(self, message: str, **apps: dict) -> None:
        with self.assertRaisesRegex(signals.SignalError, message):
            self.load(**apps)


class CardTests(Case):
    def test_an_app_has_its_own_cards_and_its_plugins(self):
        found = self.load(mail=app("mail", row("stuck"), plugins=("copy",), ops=("backup_now",)))
        self.assertEqual([card.key for card in found.of("mail")], ["mail/copy_failed", "mail/stuck"])
        copied = found.find("mail", "copy_failed")
        self.assertEqual((copied.repair, copied.op, copied.wait_minutes), ("op", "backup_now", 60))
        self.assertEqual(found.find("mail", "stuck").wait_minutes, signals.WAIT_DEFAULT)
        self.assertIsNone(found.find("mail", "gone"))

    def test_a_shared_operation_an_app_lacks_leaves_the_repair_to_the_run(self):
        found = self.load(mail=app("mail", plugins=("copy",)))
        card = found.find("mail", "copy_failed")
        self.assertEqual((card.repair, card.op), ("claude", None))

    def test_an_app_takes_an_extra_card_and_changes_what_differs(self):
        mine = 'code = "copy_failed"\nfrom = "copy"\nrepair = "owner"\nowner_step = "点一次重新连接"\n'
        found = self.load(mail=app("mail", mine, 'code = "copy_held"\nfrom = "copy"\n', plugins=("copy",)))
        changed = found.find("mail", "copy_failed")
        self.assertEqual((changed.name, changed.repair, changed.op), ("复制失败", "owner", None))
        self.assertEqual(found.find("mail", "copy_held").name, "复制暂停")
        # A plugin's own card, written again without `from`, would hide the shared one.
        self.refused("say from", mail=app("mail", row("copy_failed"), plugins=("copy",)))
        self.refused("no such card there", mail=app("mail", 'code = "other"\nfrom = "copy"\n'))

    def test_one_row_for_several_codes_fills_each_name(self):
        states = 'codes = { ssh_failed = "ssh 失败", ssh_missing = "ssh 缺失" }\nname = "系统服务 {}"\n'
        found = self.load(fleet=app("fleet", states + NOW))
        self.assertEqual([card.name for card in found.of("fleet")], ["系统服务 ssh 失败", "系统服务 ssh 缺失"])

    def test_homes_cards_are_for_itself_the_account_and_any_app(self):
        anywhere = 'source = "*"\n' + row("app_down")
        found = self.load(
            dashboard=app("home", row("tick_stale"), anywhere, status="self"),
            mail=app("mail", row("stuck", NOW + 'caused_by = [{ code = "app_down" }]\n')),
        )
        self.assertEqual(found.find("mail", "app_down").source, "*")
        self.assertEqual([card.key for card in found.of("dashboard")], ["dashboard/tick_stale"])
        # Of a card about any app a cause is that app's own code; only Home may write one.
        self.assertEqual([card.key for card in found.causes("*", "stuck")], ["mail/stuck"])
        self.refused("source", mail=app("mail", anywhere))

    def test_an_app_without_errors_says_why(self):
        quiet = {**app("ui"), "signals_none": "只是展示页，没有可报的错"}
        self.assertEqual(self.load(ui=quiet).none, {"ui": "只是展示页，没有可报的错"})
        self.refused("no card", ui=app("ui"))
        self.refused("cards beside signals_none", ui={**app("ui", row("stuck")), "signals_none": "没有可报的错"})
        self.refused(
            "its plugins have cards: copy", ui={**app("ui", plugins=("copy",)), "signals_none": "没有可报的错"}
        )

    def test_a_card_needs_a_status_that_can_carry_its_error(self):
        for status in ("none", "public_http"):
            with self.subTest(status):
                self.refused(f'a status of type "{status}"', shelf=app("shelf", row("stuck"), status=status))
        quiet = {**app("shelf", status="none"), "signals_none": "没有自己的状态入口"}
        self.assertEqual(self.load(shelf=quiet).none, {"shelf": "没有自己的状态入口"})
        # One whose entrypoint Home binds later already has its status.
        early = app("shelf", row("stuck"), status="none")
        early["entries"][0]["status"]["reason"] = "binding_pending"
        self.assertEqual([card.key for card in self.load(shelf=early).of("shelf")], ["shelf/stuck"])

    def test_every_plugin_has_its_file(self):
        self.refused("plugins without a plugin.toml: jobs", mail=app("mail", row("stuck"), plugins=("jobs",)))
        self.write("tools/empty/plugin.toml", 'id = "empty"\n')
        self.refused("cards, or signals_none", mail=app("mail", row("stuck")))

    def test_a_plugins_cards_are_whole_before_any_app_takes_them(self):
        for message, change in (("extra", ("extra = true", 'extra = "true"')), ("loss", ('"nothing"', '"bad"'))):
            with self.subTest(message):
                self.write("packages/copy-kit/plugin.toml", COPY.replace(*change))
                self.refused(message, mail=app("mail", row("stuck")))

    def test_a_shared_operation_is_one_that_some_app_has(self):
        with_op = app("mail", plugins=("copy",), ops=("backup_now",))
        self.assertEqual(signals.idle_operations(self.root, {"mail": with_op, "ui": app("ui")}), [])
        self.assertEqual(
            signals.idle_operations(self.root, {"ui": app("ui", plugins=("copy",))}), [("copy", "copy_failed")]
        )

    def test_refused_cards(self):
        owner = 'loss = "now"\nloss_text = "收不到新邮件"\nrepair = "owner"\n'
        for name, message, text in (
            ("loss", "loss", row("stuck", 'loss = "bad"\nrepair = "self"\n')),
            ("something lost without its words", "loss_text", row("stuck", 'loss = "now"\nrepair = "claude"\n')),
            ("words for nothing lost", "loss_text", row("stuck", QUIET + 'loss_text = "没有"\n')),
            ("a repair of nothing", "nothing is lost", row("stuck", 'loss = "nothing"\nrepair = "claude"\n')),
            ("an operation without its name", r"\.op", row("stuck", NOW.replace("claude", "op"))),
            (
                "an operation that is not there",
                "no T1 operation",
                row("stuck", NOW.replace("claude", "op") + 'op = "go"\n'),
            ),
            ("the owner without a step", "owner_step", row("stuck", owner)),
            ("a step for nobody", "owner_step", row("stuck", NOW + 'owner_step = "点一下"\n')),
            ("a wait for nobody", "wait_minutes", row("stuck", QUIET + "wait_minutes = 5\n")),
            ("too long a wait", "wait_minutes", row("stuck", NOW + "wait_minutes = 100000000\n")),
            ("a proof time alone", "proof_hours", row("stuck", NOW + "proof_hours = 48\n")),
            ("a new failure's metrics alone", "proof_hours", row("stuck", NOW + 'fails_again = ["count"]\n')),
            ("no proof time", "proof_hours", row("stuck", NOW + AGAIN.replace("48", "0"))),
            ("too long a proof time", "proof_hours", row("stuck", NOW + AGAIN.replace("48", "961"))),
            ("a proof time of true", "proof_hours", row("stuck", NOW + AGAIN.replace("48", "true"))),
            ("a metric that is none", "fails_again", row("stuck", NOW + AGAIN.replace("count", "Count"))),
            ("a repair nobody makes", "proof_hours", row("stuck", QUIET + AGAIN)),
            ("a held fault", "held", row("stuck", NOW + "held = true\n")),
            ("a name without Chinese", r"\.name", row("stuck", name="Stuck")),
            ("an address in a name", r"\.name", row("stuck", name="连不上 10.0.0.1")),
            ("a code", r"\.code", row("Stuck")),
            ("an unknown field", "unknown fields", row("stuck", NOW + 'severity = "critical"\n')),
            ("a cause without a card", "no card mail/gone", row("stuck", NOW + 'caused_by = [{ code = "gone" }]\n')),
            ("a cause of itself", "a circle", row("stuck", NOW + 'caused_by = [{ code = "stuck" }]\n')),
            ("a test of another kind", r"\.test", row("stuck", NOW + 'test = "mail/worker/test/api.test.ts"\n')),
        ):
            with self.subTest(name):
                self.refused(message, mail=app("mail", text))
        self.refused("twice", mail=app("mail", row("stuck"), row("stuck")))

    def test_a_dependency_is_covered_by_home_or_by_a_card(self):
        apps = {
            "mail": app("mail", row("stuck")),
            "engine": {**app("engine", status="none"), "signals_none": "没有自己的状态入口"},
            "store": {**app("store", status="none"), "signals_none": "没有自己的状态入口"},
        }
        apps["mail"]["dependencies"] = [{"id": "engine", "app": "engine"}, {"id": "tasks", "app": "tasks"}]
        apps["tasks"] = app("tasks", row("late"))
        self.assertEqual(
            signals.uncovered_dependencies(self.load(**apps), apps, signals.read_by_home(apps)), ["mail/engine"]
        )
        apps["mail"]["signals"][0]["dependencies"] = ["mail/engine"]
        self.assertEqual(signals.uncovered_dependencies(self.load(**apps), apps, signals.read_by_home(apps)), [])
        apps["mail"]["signals"][0]["dependencies"] = ["mail/other"]
        self.refused("not declared: mail/other", **apps)

    def test_a_plugins_card_may_name_the_plugins_own_test(self):
        """The code that reports the error is the same in every app that has the plugin; an app's own is proved by a
        fault test."""
        own = "packages/copy-kit/test/copy.test.ts"
        self.write("packages/copy-kit/plugin.toml", COPY.replace("wait_minutes = 60", f'test = "{own}"'))
        found = self.load(mail=app("mail", plugins=("copy",)))
        self.assertEqual(found.find("mail", "copy_failed").test, own)
        self.assertEqual(signals.unproven(found), set())
        self.assertEqual(signals.missing_tests(found, self.root), ["mail/copy_failed"])
        self.write(own, "it('reports copy_failed_late')")
        self.assertEqual(signals.missing_tests(found, self.root), ["mail/copy_failed"])
        self.write(own, "it('reports copy_failed')")
        self.assertEqual(signals.missing_tests(found, self.root), [])
        self.refused("a fault test", mail=app("mail", row("stuck", NOW + f'test = "{own}"\n')))


class PrivateTests(Case):
    """The cards of private apps: read beside the public ones, and Home's setting written from them."""

    def private(self, **private: dict) -> signals.Signals:
        public = {"mail": app("mail", row("stuck")), "ui": {**app("ui"), "signals_none": "没有可报的错"}}
        return signals.load_private(self.root, public, private)

    def refused_private(self, message: str, **private: dict) -> None:
        with self.assertRaisesRegex(signals.SignalError, message):
            self.private(**private)

    def test_they_stand_under_the_entry_that_answers_for_the_app(self):
        mine = row(
            "jam", NOW + 'explains = [{ source = "mail", code = "stuck" }]\ntest = "demo/tests/test_status.py"\n'
        )
        found = self.private(demo=app("demo", mine, plugins=("copy",)))
        self.assertEqual([card.key for card in found.all()], ["demo-ops/copy_failed", "demo-ops/jam"])
        self.assertEqual(found.find("demo-ops", "jam").explains, (("mail", "stuck"),))

    def test_a_card_may_stand_under_another_entry_of_the_app(self):
        found = self.private(demo=app("demo", row("jam"), row("jam", NOW + 'source = "demo-weekly"\n')))
        self.assertEqual([card.key for card in found.all()], ["demo-ops/jam", "demo-weekly/jam"])
        for source in ("mail", "demos", "demo-", "*", "dashboard"):
            with self.subTest(source):
                card = row("jam", NOW + f'source = "{source}"\n')
                self.refused_private("demo.signals.source", demo=app("demo", card))
        self.refused("mail.signals.source", mail=app("mail", row("stuck", NOW + 'source = "mail-weekly"\n')))

    def test_none_is_asked_for_before_the_first_app_has_any(self):
        self.assertEqual(self.private(demo=app("demo"), other=app("other")).all(), [])
        self.refused_private("other.signals .no card", demo=app("demo", row("jam")), other=app("other"))

    def test_refused_private_cards(self):
        for name, message, text in (
            ("a public card that is not there", "no public card", 'explains = [{ source = "mail", code = "gone" }]\n'),
            ("a cause that is not there", "no card", 'caused_by = [{ source = "mail", code = "gone" }]\n'),
            (
                "a circle through a public card",
                "a circle",
                'caused_by = [{ source = "mail", code = "stuck" }]\nexplains = [{ source = "mail", code = "stuck" }]\n',
            ),
        ):
            with self.subTest(name):
                self.refused_private(message, demo=app("demo", row("jam", NOW + text)))
        self.refused_private("a public app's", mail=app("mail", row("jam")))
        # Only a private card may explain a public one: a public card says it in caused_by.
        self.refused("explains", mail=app("mail", row("stuck", NOW + 'explains = [{ code = "late" }]\n'), row("late")))

    def cli(self, private: Path, output: Path) -> subprocess.CompletedProcess[str]:
        command = [sys.executable, str(self.root / "tools/service-catalog/signals.py")]
        return subprocess.run(
            [*command, "--private", str(private), "--output", str(output)], capture_output=True, text=True, check=False
        )

    def test_the_command_writes_the_setting_or_one_code(self):
        self.write("tools/service-catalog/signals.py", Path(signals.__file__).read_text(encoding="utf-8"))
        entry = 'entries = [{ id = "mail", status = { type = "ops_v1" } }]'
        self.write("mail/app.toml", f"{entry}\n[[signals]]\n{row('stuck')}")
        self.write("private/demo/app.toml", f"[[signals]]\n{row('jam')}")
        output = self.root / "signals.json"
        done = self.cli(self.root / "private", output)
        self.assertEqual((done.returncode, done.stdout + done.stderr), (0, ""))
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        card = {
            "source": "demo-ops",
            "code": "jam",
            "name": "演示错误",
            "loss": "now",
            "loss_text": "收不到新邮件",
            "repair": "claude",
            "wait_minutes": signals.WAIT_DEFAULT,
        }
        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {"cards": [card], "version": 1})
        output.unlink()
        self.write("private/demo/app.toml", f"[[signals]]\n{row('jam', 'loss = 7')}")
        done = self.cli(self.root / "private", output)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (1, "", "PRIVATE_SIGNALS_FAILED\n"))
        self.assertFalse(output.exists())


class FileTests(Case):
    def test_homes_table_leaves_out_what_is_at_its_default(self):
        found = self.load(
            mail=app("mail", row("stuck"), row("busy", QUIET, "正在忙"), row("weekly", NOW + AGAIN, "每周一次"))
        )
        rows = [line for line in signals.home_file(found).splitlines() if line.startswith("  {")]
        self.assertEqual(
            rows,
            [
                "  { source: 'mail', code: 'busy', name: '正在忙', loss: 'nothing', repair: 'self' },",
                (
                    "  { source: 'mail', code: 'stuck', name: '演示错误', loss: 'now', loss_text: '收不到新邮件', "
                    f"repair: 'claude', wait_minutes: {signals.WAIT_DEFAULT} }},"
                ),
                (
                    "  { source: 'mail', code: 'weekly', name: '每周一次', loss: 'now', loss_text: '收不到新邮件', "
                    f"repair: 'claude', wait_minutes: {signals.WAIT_DEFAULT}, proof_hours: 48, fails_again: ['count'] }},"
                ),
            ],
        )

    def test_an_apps_status_may_carry_the_codes_of_its_cards_and_no_other(self):
        apps = {"mail": app("mail", row("stuck"), row("busy", QUIET), plugins=("copy",))}
        (path, text), *others = signals.status_files(self.load(**apps), apps).items()
        self.assertEqual((path, others), ("mail/worker/src/signals.ts", []))
        self.assertEqual(
            text.partition("export")[2],
            " const SIGNALS = {\n  busy: 'nothing',\n  copy_failed: 'later',\n  stuck: 'now',\n} as const;\n",
        )

    def test_an_app_that_answers_for_others_has_their_codes_apart(self):
        behind = app("side-car", row("stuck"))
        behind["entries"][0]["status"]["provider"] = "mail"
        apps = {"mail": app("mail", row("busy", QUIET)), "side-car": behind}
        files = signals.status_files(self.load(**apps), apps)
        self.assertEqual(list(files), ["mail/worker/src/signals.ts"])
        self.assertEqual(
            files["mail/worker/src/signals.ts"].partition("export")[2],
            " const SIGNALS = {\n  mail: {\n    busy: 'nothing',\n  },\n"
            "  'side-car': {\n    stuck: 'now',\n  },\n} as const;\n",
        )


if __name__ == "__main__":
    unittest.main()
