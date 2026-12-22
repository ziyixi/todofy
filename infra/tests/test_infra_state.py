"""Tests for infra/scripts/infra_state.py and bootstrap_state.py (no network, no OpenTofu, no Cloudflare):
python3 -m unittest discover -s infra/tests

A fake `tofu` on PATH stands in for OpenTofu: it records its arguments and environment, prints sentinel values
to its own output (which must never reach ours), and answers `show -json` with a plan fixture whose attribute
values are sentinels too. The S3 calls and the Cloudflare verify endpoint are replaced in-process.
"""

import contextlib
import datetime
import hashlib
import io
import json
import os
import stat
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

SCRIPTS = Path(__file__).absolute().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import bootstrap_state  # noqa: E402
import infra_state  # noqa: E402

# Built at runtime so the "no email / no 32-hex id under infra/" guards stay strict for committed text.
AT = "@"
SENTINEL_EMAIL = f"sentinel-owner{AT}example.invalid"
SENTINEL_IDP = "idp-sentinel-" + "7" * 6
ACCOUNT = "0" * 31 + "a"
TOKEN = "sentinel-token-" + "x" * 30
TOKEN_ID = "1" * 31 + "b"
PASSPHRASE = "sentinel-passphrase-0123456789"
VALUES = {
    "account_id": ACCOUNT,
    "access_owner_emails": [SENTINEL_EMAIL],
    "access_github_owner_emails": [SENTINEL_EMAIL],
    "access_allowed_idp_ids": [SENTINEL_IDP],
    "access_github_idp_id": SENTINEL_IDP,
}
SECRETS = (
    SENTINEL_EMAIL,
    SENTINEL_IDP,
    ACCOUNT,
    TOKEN,
    TOKEN_ID,
    PASSPHRASE,
    hashlib.sha256(TOKEN.encode()).hexdigest(),
)
ADDRESSES = [
    "cloudflare_zero_trust_access_policy.owner",
    'cloudflare_zero_trust_access_application.owner["mail-hero"]',
    'cloudflare_d1_database.app["todofy"]',
]


def change(actions, importing=False):
    result = {
        "actions": actions,
        "before": {"include": [{"email": {"email": SENTINEL_EMAIL}}], "account_id": ACCOUNT},
        "after": {"include": [{"email": {"email": SENTINEL_EMAIL}}], "allowed_idps": [SENTINEL_IDP]},
    }
    if importing:
        result["importing"] = {"id": f"{ACCOUNT}/policy"}
    return result


# Synthetic production configs and the planned outputs that match them (the outputs check reads both).
AUD = "a" * 64
CONFIGS = {
    "app/wrangler.toml": {
        "name": "app",
        "vars": {"ACCESS_AUDIENCE": AUD},
        "d1_databases": [{"database_name": "app", "database_id": "db-id-1"}],
        "r2_buckets": [{"bucket_name": "app-store"}],
    },
    "site/wrangler.toml": {"name": "site"},
}
OUTPUTS: dict[str, dict[str, Any]] = {
    "access_aud": {"value": {"app": AUD, "app-backup": "b" * 64}},
    "d1_database_ids": {"value": {"app": "db-id-1"}},
    "r2_bucket_names": {"value": ["app-store"]},
}


# A plan that creates the Access application of an app no production config names yet (a new app before its first
# deploy): `tofu show -json` omits the partly unknown access_aud from planned_values, and output_changes holds its
# known entries in `after` and the new key in `after_unknown` (checked with OpenTofu 1.12.6 on 2026-10-01).
NEW_APP = 'cloudflare_zero_trust_access_application.owner["new-app"]'
CREATED_AUD = {
    "access_aud": {
        "actions": ["update"],
        "before": OUTPUTS["access_aud"]["value"],
        "after": OUTPUTS["access_aud"]["value"],
        "after_unknown": {"new-app": True},
    },
}
CREATED_AUD_PLANNED = dict(OUTPUTS, access_aud={"sensitive": False})


def creates_new_app() -> dict:
    """A drift plan: one no-op object, the new application created, access_aud partly unknown."""
    return plan_at([(ADDRESSES[0], ["no-op"], False), (NEW_APP, ["create"], False)], CREATED_AUD, CREATED_AUD_PLANNED)


def resource_type(address: str) -> str:
    return address.split("[", 1)[0].rsplit(".", 1)[0]


def plan_at(rows, outputs=None, planned_outputs=None):
    """A `tofu show -json` plan from (address, actions, importing) rows."""
    return {
        "format_version": "1.2",
        "variables": {"state_passphrase": {"value": PASSPHRASE}, "account_id": {"value": ACCOUNT}},
        "resource_changes": [
            {
                "address": address,
                "mode": "managed",
                "type": resource_type(address),
                "change": change(actions, importing),
            }
            for address, actions, importing in rows
        ],
        "output_changes": outputs or {},
        "planned_values": {"outputs": OUTPUTS if planned_outputs is None else planned_outputs},
    }


def plan(*rows, outputs=None, planned_outputs=None):
    """A `tofu show -json` plan: one (actions, importing) pair per address."""
    return plan_at(
        [(address, actions, importing) for address, (actions, importing) in zip(ADDRESSES * 10, rows, strict=False)],
        outputs,
        planned_outputs,
    )


@contextlib.contextmanager
def synthetic_configs():
    with (
        mock.patch.object(infra_state, "tomllib", object()),
        mock.patch.object(infra_state, "read_wrangler_configs", lambda repo=None: CONFIGS),
    ):
        yield


FAKE_TOFU = textwrap.dedent('''\
    #!{python}
    """Fake tofu: records calls, prints sentinels, serves the plan fixture."""
    import json, os, sys
    args = sys.argv[1:]
    record = os.environ["FAKE_RECORD"]
    with open(record, "a") as handle:
        handle.write(json.dumps({{"args": args, "env": {{k: v for k, v in os.environ.items()
                                  if k.startswith(("TF_", "AWS_", "CLOUDFLARE_", "INFRA_"))}}}}) + "\\n")
    if args[:1] == ["version"]:
        print(json.dumps({{"terraform_version": os.environ.get("FAKE_VERSION", "1.13.12")}}))
        sys.exit(0)
    if args[:1] != ["show"]:
        print("raw output " + os.environ.get("TF_VAR_state_passphrase", "") + " " + {email!r})
    if args[:1] == ["init"]:
        sys.exit(int(os.environ.get("FAKE_INIT_EXIT", "0")))
    if args[:1] == ["plan"]:
        out = [a.split("=", 1)[1] for a in args if a.startswith("-out=")][0]
        with open(out, "w") as handle:
            handle.write("encrypted plan")
        if os.environ.get("FAKE_PLAN_ERROR"):
            print("Error: Invalid value for variable \\"x\\" " + {email!r} + " " + {account!r})
            sys.exit(1)
        name = os.path.basename(out).split(".")[0]
        sys.exit(int(os.environ.get("FAKE_PLAN_EXIT_" + name.upper(), os.environ.get("FAKE_PLAN_EXIT", "0"))))
    if args[:2] == ["show", "-json"]:
        name = os.path.basename(args[-1]).split(".")[0]
        fixture = os.environ.get("FAKE_PLAN_" + name.upper()) or os.environ["FAKE_PLAN"]
        sys.stdout.write(open(fixture).read())
        sys.exit(0)
    if args[:1] == ["apply"]:
        if "-json" in args:
            print(json.dumps({{"@module": "tofu.ui", "type": "version", "ui": "1.2"}}))
            for diagnostic in json.loads(os.environ.get("FAKE_APPLY_DIAGNOSTICS", "[]")):
                print(json.dumps(diagnostic))
        sys.exit(int(os.environ.get("FAKE_APPLY_EXIT", "0")))
    sys.exit(9)
''')


class FakeTofu:
    """A temp dir with the fake tofu on PATH, plan fixtures and the call record."""

    def __init__(self, root: Path):
        self.root = root
        bin_dir = root / "bin"
        bin_dir.mkdir()
        tofu = bin_dir / "tofu"
        tofu.write_text(FAKE_TOFU.format(python=sys.executable, email=SENTINEL_EMAIL, account=ACCOUNT))
        tofu.chmod(tofu.stat().st_mode | stat.S_IEXEC)
        self.record = root / "calls.jsonl"
        self.env = {
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "FAKE_RECORD": str(self.record),
            "HOME": str(root),
        }

    def fixture(self, name: str, document) -> str:
        path = self.root / f"{name}.json"
        path.write_text(json.dumps(document))
        return str(path)

    def calls(self):
        if not self.record.exists():
            return []
        return [json.loads(line) for line in self.record.read_text().splitlines()]


def existing_parent(root: Path) -> Path:
    """A pre-existing --work-dir with a file of its own and a non-private mode: a run must leave both alone."""
    parent = root / "work"
    parent.mkdir()
    (parent / "keep.txt").write_text("not ours")
    parent.chmod(0o755)
    return parent


def assert_parent_untouched(test: unittest.TestCase, parent: Path, keep_work_dir: bool = False) -> list:
    """The parent survived with its file and mode; returns the run's own directories left in it."""
    test.assertTrue(parent.is_dir(), "the --work-dir parent must never be removed")
    test.assertEqual((parent / "keep.txt").read_text(), "not ours")
    test.assertEqual(stat.S_IMODE(parent.stat().st_mode), 0o755, "the --work-dir parent must never be chmodded")
    children = sorted(p for p in parent.iterdir() if p.name != "keep.txt")
    if not keep_work_dir:
        test.assertEqual(children, [], "the run's own work directory is removed")
    return children


def fake_fetch(path):
    if path == f"/accounts/{ACCOUNT}/tokens/verify":
        return {"id": TOKEN_ID, "status": "active"}
    raise infra_state.Refused("Cloudflare API HTTP 401 for a GET")


class InfraTestCase(unittest.TestCase):
    """Shared base fixture for infra_state and bootstrap_state test classes."""

    def setUp(self):
        # The synthetic plans plan no gateway token, so the digest config/resources.toml records stays out of them; the
        # digest's own tests patch read_client_digests themselves.
        patcher = mock.patch.object(infra_state, "read_client_digests", lambda repo=None: {})
        patcher.start()
        self.addCleanup(patcher.stop)

    def summary(self, document):
        return infra_state.summarize(document)[0]

    def assert_clean(self, text):
        cleaned = "\n".join(line for line in text.splitlines() if not line.startswith("::add-mask::"))
        for secret in (*SECRETS, "raw output"):
            self.assertNotIn(secret, cleaned)

    @staticmethod
    def bucket_s3(bucket: dict, requests: list):
        def s3(method, base, path, credentials, *, payload=b"", extra=None, query=None):
            key = path.split("/", 1)[1]
            requests.append((method, key, dict(extra or {})))
            if method == "PUT":
                if (extra or {}).get("If-None-Match") == "*" and key in bucket:
                    return 412, b""
                bucket[key] = payload
                return 200, b""
            return (200, bucket[key]) if key in bucket else (404, b"")

        return s3

    @contextlib.contextmanager
    def fake_tofu_workspace(self, base_env=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake = FakeTofu(root)
            parent = existing_parent(root)
            env = dict(
                fake.env,
                CLOUDFLARE_API_TOKEN=TOKEN,
                INFRA_STATE_PASSPHRASE=PASSPHRASE,
                INFRA_TFVARS=json.dumps(VALUES),
            )
            if base_env:
                env.update(base_env)
            yield root, fake, parent, env


class Inputs(InfraTestCase):
    def test_passphrase_is_required_and_there_is_no_fallback(self):
        for env in ({}, {"INFRA_STATE_PASSPHRASE": ""}, {"TF_VAR_state_passphrase": ""}):
            with self.subTest(env=sorted(env)), self.assertRaisesRegex(infra_state.Refused, "no unencrypted fallback"):
                infra_state.passphrase(env)
        with self.assertRaisesRegex(infra_state.Refused, "at least 16"):
            infra_state.passphrase({"INFRA_STATE_PASSPHRASE": "short"})
        with self.assertRaisesRegex(infra_state.Refused, "differ"):
            infra_state.passphrase({"INFRA_STATE_PASSPHRASE": PASSPHRASE, "TF_VAR_state_passphrase": PASSPHRASE + "x"})
        self.assertEqual(infra_state.passphrase({"INFRA_STATE_PASSPHRASE": PASSPHRASE}), PASSPHRASE)
        self.assertEqual(infra_state.passphrase({"TF_VAR_state_passphrase": PASSPHRASE}), PASSPHRASE)

    def test_values_in_json_or_local_tfvars_format(self):
        self.assertEqual(infra_state.parse_values(json.dumps(VALUES)), VALUES)
        lines = "".join(f"{name} = {json.dumps(value)}\n" for name, value in VALUES.items())
        self.assertEqual(infra_state.parse_values("# written by local_tfvars.py\n" + lines), VALUES)

    def test_values_of_retired_apps_are_dropped_not_refused(self):
        retired = dict(VALUES, flowday_policy_names={"flowday": "x", "flowday-bypass": "y"}, flowday_policy_options={})
        self.assertEqual(infra_state.parse_values(json.dumps(retired)), VALUES)

    def test_values_refusals_never_quote_a_value(self):
        cases = {
            "extra variable": dict(VALUES, state_passphrase=PASSPHRASE),
            "missing variable": {k: v for k, v in VALUES.items() if k != "access_owner_emails"},
            "bad account": dict(VALUES, account_id=SENTINEL_EMAIL),
            "empty list": dict(VALUES, access_owner_emails=[]),
        }
        for name, values in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(infra_state.Refused) as caught:
                    infra_state.parse_values(json.dumps(values))
                for secret in SECRETS:
                    self.assertNotIn(secret, str(caught.exception))
        with self.assertRaises(infra_state.Refused) as caught:
            infra_state.parse_values(f"account_id = {SENTINEL_EMAIL}\n")
        self.assertNotIn(SENTINEL_EMAIL, str(caught.exception))

    def test_values_json_writes_to_a_pipe_never_a_terminal(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "local.tfvars"
            source.write_text("".join(f"{name} = {json.dumps(value)}\n" for name, value in VALUES.items()))
            args = mock.Mock(var_file=source)
            terminal = Terminal()
            with self.assertRaisesRegex(infra_state.Refused, "terminal"):
                infra_state.command_values_json(args, terminal)
            self.assertEqual(terminal.getvalue(), "")
            pipe = io.StringIO()
            self.assertEqual(infra_state.command_values_json(args, pipe), 0)
            self.assertEqual(json.loads(pipe.getvalue()), VALUES)

    def test_paths_inside_the_repository_are_refused(self):
        with self.assertRaisesRegex(infra_state.Refused, "inside the repository"):
            infra_state.outside_repo(infra_state.REPO / "infra" / "values.json")
        with self.assertRaisesRegex(infra_state.Refused, "inside the repository"):
            infra_state.new_work_dir(infra_state.REPO / "infra", {})


class WorkDirectory(InfraTestCase):
    """--work-dir is only ever a parent: the run creates, and may remove, only its own new directory."""

    def test_a_new_private_directory_inside_an_existing_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = existing_parent(Path(directory))
            work = infra_state.new_work_dir(parent, {})
            self.assertEqual(work.parent, parent.resolve())
            self.assertEqual(stat.S_IMODE(work.stat().st_mode), 0o700)
            infra_state.require_fresh_private_dir(work)
            self.assertNotEqual(infra_state.new_work_dir(parent, {}), work)
            work.rmdir()
            assert_parent_untouched(self, parent, keep_work_dir=True)

    def test_a_missing_parent_is_created_private(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory) / "a" / "b"
            work = infra_state.new_work_dir(parent, {})
            self.assertEqual(work.parent, parent.resolve())
            self.assertEqual(stat.S_IMODE(parent.stat().st_mode) & 0o077, 0)

    def test_the_runner_temp_is_the_default_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            work = infra_state.new_work_dir(None, {"RUNNER_TEMP": directory})
            self.assertEqual(work.parent.resolve(), Path(directory).resolve())

    def test_session_refuses_a_directory_it_did_not_create(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            parent = existing_parent(root)
            for path in (parent, root / "missing"):  # not empty and not private; missing
                with self.subTest(path=path.name), self.assertRaisesRegex(infra_state.Refused, "work directory"):
                    infra_state.require_fresh_private_dir(path)
            loose = root / "loose"
            loose.mkdir(mode=0o755)
            loose.chmod(0o755)
            with self.assertRaisesRegex(infra_state.Refused, "new private directory"):
                infra_state.require_fresh_private_dir(loose)
            self.assertEqual(stat.S_IMODE(loose.stat().st_mode), 0o755, "never chmodded")


class Credentials(InfraTestCase):
    def test_derived_from_the_token(self):
        key_id, secret = infra_state.s3_credentials({"CLOUDFLARE_API_TOKEN": TOKEN}, ACCOUNT, fake_fetch)
        self.assertEqual(key_id, TOKEN_ID)
        self.assertEqual(secret, hashlib.sha256(TOKEN.encode()).hexdigest())

    def test_user_tokens_verify_under_user(self):
        def user_only(path):
            if path == "/user/tokens/verify":
                return {"id": TOKEN_ID, "status": "active"}
            raise infra_state.Refused("Cloudflare API HTTP 401 for a GET")

        self.assertEqual(infra_state.token_id(ACCOUNT, user_only), TOKEN_ID)

    def test_inactive_or_unverifiable_tokens_are_refused(self):
        with self.assertRaisesRegex(infra_state.Refused, "not active"):
            infra_state.token_id(ACCOUNT, lambda path: {"id": TOKEN_ID, "status": "disabled"})

        def nothing(path):
            raise infra_state.Refused("Cloudflare API HTTP 403 for a GET")

        with self.assertRaisesRegex(infra_state.Refused, "INFRA_R2_ACCESS_KEY_ID"):
            infra_state.token_id(ACCOUNT, nothing)

    def test_a_token_expiring_within_30_days_fails_the_check_without_its_date(self):
        now = datetime.datetime.fromisoformat("2026-12-11T00:00:00+00:00")
        verify = {"id": TOKEN_ID, "status": "active"}
        self.assertIsNone(infra_state.token_days_left(ACCOUNT, lambda path: verify, now))
        for expires, days in (("2027-01-10T00:00:00Z", 30), ("2027-01-09T23:00:00Z", 29), ("2026-12-01T00:00:00Z", 0)):
            self.assertEqual(
                infra_state.token_days_left(ACCOUNT, lambda path, at=expires: {**verify, "expires_on": at}, now), days
            )
        for unreadable in ("soon", "2027-01-10T00:00:00"):
            with self.assertRaisesRegex(infra_state.Refused, "unreadable expiry"):
                infra_state.token_days_left(ACCOUNT, lambda path, at=unreadable: {**verify, "expires_on": at}, now)
        answers = {
            TOKEN: {**verify, "expires_on": "2027-06-01T00:00:00Z"},
            "deploy": {**verify, "expires_on": "2027-01-01T00:00:00Z"},
        }

        def fetch(token, path):
            return answers[token]

        def run(names):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = infra_state.command_token_check(
                    mock.Mock(token_env=names), {"CLOUDFLARE_API_TOKEN": TOKEN, "CF_DEPLOY_TOKEN": "deploy"}, fetch, now
                )
            return code, out.getvalue()

        code, out = run(["CLOUDFLARE_API_TOKEN"])
        self.assertEqual((code, json.loads(out)["status"]), (infra_state.EXIT_OK, "ok"))
        code, out = run(["CLOUDFLARE_API_TOKEN", "CF_DEPLOY_TOKEN"])
        self.assertEqual(code, infra_state.EXIT_ERROR)
        self.assertEqual(
            json.loads(out),
            {"event": "infra_token", "status": "expiring", "code": "INFRA_TOKEN_EXPIRING", "token": "CF_DEPLOY_TOKEN"},
        )
        self.assertNotIn("2027", out)
        self.assert_clean(out)
        with self.assertRaisesRegex(infra_state.Refused, "set MISSING"):
            run(["MISSING"])

    def test_the_explicit_fallback_pair(self):
        env = {"INFRA_R2_ACCESS_KEY_ID": "key-id", "INFRA_R2_SECRET_ACCESS_KEY": "key-secret"}
        self.assertEqual(infra_state.s3_credentials(env, ACCOUNT, fake_fetch), ("key-id", "key-secret"))
        with self.assertRaisesRegex(infra_state.Refused, "both"):
            infra_state.s3_credentials({"INFRA_R2_ACCESS_KEY_ID": "key-id"}, ACCOUNT, fake_fetch)

    def test_masks_only_on_a_runner(self):
        out = io.StringIO()
        infra_state.mask(["value-1"], {"GITHUB_ACTIONS": "true"}, out)  # not a real runner: nothing printed
        self.assertEqual(out.getvalue(), "")
        runner = {"GITHUB_ACTIONS": "true", "GITHUB_RUN_ID": "1", "RUNNER_TEMP": "/tmp"}
        infra_state.mask(["value-1", "", "value-2", "value-1"], runner, out)
        self.assertEqual(out.getvalue(), "::add-mask::value-1\n::add-mask::value-2\n")

    def test_mask_escapes_command_data(self):
        out = io.StringIO()
        runner = {"GITHUB_ACTIONS": "true", "GITHUB_RUN_ID": "1", "RUNNER_TEMP": "/tmp"}
        infra_state.mask(["a%b\nc\rd"], runner, out)
        self.assertEqual(out.getvalue(), "::add-mask::a%25b%0Ac%0Dd\n")

    def test_value_scalars_cover_every_value(self):
        values = dict(VALUES, access_owner_emails=["one" + AT + "example.invalid", "two" + AT + "example.invalid"])
        scalars = infra_state.value_scalars(values)
        self.assertEqual(
            scalars,
            [
                ACCOUNT,
                "one" + AT + "example.invalid",
                "two" + AT + "example.invalid",
                SENTINEL_EMAIL,
                SENTINEL_IDP,
                SENTINEL_IDP,
            ],
        )

    def test_sigv4_signs_path_style_requests_deterministically(self):
        now = datetime.datetime(2026, 10, 1, tzinfo=datetime.UTC)
        url = "https://example.invalid/infra-state/production/terraform.tfstate"
        first = infra_state.sigv4_headers("GET", url, ("key-id", "key-secret"), now=now)
        self.assertEqual(first, infra_state.sigv4_headers("GET", url, ("key-id", "key-secret"), now=now))
        self.assertTrue(
            first["authorization"].startswith("AWS4-HMAC-SHA256 Credential=key-id/20261001/auto/s3/aws4_request, ")
        )
        self.assertNotIn("key-secret", json.dumps(first))
        other = infra_state.sigv4_headers("GET", url, ("key-id", "other-secret"), now=now)
        self.assertNotEqual(first["authorization"], other["authorization"])

    def test_encrypted_state_detection(self):
        encrypted = {
            "serial": 1,
            "lineage": "l",
            "meta": {"key_provider.pbkdf2.state": "x"},
            "encrypted_data": "x",
            "encryption_version": "v0",
        }
        self.assertTrue(infra_state.encrypted_state(json.dumps(encrypted).encode()))
        self.assertFalse(infra_state.encrypted_state(json.dumps({"version": 4, "resources": []}).encode()))
        self.assertFalse(infra_state.encrypted_state(b"not json"))


class ChildEnvironment(InfraTestCase):
    def test_strips_everything_that_could_print_or_redirect(self):
        base = {
            "PATH": "/bin",
            "HOME": "/home/x",
            "TF_PLUGIN_CACHE_DIR": "/cache",
            "TF_LOG": "TRACE",
            "TF_LOG_PATH": "/tmp/log",
            "TF_ENCRYPTION": "fallback",
            "TF_CLI_ARGS_plan": "-x",
            "TF_VAR_access_owner_emails": "[]",
            "TF_WORKSPACE": "other",
            "AWS_PROFILE": "p",
            "AWS_ENDPOINT_URL": "u",
            "INFRA_STATE_PASSPHRASE": PASSPHRASE,
            "INFRA_TFVARS": "{}",
            "INFRA_R2_SECRET_ACCESS_KEY": "s",
        }
        env = infra_state.child_env(
            base,
            token=TOKEN,
            passphrase_value=PASSPHRASE,
            credentials=("k", "s"),
            s3_endpoint="https://example.invalid",
            data_dir=Path("/data"),
        )
        for name in (
            "TF_LOG",
            "TF_LOG_PATH",
            "TF_ENCRYPTION",
            "TF_CLI_ARGS_plan",
            "TF_VAR_access_owner_emails",
            "TF_WORKSPACE",
            "AWS_PROFILE",
            "AWS_ENDPOINT_URL",
            "INFRA_STATE_PASSPHRASE",
            "INFRA_TFVARS",
            "INFRA_R2_SECRET_ACCESS_KEY",
        ):
            with self.subTest(name=name):
                self.assertNotIn(name, env)
        self.assertEqual(env["PATH"], "/bin")
        self.assertEqual(env["TF_PLUGIN_CACHE_DIR"], "/cache")
        self.assertEqual(env["TF_VAR_state_passphrase"], PASSPHRASE)
        self.assertEqual((env["AWS_ACCESS_KEY_ID"], env["AWS_SECRET_ACCESS_KEY"]), ("k", "s"))
        self.assertEqual(env["AWS_ENDPOINT_URL_S3"], "https://example.invalid")
        self.assertEqual(env["TF_INPUT"], "0")

    def test_error_headlines_are_sanitised(self):
        log = "\n".join(
            [
                "Initializing...",
                f'│ Error: Invalid value for variable "emails" {SENTINEL_EMAIL}',
                f"Error: failed to read https://{ACCOUNT}.r2.cloudflarestorage.com/infra-state with {TOKEN}",
                f"Error: decryption failed: '{PASSPHRASE}'",
                f"  some detail {SENTINEL_EMAIL}",
            ]
        )
        lines = infra_state.error_headlines(log)
        self.assertEqual(len(lines), 3)
        self.assertTrue(all(line.startswith("Error: ") for line in lines))
        for secret in SECRETS:
            self.assertNotIn(secret, "\n".join(lines))


class Verdicts(InfraTestCase):
    def test_drift_exit_codes(self):
        self.assertEqual(infra_state.drift_exit(self.summary(plan((["no-op"], False)))), 0)
        self.assertEqual(infra_state.drift_exit(self.summary(plan((["update"], False)))), 2)
        self.assertEqual(infra_state.drift_exit(self.summary(plan((["no-op"], True)))), 2)  # an import is an action
        self.assertEqual(infra_state.drift_exit(self.summary(plan((["create"], False)))), 2)
        self.assertEqual(
            infra_state.drift_exit(self.summary(plan((["no-op"], False), outputs={"x": {"actions": ["create"]}}))), 2
        )
        for actions in (["delete"], ["delete", "create"], ["create", "delete"], ["forget"]):
            with self.subTest(actions=actions):
                self.assertEqual(infra_state.drift_exit(self.summary(plan((["no-op"], False), (actions, False)))), 3)

    def test_import_only_decision(self):
        decide = bootstrap_state.import_decision
        self.assertEqual(decide(self.summary(plan(*[(["no-op"], True)] * 3)), 3), "apply")
        self.assertEqual(
            decide(self.summary(plan((["no-op"], True), (["no-op"], False), (["no-op"], True))), 3), "apply"
        )
        self.assertEqual(decide(self.summary(plan(*[(["no-op"], False)] * 3)), 3), "done")
        # A new state has no outputs yet: creating them is part of the import-only apply.
        with_outputs = plan(*[(["no-op"], True)] * 3, outputs={"x": {"actions": ["create"]}})
        self.assertEqual(decide(self.summary(with_outputs), 3), "apply")
        outputs_only = plan(*[(["no-op"], False)] * 3, outputs={"x": {"actions": ["create"]}})
        self.assertEqual(decide(self.summary(outputs_only), 3), "apply")
        refused = {
            "import+update": plan((["no-op"], True), (["update"], True), (["no-op"], True)),
            "create": plan((["no-op"], True), (["no-op"], True), (["create"], False)),
            "update": plan((["no-op"], True), (["no-op"], True), (["update"], False)),
            "replace": plan((["no-op"], True), (["no-op"], True), (["delete", "create"], False)),
            "delete": plan((["no-op"], True), (["no-op"], True), (["delete"], False)),
            "forget": plan((["no-op"], True), (["no-op"], True), (["forget"], False)),
            "too few": plan((["no-op"], True), (["no-op"], True)),
            "output update": plan(*[(["no-op"], True)] * 3, outputs={"x": {"actions": ["update"]}}),
            "output delete": plan(*[(["no-op"], True)] * 3, outputs={"x": {"actions": ["delete"]}}),
        }
        for name, document in refused.items():
            with self.subTest(case=name):
                with self.assertRaises(bootstrap_state.NotImportOnly) as caught:
                    decide(self.summary(document), 3)
                for secret in SECRETS:
                    self.assertNotIn(secret, str(caught.exception))

    def test_final_check(self):
        bootstrap_state.final_check(0, self.summary(plan(*[(["no-op"], False)] * 3)), 3)
        with self.assertRaises(infra_state.Refused):
            bootstrap_state.final_check(2, self.summary(plan(*[(["no-op"], False)] * 3)), 3)
        with self.assertRaises(infra_state.Refused):
            bootstrap_state.final_check(
                0, self.summary(plan((["no-op"], False), (["update"], False), (["no-op"], False))), 3
            )


class PlanCommand(InfraTestCase):
    """infra_state.py plan as CI runs it: only the summary reaches stdout, and the exit code is the verdict."""

    def run_plan(self, document, plan_exit=0, extra_env=None):
        with self.fake_tofu_workspace({"TF_LOG": "TRACE", "TF_ENCRYPTION": "x"}) as (_, fake, parent, env):
            env.update(FAKE_PLAN=fake.fixture("plan", document), FAKE_PLAN_EXIT=str(plan_exit))
            env.update(extra_env or {})
            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                synthetic_configs(),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = infra_state.main(["plan", "--work-dir", str(parent)])
            # The run's own directory (values, plan, log) is removed; the given parent and its file are not.
            assert_parent_untouched(self, parent)
            return code, out.getvalue(), err.getvalue(), fake.calls()

    def test_no_changes(self):
        code, out, err, calls = self.run_plan(plan(*[(["no-op"], False)] * 3))
        self.assertEqual(code, 0)
        self.assertIn("no-op: 3", out)
        self.assert_clean(out + err)
        init, plan_call, show = calls
        self.assertEqual(init["args"][0], "init")
        self.assertIn("-backend-config=key=production/terraform.tfstate", init["args"])
        self.assertIn("-detailed-exitcode", plan_call["args"])
        self.assertEqual(show["args"][:2], ["show", "-json"])
        environment = plan_call["env"]
        self.assertEqual(environment["TF_VAR_state_passphrase"], PASSPHRASE)
        self.assertEqual(environment["AWS_ACCESS_KEY_ID"], TOKEN_ID)
        self.assertEqual(environment["AWS_SECRET_ACCESS_KEY"], hashlib.sha256(TOKEN.encode()).hexdigest())
        self.assertEqual(environment["AWS_ENDPOINT_URL_S3"], f"https://{ACCOUNT}.r2.cloudflarestorage.com")
        self.assertNotIn("TF_LOG", environment)
        self.assertNotIn("TF_ENCRYPTION", environment)
        self.assertNotIn("INFRA_TFVARS", environment)

    def test_drift_and_destroy(self):
        code, out, err, _ = self.run_plan(plan((["update"], False), (["no-op"], False)), plan_exit=2)
        self.assertEqual(code, 2)
        self.assertIn("update: 1", out)
        fingerprint = infra_state.plan_fingerprint(
            infra_state.summarize(plan((["update"], False), (["no-op"], False)))[0]
        )
        self.assertIn(f'"Infra apply" expect for this plan: update=1@{fingerprint}', out)
        self.assertIn("`cloudflare_zero_trust_access_policy.owner`", out)
        self.assert_clean(out + err)
        code, out, err, _ = self.run_plan(plan((["delete", "create"], False)), plan_exit=2)
        self.assertEqual(code, 3)
        self.assert_clean(out + err)

    def test_outputs_that_differ_from_the_configs_fail_with_names_only(self):
        changed = dict(OUTPUTS, access_aud={"value": {"app": "c" * 64}})
        code, out, err, _ = self.run_plan(plan((["no-op"], False), planned_outputs=changed))
        self.assertEqual(code, 5)
        self.assertIn("app/wrangler.toml: vars.ACCESS_AUDIENCE differs from access_aud", err)
        self.assertNotIn("c" * 64, out + err)
        self.assertNotIn(AUD, out + err)
        self.assert_clean(out + err)
        # A delete or replace still wins: exit 3.
        code, _, _, _ = self.run_plan(plan((["delete"], False), planned_outputs=changed), plan_exit=2)
        self.assertEqual(code, 3)

    def test_a_new_apps_application_is_drift_with_the_expect_line_not_a_mismatch(self):
        code, out, err, _ = self.run_plan(creates_new_app(), plan_exit=2)
        self.assertEqual(code, 2, err)
        self.assertIn("create: 1", out)
        self.assertNotIn("wrangler.toml", err)
        fingerprint = infra_state.plan_fingerprint(infra_state.summarize(creates_new_app())[0])
        self.assertIn(f'"Infra apply" expect for this plan: create=1,outputs=1@{fingerprint}', out)
        self.assert_clean(out + err)

    def test_keep_work_dir_keeps_the_log_but_never_the_values_or_the_plan(self):
        with self.fake_tofu_workspace() as (_, fake, parent, env):
            env["FAKE_PLAN"] = fake.fixture("plan", plan((["no-op"], False)))
            with (
                mock.patch.dict(os.environ, env, clear=True),
                synthetic_configs(),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(infra_state.main(["plan", "--work-dir", str(parent), "--keep-work-dir"]), 0)
            [run] = assert_parent_untouched(self, parent, keep_work_dir=True)
            self.assertEqual(sorted(p.name for p in run.iterdir() if p.is_file()), ["tofu.log"])

    def test_an_unclassified_tofu_change_is_never_clean(self):
        code, _, _, _ = self.run_plan(plan((["no-op"], False)), plan_exit=2)
        self.assertEqual(code, 2)

    def test_tofu_errors_print_sanitised_headlines_only(self):
        code, out, err, _ = self.run_plan(plan((["no-op"], False)), extra_env={"FAKE_PLAN_ERROR": "1"})
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("tofu plan failed", err)
        self.assertIn("Error: Invalid value for variable", err)
        self.assert_clean(out + err)

    def test_refuses_before_tofu_without_the_passphrase(self):
        code, _out, err, calls = self.run_plan(plan((["no-op"], False)), extra_env={"INFRA_STATE_PASSPHRASE": ""})
        self.assertEqual(code, 1)
        self.assertIn("no unencrypted fallback", err)
        self.assertEqual(calls, [])

    def test_a_refused_run_leaves_an_existing_work_dir_parent_alone(self):
        # The review's reproduction: no passphrase, --work-dir an existing directory. run_plan asserts that the
        # directory, its file and its mode survive; here also with tofu failing after the work dir exists.
        for extra in ({"INFRA_STATE_PASSPHRASE": ""}, {"FAKE_INIT_EXIT": "1"}, {"CLOUDFLARE_API_TOKEN": ""}):
            with self.subTest(case=sorted(extra)):
                code, _, _, _ = self.run_plan(plan((["no-op"], False)), extra_env=extra)
                self.assertEqual(code, 1)

    def test_masks_every_value_and_the_derived_credentials_on_a_runner(self):
        runner = {"GITHUB_ACTIONS": "true", "GITHUB_RUN_ID": "1", "RUNNER_TEMP": tempfile.gettempdir()}
        code, out, err, _ = self.run_plan(plan((["no-op"], False)), extra_env=runner)
        self.assertEqual(code, 0)
        masks = [line for line in out.splitlines() if line.startswith("::add-mask::")]
        # Every scalar inside INFRA_TFVARS (GitHub masks only the whole JSON string), then the derived pair.
        self.assertEqual(
            masks,
            [
                f"::add-mask::{value}"
                for value in (
                    ACCOUNT,
                    SENTINEL_EMAIL,
                    SENTINEL_IDP,
                    TOKEN_ID,
                    hashlib.sha256(TOKEN.encode()).hexdigest(),
                )
            ],
        )
        self.assertTrue(out.startswith("\n".join(masks) + "\n"), "masks are registered before anything else is printed")
        rest = "\n".join(line for line in out.splitlines() if not line.startswith("::add-mask::"))
        self.assert_clean(rest + err)


class Outputs(InfraTestCase):
    """The planned outputs against the apps' wrangler.toml files: field names and paths only, never a value."""

    def test_matching_outputs_have_no_problem(self):
        self.assertEqual(infra_state.output_problems(infra_state.planned_outputs(plan()), CONFIGS), [])

    def test_every_kind_of_difference_is_named(self):
        cases = {
            "aud": (dict(OUTPUTS, access_aud={"value": {}}), "vars.ACCESS_AUDIENCE differs"),
            "d1": (dict(OUTPUTS, d1_database_ids={"value": {"app": "db-id-2"}}), "database_id differs"),
            "r2": (dict(OUTPUTS, r2_bucket_names={"value": []}), "bucket_name is not in r2_bucket_names"),
            "missing": ({k: v for k, v in OUTPUTS.items() if k != "access_aud"}, "no output access_aud"),
            "unknown": (dict(OUTPUTS, access_aud={"value": None}), "not known before the apply"),
        }
        for name, (outputs, needle) in cases.items():
            with self.subTest(case=name):
                problems = infra_state.output_problems(
                    infra_state.planned_outputs(plan(planned_outputs=outputs)), CONFIGS
                )
                self.assertTrue(any(needle in problem for problem in problems), problems)
                for value in (AUD, "db-id-1", "db-id-2"):
                    self.assertNotIn(value, "\n".join(problems))

    def test_a_created_application_no_config_names_yet_passes_with_the_known_entries_checked(self):
        """A new app's Access application is created before its Worker names the AUD (README.md "Adding an app"): the
        entries the plan knows are still compared, and the unknown one is fine while no production config names it."""
        planned = infra_state.planned_outputs(creates_new_app())
        self.assertIs(planned["access_aud"]["new-app"], infra_state.UNKNOWN)
        self.assertEqual(planned["access_aud"]["app"], AUD)
        self.assertEqual(infra_state.output_problems(planned, CONFIGS), [])
        # A known entry that differs is still caught next to the unknown one.
        changed = dict(CREATED_AUD, access_aud=dict(CREATED_AUD["access_aud"], after={"app": "c" * 64}))
        problems = infra_state.output_problems(
            infra_state.planned_outputs(plan_at([(NEW_APP, ["create"], False)], changed, CREATED_AUD_PLANNED)), CONFIGS
        )
        self.assertEqual(problems, ["app/wrangler.toml: vars.ACCESS_AUDIENCE differs from access_aud for its Worker"])

    def test_a_config_that_names_a_created_application_or_database_fails_with_names_only(self):
        """Its AUD or id exists only after the apply, so the committed value cannot be the right one."""
        names_it = dict(CONFIGS, **{"new/wrangler.toml": {"name": "new-app", "vars": {"ACCESS_AUDIENCE": "0" * 64}}})
        problems = infra_state.output_problems(infra_state.planned_outputs(creates_new_app()), names_it)
        self.assertEqual(
            problems,
            [
                (
                    "new/wrangler.toml: vars.ACCESS_AUDIENCE names an Access application this plan "
                    "creates (its AUD is known only after the apply)"
                )
            ],
        )
        database = {
            "d1_database_ids": {"actions": ["update"], "after": {"app": "db-id-1"}, "after_unknown": {"new-db": True}}
        }
        planned = dict(OUTPUTS, d1_database_ids={"sensitive": False})
        binds_it = dict(
            CONFIGS,
            **{
                "new/wrangler.toml": {
                    "name": "new-app",
                    "d1_databases": [
                        {"database_name": "new-db", "database_id": "00000000-0000-0000-0000-000000000000"}
                    ],
                }
            },
        )
        problems = infra_state.output_problems(
            infra_state.planned_outputs(plan(outputs=database, planned_outputs=planned)), binds_it
        )
        self.assertEqual(
            problems,
            [
                (
                    "new/wrangler.toml: a d1_databases entry names a database this plan creates "
                    "(its id is known only after the apply)"
                )
            ],
        )
        for value in (AUD, "db-id-1"):
            self.assertNotIn(value, "\n".join(problems))

    def test_a_further_connection_audience_is_checked_against_its_own_key_and_empty_names_none(self):
        """A Worker's further Access connection (personal MCP's operations connections) has its own access_aud key,
        <worker>-<name>, which its <NAME>_ACCESS_AUDIENCE var must equal; empty until the exporter records it."""
        connection = "c" * 64
        outputs = dict(OUTPUTS, access_aud={"value": {"app": AUD, "app-ops-owner": connection}})
        planned = infra_state.planned_outputs(plan(planned_outputs=outputs))
        for value, expected in (
            (connection, []),
            ("", []),
            (
                "d" * 64,
                ["app/wrangler.toml: vars.OPS_OWNER_ACCESS_AUDIENCE differs from access_aud for its connection"],
            ),
            (AUD, ["app/wrangler.toml: vars.OPS_OWNER_ACCESS_AUDIENCE differs from access_aud for its connection"]),
        ):
            configs = dict(
                CONFIGS,
                **{
                    "app/wrangler.toml": dict(
                        CONFIGS["app/wrangler.toml"],
                        vars={
                            "ACCESS_AUDIENCE": AUD,
                            "OPS_OWNER_HOST": "app-ops-owner.example.test",
                            "OPS_OWNER_ACCESS_AUDIENCE": value,
                        },
                    )
                },
            )
            with self.subTest(value=value[:1]):
                problems = infra_state.output_problems(planned, configs)
                self.assertEqual(problems, expected)
                self.assertNotIn(connection, "\n".join(problems))
        # A connection whose application this plan creates: fine while empty, never once a value is committed.
        created = {
            "access_aud": {
                "actions": ["update"],
                "before": OUTPUTS["access_aud"]["value"],
                "after": OUTPUTS["access_aud"]["value"],
                "after_unknown": {"app-ops": True},
            }
        }
        planned = infra_state.planned_outputs(plan_at([(NEW_APP, ["create"], False)], created, CREATED_AUD_PLANNED))
        for value, expected in (
            ("", []),
            (
                "0" * 64,
                [
                    (
                        "app/wrangler.toml: vars.OPS_ACCESS_AUDIENCE names an Access "
                        "application this plan creates (its AUD is known only after the apply)"
                    )
                ],
            ),
        ):
            configs = dict(
                CONFIGS,
                **{
                    "app/wrangler.toml": dict(
                        CONFIGS["app/wrangler.toml"], vars={"ACCESS_AUDIENCE": AUD, "OPS_ACCESS_AUDIENCE": value}
                    )
                },
            )
            with self.subTest(created=value[:1]):
                self.assertEqual(infra_state.output_problems(planned, configs), expected)

    def test_outputs_unknown_in_any_other_way_are_not_known_before_the_apply(self):
        cases = {
            "wholly unknown": {"actions": ["update"], "after": None, "after_unknown": True},
            "no change entry": None,
            "a known key marked unknown too": dict(CREATED_AUD["access_aud"], after_unknown={"app": True}),
            "a nested unknown": dict(CREATED_AUD["access_aud"], after_unknown={"new-app": {"x": True}}),
            "an unknown list": {"actions": ["update"], "after": [], "after_unknown": [True]},
        }
        for name, change in cases.items():
            with self.subTest(case=name):
                outputs = {} if change is None else {"access_aud": change}
                planned = infra_state.planned_outputs(plan(outputs=outputs, planned_outputs=CREATED_AUD_PLANNED))
                problems = infra_state.output_problems(planned, CONFIGS)
                self.assertEqual(problems, ["an output is not known before the apply (a replaced object?)"])

    def test_a_recorded_client_digest_must_be_the_planned_one(self):
        digest = "e" * 64
        outputs = {"codex_gateway_client_digest": digest}
        self.assertEqual(infra_state.client_digest_problems(outputs, {}), [])
        self.assertEqual(infra_state.client_digest_problems({}, {}), [])
        self.assertEqual(infra_state.client_digest_problems(outputs, {"codex-gateway": digest}), [])
        self.assertEqual(
            infra_state.client_digest_problems(outputs, {"codex-gateway": "f" * 64}),
            ["config/resources.toml: access_client_digests.codex-gateway differs from codex_gateway_client_digest"],
        )
        dropped = "config/resources.toml: access_client_digests.codex-gateway names a token this plan does not keep"
        for planned in ({}, {"codex_gateway_client_digest": None}):
            with self.subTest(planned=planned):
                self.assertEqual(infra_state.client_digest_problems(planned, {"codex-gateway": digest}), [dropped])

    def test_the_digest_to_record_is_printed_until_recorded(self):
        digest = "e" * 64
        planned = dict(OUTPUTS, codex_gateway_client_digest={"sensitive": False, "value": digest})
        document = plan(planned_outputs=planned)
        notice = f'record in config/resources.toml [access_client_digests]: "codex-gateway" = "{digest}"'
        mismatch = [
            "config/resources.toml: access_client_digests.codex-gateway differs from codex_gateway_client_digest"
        ]
        cases = (
            ({}, [notice], []),
            ({"codex-gateway": "f" * 64}, [notice], mismatch),
            ({"codex-gateway": digest}, [], []),
        )
        for recorded, notices, problems in cases:
            with (
                self.subTest(recorded=recorded),
                synthetic_configs(),
                mock.patch.object(infra_state, "read_client_digests", lambda repo=None, value=recorded: value),
            ):
                self.assertEqual(infra_state.client_digest_notices(document), notices)
                self.assertEqual(infra_state.check_outputs(document, {}), problems)
        # Never anything but a digest.
        odd = plan(planned_outputs=dict(OUTPUTS, codex_gateway_client_digest={"value": "not-a-digest"}))
        with mock.patch.object(infra_state, "read_client_digests", lambda repo=None: {}):
            self.assertEqual(infra_state.client_digest_notices(odd), [])

    def test_a_created_databases_id_to_record_is_printed_until_recorded(self):
        database_id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
        document = plan(planned_outputs=dict(OUTPUTS, d1_database_ids={"value": {"app": database_id}}))
        notice = f'record in config/resources.toml [d1_databases]: "app" = "{database_id}"'
        for recorded, notices in (
            ({}, [notice]),
            ({"app": "f" * 8 + database_id[8:]}, [notice]),
            ({"app": database_id}, []),
        ):
            resources = {"d1_databases": recorded}
            with (
                self.subTest(recorded=recorded),
                mock.patch.object(infra_state, "load_resources", lambda repo=None, value=resources: value),
            ):
                self.assertEqual(infra_state.database_notices(document), notices)
        # Before the apply the id is unknown, and nothing but a well-formed id is ever printed.
        odd = plan(planned_outputs=dict(OUTPUTS, d1_database_ids={"value": {"app": "x"}}))
        with mock.patch.object(infra_state, "load_resources", lambda repo=None: {}):
            self.assertEqual(infra_state.database_notices(odd), [])

    def test_a_created_applications_id_and_aud_to_record_are_printed_until_recorded(self):
        app = 'cloudflare_zero_trust_access_application.owner["app"]'
        object_id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
        document = plan_at([(app, ["no-op"], False), (ADDRESSES[0], ["no-op"], False)])
        document["resource_changes"][0]["change"]["after"]["id"] = object_id
        id_notice = f'record in config/resources.toml [access_app_ids]: "app" = "{object_id}"'
        aud_notice = f'record in config/resources.toml [access_audiences]: "app" = "{AUD}"'
        cases = (
            (({}, {}), [id_notice, aud_notice]),
            (({"app": object_id}, {}), [aud_notice]),
            (({"app": "f" * 8 + object_id[8:]}, {"app": AUD}), [id_notice]),
            (({"app": object_id}, {"app": AUD}), []),
        )
        for recorded, notices in cases:
            with (
                self.subTest(recorded=recorded),
                synthetic_configs(),
                mock.patch.object(infra_state, "read_access_records", lambda repo=None, value=recorded: value),
            ):
                self.assertEqual(infra_state.access_app_notices(document), notices)
        # Before the apply a created application has no id yet; nothing but a well-formed id or AUD is ever printed.
        odd_aud = dict(OUTPUTS, access_aud={"value": {"app": "x"}})
        created = plan_at([(app, ["create"], False)], planned_outputs=odd_aud)
        odd = plan_at([(app, ["no-op"], False)], planned_outputs=odd_aud)
        odd["resource_changes"][0]["change"]["after"]["id"] = "not-an-id"
        with synthetic_configs(), mock.patch.object(infra_state, "read_access_records", lambda repo=None: ({}, {})):
            self.assertEqual(infra_state.access_app_notices(created), [])
            self.assertEqual(infra_state.access_app_notices(odd), [])

    def test_a_machine_applications_aud_to_record_is_printed_until_recorded(self):
        kv_aud = "c" * 64
        planned = dict(OUTPUTS, access_aud={"value": {**OUTPUTS["access_aud"]["value"], "kv-store": kv_aud}})
        document = plan_at([(ADDRESSES[0], ["no-op"], False)], planned_outputs=planned)
        notice = f'record in config/resources.toml [access_audiences]: "kv-store" = "{kv_aud}"'
        cases = (
            ({}, [notice]),
            ({"kv-store": "d" * 64}, [notice]),
            ({"kv-store": kv_aud}, []),
        )
        for recorded_auds, notices in cases:
            with (
                self.subTest(recorded_auds=recorded_auds),
                synthetic_configs(),
                mock.patch.object(
                    infra_state,
                    "read_access_records",
                    lambda repo=None, value=recorded_auds: ({}, value),
                ),
            ):
                self.assertEqual(infra_state.access_app_notices(document), notices)
        odd_planned = dict(OUTPUTS, access_aud={"value": {"kv-store": "not-an-aud"}})
        odd = plan_at([(ADDRESSES[0], ["no-op"], False)], planned_outputs=odd_planned)
        with synthetic_configs(), mock.patch.object(infra_state, "read_access_records", lambda repo=None: ({}, {})):
            self.assertEqual(infra_state.access_app_notices(odd), [])

    def test_without_tomllib_the_check_is_skipped_locally_and_refused_on_a_runner(self):
        with mock.patch.object(infra_state, "tomllib", None):
            with contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(infra_state.check_outputs(plan(), {}), [])
            self.assertIn("skipped", err.getvalue())
            runner = {"GITHUB_ACTIONS": "true", "GITHUB_RUN_ID": "1", "RUNNER_TEMP": "/tmp"}
            with self.assertRaisesRegex(infra_state.Refused, "3.11"):
                infra_state.check_outputs(plan(), runner)

    @unittest.skipIf(infra_state.tomllib is None, "needs Python 3.11+ (tomllib)")
    def test_the_real_production_configs_parse(self):
        configs = infra_state.read_wrangler_configs()
        self.assertEqual(sorted(configs), sorted(infra_state.WRANGLER_CONFIGS))
        self.assertTrue(all(config.get("name") for config in configs.values()))


BACKUP = "cloudflare_zero_trust_access_application.mail_hero_backup"
# The adopted account's legacy backup application; a new account has none (FROZEN_OBJECTS maps it to None), so the id
# gate is exercised with a synthetic id there.
BACKUP_ID = infra_state.FROZEN_OBJECTS[BACKUP] or "00000000-0000-4000-8000-00000000b4c0"


def fingerprint_of(document):
    return infra_state.plan_fingerprint(infra_state.summarize(document)[0])


def expect_for(document):
    """The expect text a reviewer who checked this plan's address table would dispatch with."""
    summary = infra_state.summarize(document)[0]
    return infra_state.format_expect(infra_state.plan_counts(summary), infra_state.plan_fingerprint(summary))


class ApplyGates(InfraTestCase):
    def test_expect_is_parsed_strictly_and_round_trips(self):
        fp = "0123456789ab"
        self.assertEqual(infra_state.parse_expect(f"import=5,outputs=3@{fp}"), ({"import": 5, "outputs": 3}, fp))
        self.assertEqual(
            infra_state.parse_expect(f" update=1  import+update=2 create=0 @{fp} "),
            ({"update": 1, "import+update": 2}, fp),
        )
        self.assertEqual(infra_state.parse_expect("none"), ({}, None))
        for text in (
            "",
            "   ",
            "import",
            "import=x",
            "import=1,import=2",
            "destroy=1",
            "import=5;outputs=3",
            "import=5,outputs=3",
            "import=5@",
            "import=5@0123",
            "import=5@0123456789AB",
            "create=0@" + fp,
            "none@" + fp,
        ):
            with self.subTest(text=text), self.assertRaises(infra_state.Refused):
                infra_state.parse_expect(text)
        for found in ({}, {"import": 5, "outputs": 3}, {"import+update": 1, "update": 2}):
            with self.subTest(found=found):
                parsed = infra_state.parse_expect(infra_state.format_expect(found, fp))
                self.assertEqual(parsed, (found, fp if found else None))

    def test_plan_counts(self):
        document = plan(
            (["no-op"], True),
            (["update"], True),
            (["no-op"], False),
            outputs={"x": {"actions": ["create"]}, "y": {"actions": ["no-op"]}},
        )
        self.assertEqual(
            infra_state.plan_counts(self.summary(document)), {"import": 1, "import+update": 1, "outputs": 1}
        )

    def test_the_fingerprint_binds_addresses_and_actions_not_values_or_order(self):
        base = plan_at(
            [(ADDRESSES[0], ["no-op"], True), (ADDRESSES[1], ["update"], False), (ADDRESSES[2], ["no-op"], False)]
        )
        fp = fingerprint_of(base)
        self.assertRegex(fp, r"^[0-9a-f]{12}$")
        reordered = dict(base, resource_changes=list(reversed(base["resource_changes"])))
        self.assertEqual(fingerprint_of(reordered), fp)
        drifted = dict(base, resource_drift=[{"address": ADDRESSES[2], "change": change(["update"])}])
        self.assertEqual(fingerprint_of(drifted), fp, "the changed-outside section moves by itself")
        other_values = json.loads(json.dumps(base).replace(SENTINEL_EMAIL, "x" + SENTINEL_EMAIL))
        self.assertEqual(fingerprint_of(other_values), fp, "values never enter the fingerprint")
        # Same counts (update=1), another object: a different fingerprint.
        same_counts = plan_at(
            [(ADDRESSES[0], ["no-op"], True), (ADDRESSES[1], ["no-op"], False), (ADDRESSES[2], ["update"], False)]
        )
        self.assertEqual(
            infra_state.plan_counts(self.summary(same_counts)), infra_state.plan_counts(self.summary(base))
        )
        self.assertNotEqual(fingerprint_of(same_counts), fp)
        self.assertNotEqual(fingerprint_of(dict(base, output_changes={"x": {"actions": ["create"]}})), fp)

    def test_types_outside_the_allowlist_and_data_sources(self):
        document = plan_at(
            [
                ("cloudflare_dns_record.x", ["create"], False),
                ('cloudflare_r2_bucket.app["a"]', ["update"], False),
                ("cloudflare_workers_script.y", ["no-op"], False),  # no action: not reported
            ]
        )
        document["resource_changes"].append(
            {"address": "data.cloudflare_zone.z", "mode": "data", "type": "cloudflare_zone", "change": change(["read"])}
        )
        self.assertEqual(
            infra_state.type_violations(document), ["a cloudflare_zone data source", "cloudflare_dns_record"]
        )
        document["resource_changes"][0]["type"] = f"weird {SENTINEL_EMAIL}"
        self.assertNotIn(SENTINEL_EMAIL, "".join(infra_state.type_violations(document)))

    def test_only_the_declared_platform_dns_instances_are_allowed(self):
        for address in (
            'cloudflare_dns_record.platform["runtime"]',
            'cloudflare_dns_record.platform["k3s-api"]',
            "cloudflare_dns_record.platform_services",
        ):
            with self.subTest(address=address):
                document = plan_at([(address, ["create"], False)])
                self.assertEqual(infra_state.type_violations(document), [])
        for address in ('cloudflare_dns_record.platform["unrelated"]', "cloudflare_dns_record.unrelated"):
            with self.subTest(rejected=address):
                document = plan_at([(address, ["create"], False)])
                self.assertEqual(infra_state.type_violations(document), ["cloudflare_dns_record"])

    def test_frozen_objects_may_be_imported_but_never_written(self):
        for actions, importing, frozen in (
            (["no-op"], False, []),
            (["no-op"], True, []),
            (["update"], False, [BACKUP]),
            (["update"], True, [BACKUP]),
            (["delete", "create"], False, [BACKUP]),
        ):
            with self.subTest(actions=actions, importing=importing):
                self.assertEqual(infra_state.frozen_violations(plan_at([(BACKUP, actions, importing)])), frozen)

    def frozen_by(self, address, actions, previous=None, before_id=None, import_id=None):
        document = plan_at([(address, actions, import_id is not None)])
        item = document["resource_changes"][0]
        if previous:
            item["previous_address"] = previous
        if before_id:
            item["change"]["before"]["id"] = before_id
        if import_id:
            item["change"]["importing"] = {"id": f"accounts/{ACCOUNT}/{import_id}"}
        return infra_state.frozen_violations(document)

    @mock.patch.dict(infra_state.FROZEN_OBJECTS, {BACKUP: BACKUP_ID})
    def test_frozen_objects_are_matched_by_previous_address_and_id(self):
        """A `moved` rename (or a for_each refactor) plus a change must not write to the backup app under a new name."""
        renamed = "cloudflare_zero_trust_access_application.backup"
        self.assertEqual(self.frozen_by(renamed, ["update"], previous=BACKUP), [BACKUP])
        self.assertEqual(
            self.frozen_by('cloudflare_zero_trust_access_application.owner["backup"]', ["update"], previous=BACKUP),
            [BACKUP],
        )
        self.assertEqual(self.frozen_by(renamed, ["update"], before_id=BACKUP_ID), [BACKUP])
        self.assertEqual(self.frozen_by(renamed, ["update"], import_id=BACKUP_ID), [BACKUP])  # import+update
        self.assertEqual(self.frozen_by(f'{BACKUP}["k"]', ["update"]), [BACKUP])
        # Moves and imports without a change only touch the state; other objects are not frozen.
        self.assertEqual(self.frozen_by(renamed, ["no-op"], previous=BACKUP), [])
        self.assertEqual(self.frozen_by(renamed, ["no-op"], import_id=BACKUP_ID), [])
        self.assertEqual(
            self.frozen_by(
                renamed, ["update"], previous="cloudflare_zero_trust_access_application.x", before_id="0000"
            ),
            [],
        )
        # The gate refuses the moved+update plan from the review (S3), whatever the expected counts say.
        moved = plan_at([(renamed, ["update"], False)])
        moved["resource_changes"][0]["previous_address"] = BACKUP
        with self.assertRaisesRegex(infra_state.Refused, "FROZEN") as caught:
            self.gate(moved, {"update": 1}, fingerprint_of(moved))
        self.assertNotIn(renamed, str(caught.exception))

    def gate(self, document, expected, fingerprint=None, allow=False, problems=()):
        infra_state.apply_gate(
            self.summary(document),
            document,
            expected,
            fingerprint if fingerprint is not None else fingerprint_of(document),
            allow_destructive=allow,
            problems=list(problems),
        )

    def test_the_gate_passes_exactly_the_expected_plan(self):
        imports = plan(*[(["no-op"], True)] * 2, outputs={"x": {"actions": ["create"]}})
        self.gate(imports, {"import": 2, "outputs": 1})
        refusals = {
            "other counts": (imports, {"import": 3, "outputs": 1}, None, False, (), "not the expected"),
            "missing outputs": (imports, {"import": 2}, None, False, (), "not the expected"),
            "other fingerprint": (imports, {"import": 2, "outputs": 1}, "0" * 12, False, (), "fingerprint"),
            "no fingerprint": (imports, {"import": 2, "outputs": 1}, "", False, (), "fingerprint"),
            "destructive": (plan((["delete"], False)), {"delete": 1}, None, False, (), "deletes, replaces or forgets"),
            "outputs differ": (imports, {"import": 2, "outputs": 1}, None, False, ("x",), "wrangler.toml"),
            "type": (
                plan_at([("cloudflare_dns_record.x", ["create"], False)]),
                {"create": 1},
                None,
                False,
                (),
                "ALLOWED_TYPES",
            ),
            "frozen": (plan_at([(BACKUP, ["update"], False)]), {"update": 1}, None, False, (), "FROZEN"),
        }
        for name, (document, expected, fingerprint, allow, problems, needle) in refusals.items():
            with self.subTest(case=name):
                with self.assertRaisesRegex(infra_state.Refused, needle) as caught:
                    self.gate(document, expected, fingerprint, allow, problems)
                self.assertEqual(isinstance(caught.exception, infra_state.Destructive), name == "destructive")
                for secret in SECRETS:
                    self.assertNotIn(secret, str(caught.exception))

    def test_a_confirmed_dispatch_lifts_only_the_destructive_gate(self):
        replace = plan((["delete", "create"], False))
        self.gate(replace, {"replace": 1}, allow=True)
        with self.assertRaisesRegex(infra_state.Refused, "not the expected"):
            self.gate(replace, {"update": 1}, allow=True)
        with self.assertRaisesRegex(infra_state.Refused, "FROZEN"):
            self.gate(plan_at([(BACKUP, ["delete"], False)]), {"delete": 1}, allow=True)


# What "Infra apply" runs in: a GitHub Actions runner, the workflow of that name, dispatched on main.
APPLY_CONTEXT = {
    "GITHUB_ACTIONS": "true",
    "GITHUB_RUN_ID": "1",
    "RUNNER_TEMP": tempfile.gettempdir(),
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_WORKFLOW": "Infra apply",
}
# What "Infra auto apply" runs in: the same runner, that workflow, started on main by a reconcile run.
AUTO_CONTEXT = dict(APPLY_CONTEXT, GITHUB_EVENT_NAME="workflow_run", GITHUB_WORKFLOW="Infra auto apply")
ENCRYPTED_STATE = json.dumps(
    {
        "serial": 7,
        "lineage": "l",
        "meta": {"key_provider.pbkdf2.state": "salt"},
        "encrypted_data": "x",
        "encryption_version": "v0",
    }
).encode()


class ApplyCommand(InfraTestCase):
    """infra_state.py apply as "Infra apply" runs it, with a fake tofu and an in-memory state bucket."""

    def run_apply(
        self, first, *, verify=None, expect=None, extra_env=None, bucket=None, first_exit=2, context=None, argv=()
    ):
        bucket = {"production/terraform.tfstate": ENCRYPTED_STATE} if bucket is None else bucket
        requests = []
        with self.fake_tofu_workspace(APPLY_CONTEXT if context is None else context) as (_, fake, parent, env):
            if expect is not False:  # False: no expect at all, as "Infra auto apply" runs it
                env["INFRA_APPLY_EXPECT"] = expect_for(first) if expect is None else expect
            env.update(
                FAKE_PLAN_APPLY=fake.fixture("apply", first),
                FAKE_PLAN_VERIFY=fake.fixture("verify", verify or plan(*[(["no-op"], False)] * 2)),
                FAKE_PLAN_EXIT_APPLY=str(first_exit),
                FAKE_PLAN_EXIT_VERIFY="0",
            )
            env.update(extra_env or {})
            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                synthetic_configs(),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                mock.patch.object(infra_state, "s3_request", self.bucket_s3(bucket, requests)),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = infra_state.main(["apply", "--work-dir", str(parent), *argv])
            assert_parent_untouched(self, parent)
            return code, out.getvalue(), err.getvalue(), fake.calls(), bucket, requests

    def run_auto(self, first, **options):
        """`apply --auto` as "Infra auto apply" runs it; also returns what it wrote to the GitHub output."""
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            options.setdefault("context", AUTO_CONTEXT)
            result = self.run_apply(
                first,
                expect=False,
                argv=("--auto", "--github-output", str(output), *options.pop("argv", ())),
                **options,
            )
            return (*result, output.read_text() if output.exists() else "")

    def imports(self):
        return plan(*[(["no-op"], True)] * 2, outputs={"x": {"actions": ["create"]}})

    def test_backs_up_gates_applies_the_saved_plan_and_verifies(self):
        code, out, err, calls, bucket, requests = self.run_apply(self.imports(), extra_env={"GITHUB_RUN_ID": "42"})
        self.assertEqual(code, 0, err)
        self.assertEqual([c["args"][0] for c in calls], ["init", "plan", "show", "apply", "plan", "show"])
        self.assertEqual(calls[3]["args"][-1].rsplit("/", 1)[-1], "apply.tfplan")
        self.assertIn("-json", calls[3]["args"])
        [backup] = [key for key in bucket if key.startswith("backups/")]
        self.assertRegex(backup, r"^backups/production/terraform\.tfstate\.\d{8}T\d{6}Z-run42$")
        self.assertEqual(bucket[backup], ENCRYPTED_STATE)
        # The copy is written before tofu starts, never over an existing key, and read back.
        self.assertEqual(
            [r[:2] for r in requests],
            [("GET", "production/terraform.tfstate"), ("HEAD", backup), ("PUT", backup), ("GET", backup)],
        )
        self.assertIn("every gate passed", out)
        self.assertIn("apply: done", out)
        self.assert_clean(out + err)

    def test_applies_a_new_apps_application_whose_aud_no_config_names_yet(self):
        """README.md "Adding an app": the create passes the outputs check and the verify plan knows the new AUD."""
        verify = plan(*[(["no-op"], False)] * 2)
        verify["planned_values"]["outputs"] = dict(
            OUTPUTS, access_aud={"value": dict(OUTPUTS["access_aud"]["value"], **{"new-app": "d" * 64})}
        )
        code, out, err, calls, _, _ = self.run_apply(creates_new_app(), verify=verify)
        self.assertEqual(code, 0, err)
        self.assertEqual([c["args"][0] for c in calls], ["init", "plan", "show", "apply", "plan", "show"])
        self.assertIn("apply: done", out)
        self.assertNotIn("d" * 64, out + err)
        self.assert_clean(out + err)

    def test_failed_apply_reports_only_gated_resource_and_numeric_provider_status(self):
        diagnostic = {
            "@module": "tofu.ui",
            "type": "diagnostic",
            "@message": TOKEN,
            "diagnostic": {
                "severity": "error",
                "summary": TOKEN,
                "address": ADDRESSES[0],
                "detail": f'POST "{infra_state.API}/accounts/{ACCOUNT}/access/policies": '
                "403 Forbidden "
                + json.dumps({"errors": [{"code": 10000, "message": SENTINEL_EMAIL}], "result": {"token": TOKEN}}),
                "snippet": {"code": PASSPHRASE},
            },
        }
        code, out, err, calls, _, _ = self.run_apply(
            self.imports(), extra_env={"FAKE_APPLY_EXIT": "1", "FAKE_APPLY_DIAGNOSTICS": json.dumps([diagnostic])}
        )
        self.assertEqual(code, 1)
        self.assertIn("tofu apply failed", err)
        record = json.loads(
            next(line.split("tofu diagnostic ", 1)[1] for line in err.splitlines() if "tofu diagnostic " in line)
        )
        self.assertEqual(record, {"resource": ADDRESSES[0], "http_status": 403, "api_codes": [10000]})
        self.assertEqual([call["args"][0] for call in calls], ["init", "plan", "show", "apply"])
        self.assertIn("-json", calls[-1]["args"])
        self.assert_clean(out + err)
        self.assertNotIn(infra_state.API, out + err)

    def test_refusals_never_apply(self):
        cases = {
            "other counts": {"expect": "import=3,outputs=1@" + "0" * 12},
            "other fingerprint": {"expect": "import=2,outputs=1@" + "0" * 12},
            "counts without a fingerprint": {"expect": "import=2,outputs=1"},
            "no expect": {"expect": ""},
            "bad confirm": {"extra_env": {"INFRA_CONFIRM_DESTRUCTIVE": "yes"}},
            "outputs differ": {
                "first": plan(
                    *[(["no-op"], True)] * 2,
                    outputs={"x": {"actions": ["create"]}},
                    planned_outputs=dict(OUTPUTS, d1_database_ids={"value": {}}),
                )
            },
            "unencrypted state": {"bucket": {"production/terraform.tfstate": b'{"version": 4, "resources": []}'}},
            "no state": {"bucket": {}},
        }
        taken = {
            "production/terraform.tfstate": ENCRYPTED_STATE,
            "backups/production/terraform.tfstate.20261001T120000Z-run7": b"older",
        }
        cases["backup key taken"] = {"bucket": taken, "extra_env": {"GITHUB_RUN_ID": "7"}}
        noon = datetime.datetime(2026, 10, 1, 12, 0, 0, tzinfo=datetime.UTC)
        with mock.patch.object(infra_state, "utc_now", lambda: noon):
            self.check_refusals(cases)
        self.assertEqual(taken["backups/production/terraform.tfstate.20261001T120000Z-run7"], b"older")

    def check_refusals(self, cases):
        for name, options in cases.items():
            with self.subTest(case=name):
                first = options.pop("first", self.imports())
                code, out, err, calls, bucket, _ = self.run_apply(first, **options)
                self.assertEqual(code, 1)
                self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])
                self.assert_clean(out + err)
                early = ("unencrypted state", "no state", "no expect", "bad confirm", "counts without a fingerprint")
                if name in early:
                    self.assertFalse([key for key in bucket if key.startswith("backups/")])
                if name in (*early, "backup key taken"):
                    self.assertEqual(calls, [])

    def test_a_destructive_plan_needs_the_confirmation(self):
        replace = plan((["delete", "create"], False))
        code, _out, err, calls, _, _ = self.run_apply(replace)
        self.assertEqual(code, 3)
        self.assertIn("delete-replace-forget", err)
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])
        code, _out, err, calls, _, _ = self.run_apply(
            replace, extra_env={"INFRA_CONFIRM_DESTRUCTIVE": "delete-replace-forget"}
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(len([c for c in calls if c["args"][:1] == ["apply"]]), 1)

    def test_nothing_to_apply(self):
        code, out, err, calls, _, _ = self.run_apply(plan(*[(["no-op"], False)] * 2), expect="none", first_exit=0)
        self.assertEqual(code, 0, err)
        self.assertIn("nothing to apply", out)
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])

    def test_a_handoff_to_an_unexpected_recipient_refuses_before_the_apply_reads_anything(self):
        env = {
            "GITHUB_ACTIONS": "true",
            "GITHUB_WORKFLOW": "Infra apply",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "VPS_BOOTSTRAP_CERT": "-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----\n",
            "VPS_BOOTSTRAP_CERT_SHA256": "0" * 64,
        }
        with (
            mock.patch.object(infra_state, "require_apply_context"),
            mock.patch.object(infra_state, "read_values_argument", side_effect=AssertionError("read")),
            self.assertRaisesRegex(infra_state.Refused, "^PLATFORM_EXPORT_RECIPIENT_MISMATCH$"),
        ):
            infra_state.command_apply(mock.Mock(var_file=None, expect="none", work_dir=None), env)

    def test_a_handoff_without_an_expected_fingerprint_refuses_before_the_apply_reads_anything(self):
        env = {
            "GITHUB_ACTIONS": "true",
            "GITHUB_WORKFLOW": "Infra apply",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "VPS_BOOTSTRAP_CERT": "-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----\n",
            "VPS_BOOTSTRAP_CERT_SHA256": "",
        }
        with (
            mock.patch.object(infra_state, "require_apply_context"),
            mock.patch.object(infra_state, "read_values_argument", side_effect=AssertionError("read")),
            self.assertRaisesRegex(infra_state.Refused, "^PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED$"),
        ):
            infra_state.command_apply(mock.Mock(var_file=None, expect="none", work_dir=None), env)

    def test_a_handoff_asked_for_without_a_recipient_key_refuses_before_the_apply_reads_anything(self):
        """export_handoff while the production variable is empty (infra-apply.yml then passes VPS_BOOTSTRAP_CERT
        empty) refuses instead of applying and skipping the export."""
        env = {
            "GITHUB_ACTIONS": "true",
            "GITHUB_WORKFLOW": "Infra apply",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "INFRA_EXPORT_HANDOFF": "true",
            "VPS_BOOTSTRAP_CERT": "",
        }
        for code, fingerprint in (
            ("PLATFORM_EXPORT_RECIPIENT_MISSING", "0" * 64),
            ("PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED", ""),
        ):
            with (
                self.subTest(code=code),
                mock.patch.object(infra_state, "require_apply_context"),
                mock.patch.object(infra_state, "read_values_argument", side_effect=AssertionError("read")),
                self.assertRaisesRegex(infra_state.Refused, f"^{code}$"),
            ):
                infra_state.command_apply(
                    mock.Mock(var_file=None, expect="none", work_dir=None),
                    {**env, "VPS_BOOTSTRAP_CERT_SHA256": fingerprint},
                )

    def test_export_platform_credentials_handoff_and_error_branch(self):
        session = mock.Mock()
        infra_state.export_platform_credentials(session, {})
        import platform_export

        calls = []
        with mock.patch.object(
            platform_export,
            "encrypted_export",
            side_effect=lambda sess, env, fetch, infra_dir, output_name="platform_bootstrap": calls.append(output_name),
        ):
            infra_state.export_platform_credentials(
                session,
                {"VPS_BOOTSTRAP_CERT": "cert-pem", "CLOUDFLARE_API_TOKEN": TOKEN},
            )
        self.assertEqual(
            calls,
            [
                "platform_bootstrap",
                "platform_services_bootstrap",
                "codex_gateway_bootstrap",
                "k3s_api_bootstrap",
                "kv_store_bootstrap",
                "personal_mcp_automation_bootstrap",
                "personal_mcp_ops_bootstrap",
                "platform_ops_bootstrap",
                "tasks_mac_bootstrap",
            ],
        )
        # Every sensitive output is exported to its own artifact, and nothing else is.
        self.assertEqual(list(platform_export.ARTIFACTS), calls)
        public = {*infra_state.PUBLIC_OUTPUTS, *infra_state.CLIENT_DIGEST_OUTPUTS.values()}
        self.assertEqual(set(infra_state.OUTPUTS) - public, set(calls))

        for err_exc in (platform_export.ExportFailed("bad"), OSError("io")):
            with (
                self.subTest(exc=type(err_exc).__name__),
                mock.patch.object(platform_export, "encrypted_export", side_effect=err_exc),
                self.assertRaisesRegex(infra_state.Refused, "platform credential export failed"),
            ):
                infra_state.export_platform_credentials(
                    session,
                    {"VPS_BOOTSTRAP_CERT": "cert-pem", "CLOUDFLARE_API_TOKEN": TOKEN},
                )

    def test_an_unclassified_tofu_change_is_never_applied(self):
        code, _, err, calls, _, _ = self.run_apply(plan(*[(["no-op"], False)] * 2), expect="none", first_exit=2)
        self.assertEqual(code, 1)
        self.assertIn("does not classify", err)
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])

    def test_a_verify_plan_with_changes_fails_after_the_apply(self):
        code, _out, err, calls, _, _ = self.run_apply(
            self.imports(), verify=plan((["update"], False), (["no-op"], False))
        )
        self.assertEqual(code, 1)
        self.assertIn('not "No changes"', err)
        self.assertEqual(len([c for c in calls if c["args"][:1] == ["apply"]]), 1)

    def test_runs_only_in_the_apply_workflow_dispatched_on_main(self):
        """A local run (the one-word slip apply-for-plan) or any other ref, event or workflow refuses before the values,
        the token, a request or tofu; accident-proofing, not a security boundary (README.md "Apply")."""
        contexts = {
            "local": {},
            "branch": dict(APPLY_CONTEXT, GITHUB_REF="refs/heads/iac-p4"),
            "push": dict(APPLY_CONTEXT, GITHUB_EVENT_NAME="push"),
            "another workflow": dict(APPLY_CONTEXT, GITHUB_WORKFLOW="CI and deploy"),
            # The reconcile prints the expect line and never applies, even with its removed reviewed-apply input set.
            "reconcile": dict(
                APPLY_CONTEXT, GITHUB_WORKFLOW="Personal cloud reconcile", INFRA_REVIEWED_APPLY="reviewed-plan"
            ),
            "not a runner": {k: v for k, v in APPLY_CONTEXT.items() if k != "GITHUB_ACTIONS"},
        }
        for name, context in contexts.items():
            with (
                self.subTest(context=name),
                mock.patch.object(infra_state, "Session", side_effect=AssertionError("no Session")),
            ):
                code, out, err, calls, bucket, requests = self.run_apply(self.imports(), context=context)
                self.assertEqual(code, 1)
                self.assertIn('runs only in the "Infra apply" workflow dispatched on main', err)
                self.assertEqual((calls, requests), ([], []))
                self.assertEqual(list(bucket), ["production/terraform.tfstate"])
                self.assertNotIn("::add-mask::", out)

    def test_auto_applies_a_plan_that_removes_nothing_with_every_other_gate(self):
        code, out, err, calls, bucket, requests, output = self.run_auto(
            self.imports(), extra_env={"GITHUB_RUN_ID": "9"}
        )
        self.assertEqual(code, 0, err)
        self.assertEqual([c["args"][0] for c in calls], ["init", "plan", "show", "apply", "plan", "show"])
        [backup] = [key for key in bucket if key.startswith("backups/")]
        self.assertRegex(backup, r"-run9$")
        self.assertEqual([r[:2] for r in requests][1:], [("HEAD", backup), ("PUT", backup), ("GET", backup)])
        self.assertIn("every gate passed", out)
        self.assertEqual(output, "state=applied\n")
        self.assert_clean(out + err)
        # Its own plan is its expect; the outputs check still refuses.
        differ = plan(
            *[(["no-op"], True)] * 2,
            outputs={"x": {"actions": ["create"]}},
            planned_outputs=dict(OUTPUTS, d1_database_ids={"value": {}}),
        )
        code, out, err, calls, _, _, output = self.run_auto(differ)
        self.assertEqual((code, output), (1, ""))
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])

    def test_auto_holds_a_plan_that_deletes_replaces_or_forgets_without_a_backup(self):
        for first in (plan((["delete", "create"], False)), plan((["delete"], False)), plan((["forget"], False))):
            with self.subTest(actions=first["resource_changes"][0]["change"]["actions"]):
                code, out, err, calls, bucket, requests, output = self.run_auto(first)
                self.assertEqual(code, 0, err)
                self.assertEqual([c["args"][0] for c in calls], ["init", "plan", "show"])
                self.assertEqual(list(bucket), ["production/terraform.tfstate"])
                self.assertFalse([r for r in requests if r[0] in ("HEAD", "PUT")])
                self.assertIn('"status": "held_destructive"', out)
                self.assertIn('dispatch "Infra apply"', out)
                self.assertEqual(output, "state=held\n")
                self.assert_clean(out + err)

    def test_auto_holds_a_plan_that_creates_again_an_object_gone_outside_opentofu(self):
        """A database or bucket deleted outside OpenTofu plans as a create: applied, it would come back empty."""
        gone = plan((["create"], False))
        gone["resource_drift"] = [{"address": ADDRESSES[0], "mode": "managed", "change": {"actions": ["delete"]}}]
        code, out, err, calls, bucket, _, output = self.run_auto(gone)
        self.assertEqual(code, 0, err)
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])
        self.assertEqual(list(bucket), ["production/terraform.tfstate"])
        self.assertIn('"status": "held_vanished"', out)
        self.assertEqual(output, "state=held\n")
        # Drift that changed an object in place, or a data source, is not a vanished object.
        for drift in (
            [{"address": ADDRESSES[0], "mode": "managed", "change": {"actions": ["update"]}}],
            [{"address": "data.x.y", "mode": "data", "change": {"actions": ["delete"]}}],
            "not a list",
        ):
            with self.subTest(drift=drift):
                self.assertEqual(infra_state.vanished({"resource_drift": drift}), 0)
        self.assertEqual(infra_state.vanished(None), 0)

    def test_auto_with_nothing_to_apply_writes_nothing(self):
        code, out, err, calls, bucket, _, output = self.run_auto(plan(*[(["no-op"], False)] * 2), first_exit=0)
        self.assertEqual(code, 0, err)
        self.assertIn("nothing to apply", out)
        self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])
        self.assertEqual(list(bucket), ["production/terraform.tfstate"])
        self.assertEqual(output, "state=in_sync\n")

    def test_auto_runs_only_in_its_workflow_without_the_dispatchs_inputs(self):
        cases = {
            "the reviewed workflow": ({"context": APPLY_CONTEXT}, 'runs only in the "Infra auto apply" workflow'),
            "a dispatch": (
                {"context": dict(AUTO_CONTEXT, GITHUB_EVENT_NAME="workflow_dispatch")},
                'runs only in the "Infra auto apply" workflow',
            ),
            "a branch": ({"context": dict(AUTO_CONTEXT, GITHUB_REF="refs/heads/x")}, "runs only in"),
            "an expect": ({"extra_env": {"INFRA_APPLY_EXPECT": "none"}}, "takes no expect"),
            "a confirmation": (
                {"extra_env": {"INFRA_CONFIRM_DESTRUCTIVE": "delete-replace-forget"}},
                "takes no expect",
            ),
            "a handoff": ({"extra_env": {"VPS_BOOTSTRAP_CERT": "cert"}}, "takes no expect"),
            "an expect argument": ({"argv": ("--expect", "none")}, "takes no expect"),
        }
        for name, (options, message) in cases.items():
            with self.subTest(case=name):
                code, _out, err, calls, bucket, _requests, output = self.run_auto(self.imports(), **options)
                self.assertEqual(code, 1)
                self.assertIn(message, err)
                self.assertFalse([c for c in calls if c["args"][:1] == ["apply"]])
                self.assertEqual(list(bucket), ["production/terraform.tfstate"])
                self.assertEqual(output, "")
        # The reviewed apply never runs in the automatic workflow.
        code, _, err, calls, _, _ = self.run_apply(self.imports(), context=AUTO_CONTEXT)
        self.assertEqual((code, calls), (1, []))
        self.assertIn('runs only in the "Infra apply" workflow', err)

    def test_masks_every_value_on_a_runner(self):
        code, out, err, _, _, _ = self.run_apply(self.imports())
        self.assertEqual(code, 0, err)
        self.assertTrue(out.startswith("::add-mask::"))
        self.assert_clean(out + err)


class ReconcileCommand(InfraTestCase):
    """infra_state.py reconcile as "Personal cloud reconcile" runs it: a plan it does not repair ends with the
    "Infra apply" inputs that apply exactly that plan, and nothing is saved or written."""

    def run_reconcile(self, document, plan_exit=2, *, check_only=True, verify=None, verify_exit=0):
        bucket = {"production/terraform.tfstate": ENCRYPTED_STATE}
        requests = []
        with self.fake_tofu_workspace() as (root, fake, _, env):
            summary_file, output_file = root / "summary.md", root / "output.txt"
            env.update(
                GITHUB_ACTIONS="true",
                GITHUB_RUN_ID="1",
                RUNNER_TEMP=str(root),
                GITHUB_WORKFLOW="Personal cloud reconcile",
                GITHUB_REF="refs/heads/main",
                GITHUB_EVENT_NAME="workflow_dispatch",
                GITHUB_STEP_SUMMARY=str(summary_file),
                FAKE_PLAN=fake.fixture("reconcile", document),
                FAKE_PLAN_EXIT=str(plan_exit),
                FAKE_PLAN_VERIFY=fake.fixture("verify", verify or plan(*[(["no-op"], False)] * 2)),
                FAKE_PLAN_EXIT_VERIFY=str(verify_exit),
            )
            argv = ["reconcile", "--github-output", str(output_file)]
            if check_only:
                argv.insert(1, "--check-only")
            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                synthetic_configs(),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                mock.patch.object(infra_state, "s3_request", self.bucket_s3(bucket, requests)),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = infra_state.main(argv)
            if check_only:
                self.assertEqual(requests, [])  # no saved plan, no state backup
                self.assertNotIn("apply", [call["args"][0] for call in fake.calls()])
            output = output_file.read_text() if output_file.exists() else ""
            return code, out.getvalue(), err.getvalue(), summary_file.read_text(), output, fake.calls(), requests

    @staticmethod
    def repairable_dns_plan() -> dict:
        tunnel_id = "11111111-1111-1111-1111-111111111111"
        before = {
            "id": "dns-runtime",
            "zone_id": "zone-1",
            "name": "runtime.example.invalid",
            "type": "CNAME",
            "proxied": False,
            "content": f"{tunnel_id}.cfargotunnel.com",
            "ttl": 1,
        }
        after = dict(before, proxied=True)
        return {
            "format_version": "1.2",
            "variables": {"state_passphrase": {"value": PASSPHRASE}, "account_id": {"value": ACCOUNT}},
            "resource_changes": [
                {
                    "address": 'cloudflare_dns_record.platform["runtime"]',
                    "mode": "managed",
                    "type": "cloudflare_dns_record",
                    "change": {"actions": ["update"], "before": before, "after": after},
                }
            ],
            "output_changes": {},
            "planned_values": {
                "outputs": OUTPUTS,
                "root_module": {
                    "resources": [
                        {
                            "address": "cloudflare_zero_trust_tunnel_cloudflared.platform_services",
                            "values": {"id": tunnel_id},
                        }
                    ],
                },
            },
        }

    def expect_line(self, text):
        [line] = [line for line in text.splitlines() if '"Infra apply" expect for this plan: ' in line]
        return line.split(": ", 2)[2].split(";", 1)[0]

    def dispatch_line(self, text):
        """The copy-ready dispatch the summary names, or None."""
        lines = [line for line in text.splitlines() if "gh workflow run" in line]
        self.assertLessEqual(len(lines), 1, lines)
        if not lines:
            return None
        self.assertIn("only while main is still this summary's Source", lines[0])
        return lines[0].split("`")[1]

    def test_a_manual_plan_prints_the_expect_that_infra_apply_accepts(self):
        document = plan((["update"], False), (["no-op"], False))
        code, out, err, summary, output, _, _ = self.run_reconcile(document)
        self.assertEqual(code, 2, err)
        self.assertEqual(output, "state=needs_manual\n")
        self.assertIn("`cloudflare_zero_trust_access_policy.owner`", summary)
        expect = self.expect_line(summary)
        self.assertEqual(expect, self.expect_line(out))
        # The same text a reviewer of this address table would dispatch, and it passes Infra apply's gate.
        self.assertEqual(expect, expect_for(document))
        infra_state.apply_gate(
            infra_state.summarize(document)[0],
            document,
            *infra_state.parse_expect(expect),
            allow_destructive=False,
            problems=[],
        )
        self.assertNotIn("confirm_destructive", summary)
        self.assertNotIn("plan_key", out + summary + output)
        self.assert_clean(out + err + summary)
        # The same expect as a command to copy, and nothing else.
        self.assertEqual(self.dispatch_line(summary), f"gh workflow run infra-apply.yml --ref main -f expect={expect}")
        self.assertEqual(self.dispatch_line(out), self.dispatch_line(summary))

    def test_a_destructive_plan_names_the_confirmation_too(self):
        document = plan((["delete"], False), (["no-op"], False))
        code, _, _, summary, output, _, _ = self.run_reconcile(document)
        self.assertEqual(code, 2)
        self.assertEqual(output, "state=needs_manual\n")
        expect = self.expect_line(summary)
        self.assertEqual(expect, expect_for(document))
        self.assertIn(f"; confirm_destructive {infra_state.CONFIRM_PHRASE} only if", summary)
        # The copy-ready dispatch leaves the confirmation out: dispatched as it is, Infra apply refuses the plan.
        command = self.dispatch_line(summary)
        self.assertEqual(command, f"gh workflow run infra-apply.yml --ref main -f expect={expect}")
        self.assertNotIn("confirm_destructive", command)
        self.assertNotIn(infra_state.CONFIRM_PHRASE, command)
        with self.assertRaises(infra_state.Destructive):
            infra_state.apply_gate(
                infra_state.summarize(document)[0],
                document,
                *infra_state.parse_expect(command.split("-f expect=", 1)[1]),
                allow_destructive=False,
                problems=[],
            )
        infra_state.apply_gate(
            infra_state.summarize(document)[0],
            document,
            *infra_state.parse_expect(expect),
            allow_destructive=True,
            problems=[],
        )

    def test_a_plan_infra_apply_would_refuse_says_so_instead_of_an_expect(self):
        changed = dict(OUTPUTS, access_aud={"value": {"app": "c" * 64}})
        code, _, _, summary, output, _, _ = self.run_reconcile(plan((["update"], False), planned_outputs=changed))
        self.assertEqual(code, 2)
        self.assertEqual(output, "state=needs_manual\n")
        self.assertIn('"Infra apply" would refuse this plan', summary)
        self.assertNotIn("expect for this plan", summary)
        self.assertIsNone(self.dispatch_line(summary))

    def test_no_changes_print_no_expect(self):
        code, out, _, summary, output, _, _ = self.run_reconcile(plan(*[(["no-op"], False)] * 2), plan_exit=0)
        self.assertEqual(code, 0)
        self.assertEqual(output, "state=in_sync\n")
        self.assertNotIn("Infra apply", out + summary)
        self.assertNotIn("gh workflow run", out + summary)

    def test_the_copy_ready_dispatch_carries_the_expect_alone(self):
        """Built only from the expect a plan's non-refused instruction names: never the destructive confirmation, the
        handoff export or its recipient, whatever the plan."""
        for rows in (
            [(["update"], False)],
            [(["delete"], False), (["no-op"], False)],
            [(["delete", "create"], False)],
            [(["forget"], False)],
            [(["no-op"], True), (["update"], True), (["create"], False)],
        ):
            document = plan(*rows, outputs=CREATED_AUD)
            summary = infra_state.summarize(document)[0]
            command = infra_state.dispatch_command(summary)
            with self.subTest(rows=rows):
                self.assertEqual(
                    command, "gh workflow run infra-apply.yml --ref main -f expect=" + expect_for(document)
                )
                self.assertEqual(command.count(" -f "), 1)
                for forbidden in (
                    "confirm_destructive",
                    "export_handoff",
                    "export_recipient",
                    infra_state.CONFIRM_PHRASE,
                ):
                    self.assertNotIn(forbidden, command)
                self.assertIn(infra_state.plan_expect(summary), infra_state.apply_instruction(summary, refused=False))
                self.assertEqual(
                    infra_state.parse_expect(command.split("-f expect=", 1)[1]),
                    (infra_state.plan_counts(summary), infra_state.plan_fingerprint(summary)),
                )

    def test_manual_reasons_reach_the_summary_as_the_address_table_prints_them(self):
        """Each address the routine repair leaves to a person, with its fixed reason code, in the step summary as well:
        the address as the plan's own table shows it, a for_each key no committed file spells numbered the same."""
        document = plan_at(
            [
                ('cloudflare_d1_database.app["unseen-first"]', ["no-op"], False),
                ('cloudflare_zero_trust_access_application.owner["unseen-second"]', ["update"], False),
                (ADDRESSES[0], ["update"], False),
            ]
        )
        code, out, err, summary, output, _, _ = self.run_reconcile(document)
        self.assertEqual(code, 2, err)
        self.assertEqual(output, "state=needs_manual\n")
        placeholder = 'cloudflare_zero_trust_access_application.owner["<key 2>"]'
        # The plan's table numbered the no-op row's key first; the reasons keep its numbering.
        self.assertIn(f"| update | `{placeholder}` |", summary)
        rows = summary.split("Not repaired automatically, by address:\n\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(
            rows.splitlines(),
            [
                "| Reason | Address |",
                "| --- | --- |",
                f"| SENSITIVE_OR_UNSUPPORTED_RESOURCE | `{placeholder}` |",
                f"| SENSITIVE_OR_UNSUPPORTED_RESOURCE | `{ADDRESSES[0]}` |",
            ],
        )
        event = json.loads(next(line for line in out.splitlines() if line.startswith('{"event": "infra_reconcile"')))
        self.assertEqual(
            event["reasons"],
            [
                {"address": placeholder, "reason": "SENSITIVE_OR_UNSUPPORTED_RESOURCE"},
                {"address": ADDRESSES[0], "reason": "SENSITIVE_OR_UNSUPPORTED_RESOURCE"},
            ],
        )
        # The table and its reasons come before the expect line, which still ends the comparison's part.
        self.assertLess(summary.index("Not repaired automatically"), summary.index("expect for this plan"))
        for text in (out, err, summary):
            self.assertNotIn("unseen-", text)
        self.assert_clean(out + err + summary)

    def test_a_repairable_check_names_no_reasons(self):
        code, _, err, summary, output, _, _ = self.run_reconcile(self.repairable_dns_plan())
        self.assertEqual(code, 2, err)
        self.assertEqual(output, "state=repairable\n")
        self.assertNotIn("Not repaired automatically", summary)
        self.assertIsNotNone(self.dispatch_line(summary))

    def test_auto_repair_backs_up_state_applies_and_verifies_or_refuses_drift(self):
        repairable = self.repairable_dns_plan()
        code, out, err, summary, output, calls, requests = self.run_reconcile(repairable, plan_exit=2, check_only=False)
        self.assertEqual(code, 0, err)
        self.assertEqual(output, "state=repaired\n")
        self.assertIn('{"event":"infra_reconcile","status":"repaired"}', out)
        self.assertEqual([c["args"][0] for c in calls], ["init", "plan", "show", "apply", "plan", "show"])
        self.assertEqual([r[0] for r in requests], ["GET", "HEAD", "PUT", "GET"])
        self.assert_clean(out + err + summary)

        code, _, err, _, _, _, _ = self.run_reconcile(
            repairable,
            plan_exit=2,
            check_only=False,
            verify=plan((["update"], False)),
            verify_exit=2,
        )
        self.assertEqual(code, 1)
        self.assertIn("RECONCILE_VERIFY_FAILED", err)

        code, _, err, _, _, _, _ = self.run_reconcile(
            plan(*[(["no-op"], False)] * 2),
            plan_exit=2,
            check_only=False,
        )
        self.assertEqual(code, 1)
        self.assertIn("RECONCILE_UNCLASSIFIED_CHANGE", err)


# A ListObjectsV2 answer: two backups and one key that is not a backup name (counted, never printed).
LISTING = (
    b'<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>infra-state</Name>'
    b"<Contents><Key>backups/production/terraform.tfstate.20261001T120000Z-run7</Key></Contents>"
    b"<Contents><Key>backups/production/terraform.tfstate.20261002T120000Z</Key></Contents>"
    b"<Contents><Key>backups/production/" + SENTINEL_EMAIL.encode() + b"</Key></Contents>"
    b"<IsTruncated>false</IsTruncated></ListBucketResult>"
)


class Backups(InfraTestCase):
    """list-backups: keys only, every page, a key that is not a backup name never printed."""

    def run_list(self, pages):
        requests = []

        def s3(method, base, path, credentials, *, payload=b"", extra=None, query=None):
            requests.append((method, path, dict(query or {})))
            return pages[len(requests) - 1]

        with self.fake_tofu_workspace() as (_, fake, _, env):
            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                mock.patch.object(infra_state, "s3_request", s3),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = infra_state.main(["list-backups"])
            self.assertEqual(fake.calls(), [], "listing never runs tofu")
            return code, out.getvalue(), err.getvalue(), requests

    def test_lists_every_page_and_prints_backup_keys_only(self):
        first = (
            200,
            (
                b"<ListBucketResult><Contents><Key>backups/production/terraform.tfstate.20260930T010203Z-run3"
                b"</Key></Contents><IsTruncated>true</IsTruncated>"
                b"<NextContinuationToken>page-2</NextContinuationToken></ListBucketResult>"
            ),
        )
        code, out, err, requests = self.run_list([first, (200, LISTING)])
        self.assertEqual(code, 0, err)
        self.assertEqual(
            out.splitlines(),
            [
                "infra-state/backups/production/terraform.tfstate.20260930T010203Z-run3",
                "infra-state/backups/production/terraform.tfstate.20261001T120000Z-run7",
                "infra-state/backups/production/terraform.tfstate.20261002T120000Z",
                "backups: 3 (and 1 other keys under the prefix, not shown)",
            ],
        )
        self.assertEqual([r[2].get("continuation-token") for r in requests], [None, "page-2"])
        self.assertEqual({(r[0], r[1]) for r in requests}, {("GET", "infra-state")})
        self.assert_clean(out + err)

    def test_a_failed_listing_is_an_error(self):
        code, _out, err, _ = self.run_list([(403, b"<Error/>")])
        self.assertEqual(code, 1)
        self.assertIn("HTTP 403", err)

    def test_the_query_is_signed(self):
        headers = infra_state.sigv4_headers(
            "GET",
            "https://r2.invalid/infra-state?list-type=2&prefix=backups%2Fproduction%2F",
            ("id", "secret"),
            now=datetime.datetime(2026, 10, 1, tzinfo=datetime.UTC),
        )
        other = infra_state.sigv4_headers(
            "GET",
            "https://r2.invalid/infra-state?list-type=2&prefix=backups%2F",
            ("id", "secret"),
            now=datetime.datetime(2026, 10, 1, tzinfo=datetime.UTC),
        )
        self.assertNotEqual(headers["authorization"], other["authorization"])


class Rotation(InfraTestCase):
    def test_helpers(self):
        self.assertEqual(infra_state.committed_key_provider(), "state")
        with tempfile.TemporaryDirectory() as directory:
            versions = Path(directory) / "versions.tf"
            versions.write_text('key_provider "pbkdf2" "a" {}\nkey_provider "pbkdf2" "b" {}\n')
            with self.assertRaises(infra_state.Refused):
                infra_state.committed_key_provider(versions)
        body = json.dumps({"meta": {"key_provider.pbkdf2.state": "salt"}, "encrypted_data": "x"}).encode()
        self.assertEqual(infra_state.state_key_providers(body), ["state"])
        self.assertEqual(infra_state.hcl_string('a"b\\c${x}%{y}'), '"a\\"b\\\\c$${x}%%{y}"')
        with self.assertRaises(infra_state.Refused):
            infra_state.hcl_string("a\nb")
        text = infra_state.fallback_encryption("state", PASSPHRASE)
        self.assertIn('key_provider "pbkdf2" "state" {', text)
        self.assertEqual(text.count("fallback {"), 2)
        self.assertEqual(text.count("method   = method.aes_gcm.state"), 2)  # writes use the committed method only

    def run_rotate(self, written_with, after):
        listed = []
        with self.fake_tofu_workspace() as (root, fake, parent, env):
            old = root / "old"
            old.write_text("old-passphrase-0123456789\n")
            old.chmod(0o600)
            values = root / "values.json"
            values.write_text(json.dumps(VALUES))
            env["FAKE_PLAN"] = fake.fixture("plan", plan(*[(["no-op"], False)] * 3))

            def s3(method, base, path, credentials, *, payload=b"", extra=None, query=None):
                if query:  # the backup listing after the rotation
                    listed.append(dict(query))
                    return 200, LISTING
                refreshed = any("-refresh-only" in call["args"] for call in fake.calls())
                name = after if refreshed else written_with
                return 200, json.dumps({"meta": {f"key_provider.pbkdf2.{name}": "s"}, "encrypted_data": "x"}).encode()

            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                mock.patch.object(infra_state, "s3_request", s3),
                mock.patch.object(infra_state, "committed_key_provider", lambda: "state_2"),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = infra_state.main(
                    [
                        "rotate-passphrase",
                        "--var-file",
                        str(values),
                        "--old-passphrase-file",
                        str(old),
                        "--work-dir",
                        str(parent),
                    ]
                )
            assert_parent_untouched(self, parent)
            self.listed = listed
            return code, out.getvalue(), err.getvalue(), fake.calls()

    def test_rotation_reencrypts_then_plans_with_the_new_passphrase_alone(self):
        code, out, err, calls = self.run_rotate("state", "state_2")
        self.assertEqual(code, 0, err)
        # The reminder counts the backups still encrypted with the old passphrase (S5); keys are never needed for it.
        self.assertIn("rotate: 2 state backups are still encrypted with the old passphrase", out)
        self.assertEqual(self.listed, [{"list-type": "2", "prefix": "backups/production/"}])
        self.assertEqual([c["args"][0] for c in calls], ["init", "apply", "init", "plan", "show"])
        rotating, final = calls[:2], calls[2:]
        for call in rotating:
            self.assertIn('key_provider "pbkdf2" "state"', call["env"]["TF_ENCRYPTION"])
            self.assertIn("old-passphrase-0123456789", call["env"]["TF_ENCRYPTION"])
            self.assertEqual(call["env"]["TF_VAR_state_passphrase"], PASSPHRASE)
        self.assertIn("-refresh-only", calls[1]["args"])
        for call in final:
            self.assertNotIn("TF_ENCRYPTION", call["env"])
        self.assertNotIn("old-passphrase", out + err)
        self.assert_clean(out + err)

    def test_rotation_refusals(self):
        code, _, err, calls = self.run_rotate("state_2", "state_2")
        self.assertEqual(code, 1)
        self.assertIn("rename it in versions.tf first", err)
        self.assertEqual(calls, [])
        code, _, err, _ = self.run_rotate("state", "state")
        self.assertEqual(code, 1)
        self.assertIn("not re-encrypted", err)


class Bootstrap(InfraTestCase):
    """bootstrap_state.py with a fake tofu, a fake admin helper and an in-memory bucket."""

    def run_bootstrap(self, first, final=None, env_extra=None, bucket=None):
        bucket = {} if bucket is None else bucket
        with self.fake_tofu_workspace() as (root, fake, parent, env):
            env.update(
                FAKE_PLAN_IMPORT=fake.fixture("import", first),
                FAKE_PLAN_FINAL=fake.fixture("final", final or plan(*[(["no-op"], False)] * 3)),
                FAKE_PLAN_EXIT_IMPORT="2",
                FAKE_PLAN_EXIT_FINAL="0",
            )
            env.update(env_extra or {})
            values = root / "values.json"
            values.write_text(json.dumps(VALUES))
            created = []

            def s3(method, base, path, credentials, *, payload=b"", extra=None, query=None):
                key = path.split("/", 1)[1] if "/" in path else ""
                if not key:
                    return (200, b"") if bucket.get("exists") else (404, b"")
                if method == "PUT":
                    if extra and extra.get("If-None-Match") == "*" and key in bucket:
                        return 412, b""
                    bucket[key] = payload
                    return 200, b""
                if method == "DELETE":
                    bucket.pop(key, None)
                    return 204, b""
                if key == "production/terraform.tfstate":
                    applied = any(call["args"][:1] == ["apply"] for call in fake.calls())
                    if applied or bucket.get("state"):
                        return 200, json.dumps({"meta": {}, "encrypted_data": "x", "serial": 1}).encode()
                    return 404, b""
                return 404, b""

            class Admin:
                DEFAULT_TOKEN = root / "token"

                @staticmethod
                def credential(path):
                    return TOKEN

            def create(token, account):
                self.assertEqual(token, TOKEN)
                self.assertEqual(account, ACCOUNT)
                created.append(["r2", "bucket", "create", "infra-state"])
                bucket["exists"] = True
                return 0

            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(infra_state, "cloudflare_get", lambda token, path: fake_fetch(path)),
                mock.patch.object(infra_state, "s3_request", s3),
                mock.patch.object(bootstrap_state, "load_admin", lambda: Admin),
                mock.patch.object(bootstrap_state, "create_bucket", create),
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                code = bootstrap_state.main(["--var-file", str(values), "--expect", "3", "--work-dir", str(parent)])
            # The bootstrap keeps its own new directory (the log) inside the parent and nothing else changes.
            runs = assert_parent_untouched(self, parent, keep_work_dir=True)
            self.assertLessEqual(len(runs), 1)
            for run in runs:
                self.assertTrue(run.name.startswith("bootstrap-"))
                self.assertEqual(stat.S_IMODE(run.stat().st_mode), 0o700)
            leftovers = sorted(p.name for run in runs for p in run.glob("*"))
            return code, out.getvalue(), err.getvalue(), fake.calls(), created, leftovers

    def test_import_only_plan_is_applied_then_no_changes(self):
        code, out, err, calls, created, leftovers = self.run_bootstrap(plan(*[(["no-op"], True)] * 3))
        self.assertEqual(code, 0, err)
        self.assertEqual(created, [["r2", "bucket", "create", "infra-state"]])
        self.assertIn("honoured", out)
        applies = [call["args"] for call in calls if call["args"][:1] == ["apply"]]
        self.assertEqual(len(applies), 1)
        self.assertTrue(applies[0][-1].endswith("import.tfplan"))
        self.assertIn("done", out)
        self.assertIn("state object: missing", out)
        self.assert_clean(out + err)
        self.assertNotIn("values.tfvars.json", leftovers)
        self.assertFalse([name for name in leftovers if name.endswith(".tfplan")])

    def test_anything_but_imports_is_refused_before_apply(self):
        for name, first in {
            "import+update": plan((["no-op"], True), (["update"], True), (["no-op"], True)),
            "create": plan((["no-op"], True), (["no-op"], True), (["create"], False)),
            "replace": plan((["no-op"], True), (["no-op"], True), (["delete", "create"], False)),
            "wrong count": plan((["no-op"], True), (["no-op"], True)),
        }.items():
            with self.subTest(case=name):
                code, out, err, calls, _, leftovers = self.run_bootstrap(first)
                self.assertEqual(code, bootstrap_state.EXIT_NOT_IMPORT_ONLY)
                self.assertFalse([call for call in calls if call["args"][:1] == ["apply"]])
                self.assertIn("nothing", bootstrap_state.NotImportOnly.__doc__)
                self.assert_clean(out + err)
                self.assertFalse([name for name in leftovers if name.endswith((".tfplan", ".json"))])

    def test_already_bootstrapped_skips_apply(self):
        code, out, err, calls, created, _ = self.run_bootstrap(
            plan(*[(["no-op"], False)] * 3), bucket={"exists": True, "state": True}
        )
        self.assertEqual(code, 0, err)
        self.assertEqual(created, [])
        self.assertFalse([call for call in calls if call["args"][:1] == ["apply"]])
        self.assertIn("skipped: the remote state already holds every object", out)
        self.assertIn("state object: exists", out)

    def test_an_existing_state_is_only_verified_never_written(self):
        """S1: with the state object present, a plan that imports (or only creates outputs) is "Infra apply"'s job: the
        bootstrap refuses before any apply, from any branch, with nothing written."""
        for name, first in {
            "imports into a populated state": plan(
                (["no-op"], False), (["no-op"], True), (["no-op"], True), outputs={"x": {"actions": ["create"]}}
            ),
            "outputs only": plan(*[(["no-op"], False)] * 3, outputs={"x": {"actions": ["create"]}}),
        }.items():
            with self.subTest(case=name):
                code, out, err, calls, created, _ = self.run_bootstrap(first, bucket={"exists": True, "state": True})
                self.assertEqual(code, bootstrap_state.EXIT_NOT_IMPORT_ONLY)
                self.assertIn('changes to it go through "Infra apply"', err)
                self.assertIn("state object: exists", out)
                self.assertFalse([call for call in calls if call["args"][:1] == ["apply"]])
                self.assertEqual(created, [])
                self.assert_clean(out + err)

    def test_final_plan_must_be_no_changes(self):
        code, _out, err, _, _, _ = self.run_bootstrap(
            plan(*[(["no-op"], True)] * 3),
            final=plan((["no-op"], False), (["update"], False), (["no-op"], False)),
            env_extra={"FAKE_PLAN_EXIT_FINAL": "2"},
        )
        self.assertEqual(code, 1)
        self.assertIn('not "No changes"', err)

    def test_passphrase_required_before_anything_runs(self):
        code, _out, err, calls, created, _ = self.run_bootstrap(
            plan(*[(["no-op"], True)] * 3), env_extra={"INFRA_STATE_PASSPHRASE": ""}
        )
        self.assertEqual(code, 1)
        self.assertIn("no unencrypted fallback", err)
        self.assertEqual(created, [])
        self.assertEqual([call["args"][0] for call in calls], ["version"])

    def test_requires_opentofu_1_12(self):
        code, _, err, _, _, _ = self.run_bootstrap(plan(*[(["no-op"], True)] * 3), env_extra={"FAKE_VERSION": "1.11.2"})
        self.assertEqual(code, 1)
        self.assertIn("1.13.x", err)


if __name__ == "__main__":
    unittest.main()
