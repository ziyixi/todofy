"""The sync and the owner's tool against a fake `op` and `gh`: what each run writes, what it reports, and that no value
reaches an argument, the output or the wrong tool's environment."""

import contextlib
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import put
import secrets_store
import sync

PAT = "github-pat-synthetic-0001"
SA = "ops-synthetic-service-account"
REPOSITORY = "owner/cloud"
MANIFEST = """
[onepassword]
vault = "Software"
tag = "todofy-github"
prefix = "todofy/github/"
token_item = "todofy/github-sync/GITHUB_TOKEN"

[secrets]
ALPHA = "production"
BETA = "production"
GAMMA = "repository"
MISSING = "production"
SPARE = "production"

[optional]
names = ["SPARE"]

[retired]
names = ["OLD"]
"""


class Fake:
    """1Password items and GitHub secrets in memory, answering the commands the tools run."""

    def __init__(self) -> None:
        self.clock = 0
        self.items: dict[str, dict] = {}
        self.github: dict[tuple[str, str], dict] = {}
        self.calls: list[tuple[list[str], dict]] = []
        self.artifacts: list[dict] = []
        self.runs: dict[int, dict] = {}
        self.zips: dict[int, bytes] = {}
        self.dispatched: list[list[str]] = []

    def tick(self) -> str:
        self.clock += 1
        return f"2026-12-15T00:00:{self.clock:02d}Z"

    def item(self, title: str, value: str) -> None:
        number = len(self.items) + 1
        self.items[title] = {"id": f"item{number:04d}", "version": 1, "updated_at": self.tick(), "value": value}

    def edit_item(self, title: str, value: str) -> None:
        entry = self.items[title]
        entry.update(value=value, version=entry["version"] + 1, updated_at=self.tick())

    def secret(self, scope: str, name: str, value: str) -> None:
        self.github[(scope, name)] = {"value": value, "updated_at": self.tick()}

    def answer(self, stdout: bytes | str = b"", code: int = 0) -> SimpleNamespace:
        return SimpleNamespace(returncode=code, stdout=stdout.encode() if isinstance(stdout, str) else stdout)

    def __call__(self, argv: list[str], **options: object) -> SimpleNamespace:
        self.calls.append((list(argv), options))
        data = options.get("input")
        text = data.decode() if isinstance(data, bytes) else ""
        if argv[0] == "op":
            return self.op(argv, text)
        if argv[0] == "local-tool":
            return self.answer(code=3)
        return self.gh(argv, text)

    def op(self, argv: list[str], text: str) -> SimpleNamespace:
        if argv[1:3] == ["item", "list"]:
            listed = [
                {
                    "id": v["id"],
                    "title": t,
                    "version": v["version"],
                    "updated_at": v["updated_at"],
                    "vault": {"id": "vault0001"},
                }
                for t, v in self.items.items()
            ]
            return self.answer(json.dumps(listed))
        if argv[1] == "read":
            item_id = argv[-1].split("/")[3]
            return self.answer(next(v["value"] for v in self.items.values() if v["id"] == item_id))
        if argv[1:3] == ["item", "create"]:
            template = json.loads(text)
            self.item(template["title"], template["fields"][0]["value"])
            return self.answer()
        if argv[1:3] == ["item", "edit"]:
            template = json.loads(text)
            title = next(t for t, v in self.items.items() if v["id"] == argv[3])
            self.edit_item(title, template["fields"][0]["value"])
            return self.answer()
        if argv[1:3] == ["service-account", "create"]:
            return self.answer(SA + "\n")
        return self.answer(code=1)

    def gh(self, argv: list[str], text: str) -> SimpleNamespace:
        scope = "production" if "--env" in argv else "repository"
        if argv[1:3] == ["secret", "set"]:
            self.secret(scope, argv[3], text.rstrip("\r\n"))
            return self.answer()
        if argv[1:3] == ["secret", "delete"]:
            self.github.pop((scope, argv[3]))
            return self.answer()
        if argv[1:3] == ["workflow", "run"]:
            self.dispatched.append(argv)
            return self.answer()
        path = argv[2]
        if "/secrets?" in path:
            wanted = "production" if "/environments/" in path else "repository"
            listed = [{"name": n, "updated_at": v["updated_at"]} for (s, n), v in self.github.items() if s == wanted]
            return self.answer(json.dumps({"secrets": listed}))
        if "/artifacts?" in path:
            return self.answer(json.dumps({"artifacts": self.artifacts}))
        if "/runs/" in path:
            return self.answer(json.dumps(self.runs[int(path.rsplit("/", 1)[1])]))
        if path.endswith("/zip"):
            return self.answer(self.zips[int(path.split("/")[-2])])
        return self.answer(code=1)

    def keep_ledger(self, ledger: Path, *, workflow: str = sync.WORKFLOW, branch: str = "main") -> None:
        """The ledger a finished run uploaded, as the artifact listing will find it."""
        number = len(self.artifacts) + 1
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as packed:
            packed.writestr(sync.LEDGER, ledger.read_text())
        self.artifacts.append(
            {
                "id": number,
                "created_at": self.tick(),
                "expired": False,
                "workflow_run": {"id": 100 + number, "head_branch": branch},
            }
        )
        self.runs[100 + number] = {"path": workflow, "head_branch": branch}
        self.zips[number] = archive.getvalue()

    def values(self) -> set[str]:
        return {v["value"] for v in self.items.values()} | {v["value"] for v in self.github.values()}

    def argv_text(self) -> str:
        return "\n".join(" ".join(argv) for argv, _ in self.calls)


class Case(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.manifest = self.root / "github-secrets.toml"
        self.manifest.write_text(MANIFEST)
        self.fake = Fake()
        self.fake.item("todofy/github-sync/GITHUB_TOKEN", PAT)
        for name in ("ALPHA", "BETA", "GAMMA"):
            self.fake.item("todofy/github/" + name, f"value-of-{name.lower()}")
        self.environ = {"OP_SERVICE_ACCOUNT_TOKEN": SA, "GITHUB_TOKEN": "job-token", "PATH": "/usr/bin"}
        self.runs = 0

    def sync(self, mode: str = "sync") -> tuple[int, str, Path]:
        self.runs += 1
        ledger = self.root / f"ledger-{self.runs}.json"
        argv = [
            "--mode",
            mode,
            "--repository",
            REPOSITORY,
            "--manifest",
            str(self.manifest),
            "--ledger-out",
            str(ledger),
        ]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = sync.main(argv, run=self.fake, environ=self.environ)
        if ledger.exists():
            self.fake.keep_ledger(ledger)
        self.assertNoValueLeaked(out.getvalue())
        return code, out.getvalue(), ledger

    def assertNoValueLeaked(self, output: str, pat: str | None = PAT) -> None:
        """No value in the output or any argument; `op` never sees GitHub's token, `gh secret` the sync's own token
        (`pat`; None: the owner's own sign-in) and never 1Password's."""
        for value in self.fake.values() | {PAT, SA}:
            self.assertNotIn(value, output)
            self.assertNotIn(value, self.fake.argv_text())
        for argv, options in self.fake.calls:
            env = options.get("env") or {}
            if argv[0] == "op":
                self.assertNotIn("GH_TOKEN", env)
                self.assertNotIn("GITHUB_TOKEN", env)
            elif argv[1] == "secret":
                self.assertEqual(env.get("GH_TOKEN"), pat)
                self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", env)

    def written(self) -> list[str]:
        return [argv[3] for argv, _ in self.fake.calls if argv[:3] == ["gh", "secret", "set"]]

    def reads(self) -> int:
        return sum(1 for argv, _ in self.fake.calls if argv[:2] == ["op", "read"])


class FirstRun(Case):
    def test_writes_every_named_item_reports_the_rest_and_deletes_retired(self):
        self.fake.secret("production", "OLD", "retired-value")
        self.fake.secret("repository", "STRAY", "stray-value")
        self.fake.secret("production", "OP_SERVICE_ACCOUNT_TOKEN", SA)
        self.fake.item("todofy/github/EXTRA", "extra-value")
        code, output, ledger = self.sync()
        self.assertEqual(code, 1)
        self.assertEqual(self.written(), ["ALPHA", "BETA", "GAMMA"])
        self.assertEqual(self.fake.github[("repository", "GAMMA")]["value"], "value-of-gamma")
        self.assertNotIn(("production", "OLD"), self.fake.github)
        self.assertIn(("repository", "STRAY"), self.fake.github)
        self.assertIn("::error::SECRETS_SYNC_MISSING_ITEM MISSING", output)
        self.assertIn("::error::SECRETS_SYNC_UNMANAGED STRAY", output)
        self.assertIn("::notice::SECRETS_SYNC_UNUSED_ITEM EXTRA", output)
        self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", output)
        self.assertNotIn("SPARE", output)
        self.assertEqual(set(json.loads(ledger.read_text())["secrets"]), {"ALPHA", "BETA", "GAMMA"})

    def test_an_optional_secret_left_unset_passes_and_one_only_on_github_fails(self):
        self.fake.item("todofy/github/MISSING", "value-of-missing")
        self.assertEqual(self.sync()[0], 0)
        self.fake.secret("production", "SPARE", "spare-value")
        code, output, _ = self.sync()
        self.assertEqual(code, 1)
        self.assertIn("::error::SECRETS_SYNC_MISSING_ITEM SPARE", output)
        self.fake.item("todofy/github/SPARE", "item-value-of-spare")
        self.fake.calls.clear()
        self.assertEqual(self.sync()[0], 0)
        self.assertEqual(self.written(), ["SPARE"])
        self.assertEqual(self.fake.github[("production", "SPARE")]["value"], "item-value-of-spare")

    def test_check_writes_nothing_and_keeps_no_ledger(self):
        code, output, ledger = self.sync("check")
        self.assertEqual(code, 1)
        self.assertEqual(self.written(), [])
        self.assertIn("would write ALPHA (created)", output)
        self.assertFalse(ledger.exists())


class LaterRuns(Case):
    def setUp(self) -> None:
        super().setUp()
        self.fake.item("todofy/github/MISSING", "value-of-missing")
        self.assertEqual(self.sync()[0], 0)
        self.fake.calls.clear()

    def test_nothing_changed_reads_only_the_list_and_the_token(self):
        code, _, _ = self.sync()
        self.assertEqual(code, 0)
        self.assertEqual(self.written(), [])
        self.assertEqual(self.reads(), 1)

    def test_a_changed_item_is_the_only_one_read_and_written(self):
        self.fake.edit_item("todofy/github/BETA", "new-value-of-beta")
        code, output, _ = self.sync()
        self.assertEqual(code, 0)
        self.assertEqual(self.written(), ["BETA"])
        self.assertEqual(self.reads(), 2)
        self.assertEqual(self.fake.github[("production", "BETA")]["value"], "new-value-of-beta")
        self.assertIn("BETA: updated", output)

    def test_a_secret_edited_on_github_is_put_back_and_fails_the_run(self):
        self.fake.secret("production", "ALPHA", "hand-edited-value")
        code, output, _ = self.sync()
        self.assertEqual(code, 1)
        self.assertEqual(self.fake.github[("production", "ALPHA")]["value"], "value-of-alpha")
        self.assertIn("::error::SECRETS_SYNC_EDITED_ON_GITHUB ALPHA", output)
        self.fake.calls.clear()
        self.assertEqual(self.sync()[0], 0)
        self.assertEqual(self.written(), [])

    def test_a_secret_deleted_on_github_is_put_back_and_fails_the_run(self):
        del self.fake.github[("repository", "GAMMA")]
        code, output, _ = self.sync()
        self.assertEqual(code, 1)
        self.assertEqual(self.fake.github[("repository", "GAMMA")]["value"], "value-of-gamma")
        self.assertIn("::error::SECRETS_SYNC_DELETED_ON_GITHUB GAMMA", output)

    def test_a_copy_in_the_other_scope_fails_the_run_and_stays(self):
        self.fake.secret("repository", "ALPHA", "value-of-alpha")
        code, output, _ = self.sync()
        self.assertEqual(code, 1)
        self.assertIn("::error::SECRETS_SYNC_WRONG_SCOPE ALPHA", output)
        self.assertIn(("repository", "ALPHA"), self.fake.github)

    def test_full_writes_every_secret_again(self):
        code, _, _ = self.sync("full")
        self.assertEqual(code, 0)
        self.assertEqual(self.written(), ["ALPHA", "BETA", "GAMMA", "MISSING"])

    def test_only_a_ledger_of_this_workflow_on_main_counts(self):
        self.fake.edit_item("todofy/github/BETA", "new-value-of-beta")
        self.assertEqual(self.sync()[0], 0)
        stray = self.root / "stray.json"
        stray.write_text(json.dumps({"version": 1, "secrets": {}}))
        self.fake.keep_ledger(stray, workflow=".github/workflows/other.yml")
        self.fake.keep_ledger(stray, branch="feature")
        self.fake.calls.clear()
        self.assertEqual(self.sync()[0], 0)
        self.assertEqual(self.written(), [])


class Adopt(Case):
    def test_copies_github_values_only_into_items_that_do_not_exist(self):
        del self.fake.items["todofy/github/GAMMA"]
        self.environ |= {
            "GITHUB_SECRET_ALPHA": "github-value-of-alpha",
            "GITHUB_SECRET_MISSING": "github-value-of-missing\n",
        }
        code, output, ledger = self.sync("adopt")
        self.assertEqual(code, 1)
        self.assertEqual(self.fake.items["todofy/github/ALPHA"]["value"], "value-of-alpha")
        self.assertEqual(self.fake.items["todofy/github/MISSING"]["value"], "github-value-of-missing")
        self.assertIn("MISSING: copied into 1Password (trailing line break dropped)", output)
        self.assertIn("ALPHA: already in 1Password", output)
        self.assertIn("::error::SECRETS_SYNC_NOT_ON_GITHUB GAMMA", output)
        self.assertIn("SPARE: unset (optional)", output)
        self.assertNotIn("SECRETS_SYNC_NOT_ON_GITHUB SPARE", output)
        self.assertFalse(ledger.exists())
        self.assertEqual(self.written(), [])


class Owner(Case):
    def test_store_puts_named_values_creates_the_root_and_starts_a_sync(self):
        loaded = secrets_store.load_manifest(self.manifest)
        skipped = secrets_store.store({"ALPHA": "fresh-alpha", "UNLISTED": "x-value"}, REPOSITORY, self.fake, loaded)
        self.assertEqual(skipped, ["UNLISTED"])
        self.assertEqual(self.fake.items["todofy/github/ALPHA"]["value"], "fresh-alpha")
        self.assertEqual(self.fake.github[("production", "OP_SERVICE_ACCOUNT_TOKEN")]["value"], SA)
        create = next(argv for argv, _ in self.fake.calls if argv[1:3] == ["service-account", "create"])
        self.assertIn("Software:read_items", create)
        self.assertNotIn("--expires-in", create)
        self.assertEqual(len(self.fake.dispatched), 1)
        self.assertNoValueLeaked("", pat=None)

    def test_store_keeps_an_item_it_must_not_replace(self):
        loaded = secrets_store.load_manifest(self.manifest)
        values = {"ALPHA": "fresh-alpha", "BETA": "fresh-beta", "MISSING": "fresh-missing"}
        secrets_store.store(values, REPOSITORY, self.fake, loaded, keep=frozenset({"ALPHA", "MISSING"}))
        self.assertEqual(self.fake.items["todofy/github/ALPHA"]["value"], "value-of-alpha")
        self.assertEqual(self.fake.items["todofy/github/BETA"]["value"], "fresh-beta")
        self.assertEqual(self.fake.items["todofy/github/MISSING"]["value"], "fresh-missing")
        self.assertEqual(len(self.fake.dispatched), 1)

    def test_store_refuses_without_the_sync_token_item(self):
        del self.fake.items["todofy/github-sync/GITHUB_TOKEN"]
        loaded = secrets_store.load_manifest(self.manifest)
        with self.assertRaises(secrets_store.SecretsError) as caught:
            secrets_store.store({"ALPHA": "fresh-alpha"}, REPOSITORY, self.fake, loaded)
        self.assertEqual(str(caught.exception), "SECRETS_SYNC_TOKEN_ITEM_MISSING")

    def test_the_adopt_root_reads_and_writes_and_expires(self):
        loaded = secrets_store.load_manifest(self.manifest)
        secrets_store.create_root(self.fake, loaded, REPOSITORY, write=True)
        [create] = [argv for argv, _ in self.fake.calls if argv[1:3] == ["service-account", "create"]]
        self.assertIn("Software:read_items,write_items", create)
        self.assertEqual(create[-2:], ["--expires-in", "2h"])

    def test_the_owners_app_gets_time_for_touch_id_and_a_service_account_does_not(self):
        loaded = secrets_store.load_manifest(self.manifest)
        secrets_store.OnePassword(self.fake, loaded, {"PATH": "/usr/bin"}).items()
        secrets_store.OnePassword(self.fake, loaded, self.environ).items()
        secrets_store.create_root(self.fake, loaded, REPOSITORY)
        timeouts = [(argv[1], options["timeout"]) for argv, options in self.fake.calls if argv[0] == "op"]
        approval, service = secrets_store.APPROVAL_TIMEOUT, secrets_store.TIMEOUT
        self.assertEqual(timeouts, [("item", approval), ("item", service), ("service-account", approval)])

    def put(self, argv: list[str]) -> int:
        """put.py against this case's manifest."""
        loaded = secrets_store.load_manifest(self.manifest)
        with mock.patch.object(put, "load_manifest", return_value=loaded):
            return put.main(argv, run=self.fake)

    def test_run_hands_a_local_tool_the_values_in_its_environment_only(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = self.put(["run", "ALPHA", "GAMMA=GAMMA_TOKEN", "--", "local-tool", "plan"])
        self.assertEqual(code, 3)
        [(argv, options)] = [(argv, options) for argv, options in self.fake.calls if argv[0] == "local-tool"]
        self.assertEqual(argv, ["local-tool", "plan"])
        self.assertEqual(options["env"]["ALPHA"], "value-of-alpha")
        self.assertEqual(options["env"]["GAMMA_TOKEN"], "value-of-gamma")
        self.assertNotIn("GAMMA", options["env"])
        self.assertNoValueLeaked(out.getvalue(), pat=None)

    def test_run_refuses_an_unlisted_name_a_missing_item_and_no_command(self):
        for argv, code in (
            (["run", "UNLISTED", "--", "local-tool"], "SECRET_NOT_IN_MANIFEST"),
            (["run", "MISSING", "--", "local-tool"], "SECRETS_ITEM_MISSING"),
            (["run", "ALPHA=lower", "--", "local-tool"], "RUN_VARIABLE_INVALID"),
            (["run", "ALPHA"], "RUN_COMMAND_MISSING"),
        ):
            with self.subTest(code=code), contextlib.redirect_stderr(io.StringIO()) as error:
                self.assertEqual(self.put(argv), 1)
                self.assertIn(code, error.getvalue())
        self.assertFalse([argv for argv, _ in self.fake.calls if argv[0] == "local-tool"])

    def test_put_set_refuses_a_name_the_manifest_does_not_list(self):
        error = io.StringIO()
        with contextlib.redirect_stderr(error):
            code = put.main(["set", "UNLISTED"], run=self.fake, stdin=io.StringIO("some-value"))
        self.assertEqual(code, 1)
        self.assertIn("SECRET_NOT_IN_MANIFEST", error.getvalue())


class Manifest(unittest.TestCase):
    def test_the_repository_file_loads(self):
        loaded = secrets_store.load_manifest()
        self.assertEqual(loaded.vault, "Todofy")
        self.assertNotIn(secrets_store.ROOT, loaded.secrets)

    def test_refuses_the_root_a_github_name_and_an_unknown_scope(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "m.toml"
            for line in ('OP_SERVICE_ACCOUNT_TOKEN = "production"', 'GITHUB_X = "production"', 'X = "everywhere"'):
                with self.subTest(line=line):
                    path.write_text(MANIFEST.replace('ALPHA = "production"', line))
                    with self.assertRaises(secrets_store.SecretsError):
                        secrets_store.load_manifest(path)

    def test_an_optional_name_must_be_a_listed_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "m.toml"
            path.write_text(MANIFEST.replace('names = ["SPARE"]', 'names = ["SPARE", "UNLISTED"]'))
            with self.assertRaises(secrets_store.SecretsError):
                secrets_store.load_manifest(path)

    def test_a_value_loses_trailing_line_breaks_and_must_not_be_empty(self):
        self.assertEqual(secrets_store.valid("abc\r\n"), "abc")
        for value in ("", "\n", "a\x00b", "x" * (48 * 1024 + 1)):
            with self.subTest(size=len(value)), self.assertRaises(secrets_store.SecretsError):
                secrets_store.valid(value)


if __name__ == "__main__":
    unittest.main()
