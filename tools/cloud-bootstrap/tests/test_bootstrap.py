"""Synthetic bootstrap checks: account scoping, secret reuse and read-only adoption."""

import contextlib
import hashlib
import io
import json
import re
import stat
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/cloud-bootstrap"))
sys.path.insert(1, str(Path(__file__).absolute().parents[3] / "infra/scripts"))
sys.path.insert(2, str(Path(__file__).absolute().parents[3] / "tools/cloud-config"))
sys.path.insert(3, str(Path(__file__).absolute().parents[3] / "tools/github-secrets"))
import adopt_metadata
import bootstrap_inventory as inventory
import cloud_api
import finalize
import github_config
import github_secrets
import inventory_pr
import private_input
import state_imports
import tofu_bootstrap
from private_input import BootstrapError

ROOT = Path(__file__).absolute().parents[3]

ACCOUNT, ZONE = "a" * 32, "b" * 32
RECORDED = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}


def inventory_pr_generators():
    """The scripts inventory_pr.create runs, read from its source in order."""
    text = (ROOT / "tools/cloud-bootstrap/inventory_pr.py").read_text()
    return re.findall(r'\[sys\.executable, "([^"]+)"', text)


def planned(address, *actions):
    """A plan that takes `actions` on one managed object."""
    kind = address.split(".")[0]
    return {
        "resource_changes": [{"mode": "managed", "type": kind, "address": address, "change": {"actions": [*actions]}}]
    }


def exported(outputs=None, ids=None, *, recorded=RECORDED, fresh=False):
    """The inventory read back from an apply with these outputs, whose managed objects also hold a private value."""
    resources = [
        {"mode": "managed", "address": address, "values": {"id": identifier, "client_secret": "synthetic-hidden"}}
        for address, identifier in (ids or {}).items()
    ]
    outputs = {"access_aud": {"value": {}}, "d1_database_ids": {"value": {}}, **(outputs or {})}
    plan = {"planned_values": {"outputs": outputs, "root_module": {"resources": resources}}}
    return inventory.exported_resources(recorded, plan, fresh=fresh)


def github_api(environment=None, repository=(), production=()):
    """A GitHub with these variables; `environment` is its answer for the production environment. Also its calls."""
    calls = []

    def api(path, method="GET", body=None, missing=False):
        calls.append((path, method, body))
        if path == "repos/owner/cloud":
            return {"default_branch": "main", "owner": {"id": 7, "type": "User"}}
        if "/variables?" in path:
            names = production if "/environments/" in path else repository
            return {"variables": [{"name": name, "value": "operator-existing"} for name in names]}
        return environment if method == "GET" else {}

    return calls, api


class CommandLine(unittest.TestCase):
    def test_help_imports_in_a_fresh_process_without_private_input(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "tools/cloud-bootstrap/bootstrap.py"), "--help"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--private-file", result.stdout)
        self.assertIn("fresh,adopt,extend", result.stdout)

    def test_cloud_export_regenerates_every_output_with_each_generator_whole(self):
        """`cloud` and `finalize` write config/resources.toml, then run the inventory PR's three generators, each over
        its whole output set: a partial write (generate.write with the catalogue's files only) would remove every
        secret manifest as stale, and a skipped account inventory fails CI's generated check."""
        import bootstrap

        with (
            mock.patch.object(bootstrap, "write_resources") as write,
            mock.patch.object(bootstrap.subprocess, "run") as run,
        ):
            bootstrap.export_inventory(bootstrap.REPO / "config/resources.toml", {"version": 1})
            bootstrap.export_inventory(Path(tempfile.gettempdir()) / "elsewhere.toml", {"version": 1})
        self.assertEqual(write.call_count, 2)
        self.assertEqual(
            [call.args[0][1:] for call in run.call_args_list],
            [
                ["tools/cloud-config/generate.py"],
                ["tools/service-catalog/catalog.py"],
                ["tools/service-catalog/inventory.py", "--generate"],
            ],
        )
        self.assertTrue(
            all(call.kwargs["cwd"] == bootstrap.REPO and call.kwargs["check"] for call in run.call_args_list)
        )
        self.assertEqual(
            inventory_pr_generators(),
            [command[0] for command in bootstrap.GENERATORS],
        )

    def test_a_generator_that_fails_ends_the_command_with_a_code(self):
        """Not with a traceback: main() reports a BootstrapError and leaves everything else to Python."""
        import bootstrap

        for failure in (subprocess.CalledProcessError(1, "synthetic"), subprocess.TimeoutExpired("synthetic", 300)):
            with (
                self.subTest(type(failure).__name__),
                mock.patch.object(bootstrap, "write_resources"),
                mock.patch.object(bootstrap.subprocess, "run", side_effect=failure),
                self.assertRaisesRegex(private_input.BootstrapError, "^INVENTORY_GENERATION_FAILED$") as raised,
            ):
                bootstrap.export_inventory(bootstrap.REPO / "config/resources.toml", {"version": 1})
            self.assertEqual(raised.exception.details, {"generator": bootstrap.GENERATORS[0][0]})


class PrivateInput(unittest.TestCase):
    def test_keys_generate_once_and_adoption_never_fills_unknown_keys(self):
        value = {"infra_values": {"access_owner_emails": ["owner" + "@" + "example.invalid"]}}
        first = private_input.generated_secrets(value)
        value["github_secrets"] = first
        self.assertEqual(private_input.generated_secrets(value), first)
        self.assertFalse(any(name.endswith("_CSRF_SIGNING_KEY") for name in first))
        adopted = private_input.generated_secrets(
            {"github_secrets": {"MAIL_HERO_CREDENTIAL_KEY": "existing"}}, generate=False
        )
        self.assertEqual(adopted, {"MAIL_HERO_CREDENTIAL_KEY": "existing"})
        # Fresh mode auto-generates the Ed25519 seed for Home's Ops-Fix-Grant signing and derives its public key.
        self.assertRegex(first["DASHBOARD_OPS_FIX_GRANT_KEY"], r"^[0-9a-f]{64}$")
        self.assertRegex(
            private_input.derived_variables(first)["OPS_FIX_GRANT_PUBLIC_KEY"],
            r"^[A-Za-z0-9_-]{43}$",
        )
        # RFC 8032 section 7.1 TEST 1 vector: seed -> exact public key.
        self.assertEqual(
            private_input.ed25519_public_key("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"),
            "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
        )

    def test_existing_vps_keys_and_env_survive(self):
        value = {
            "vps": {
                "newsletter_env": {
                    "RESEND_API_KEY": "existing-resend",
                    "NEWSLETTER_EDITOR_TOKEN": "existing-editor",
                    "NOTION_TOKEN": "retired",
                    "NEWSLETTER_OPS_TOKEN": "retired",
                },
                # The retired environment of the platform's daemon, which an older private input still holds.
                "platform_env": {"PLATFORM_DEPLOY_TOKEN": "retired"},
                "fleet_key": "existing-hmac",
            }
        }
        configured = private_input.generated_secrets(value)
        vps = private_input.vps_credentials(value, configured, "new-connector")
        self.assertEqual(vps["newsletter_env"]["RESEND_API_KEY"], "existing-resend")
        self.assertEqual(vps["newsletter_env"]["NEWSLETTER_EDITOR_TOKEN"], "existing-editor")
        self.assertFalse({"NOTION_TOKEN", "NEWSLETTER_OPS_TOKEN"} & set(vps["newsletter_env"]))
        self.assertNotIn("platform_env", vps)
        self.assertEqual(vps["fleet_key"], "existing-hmac")
        self.assertEqual(vps["services_connector_token"], "new-connector")

    def test_a_previous_input_writes_only_settings_the_installer_accepts(self):
        import prepare

        import config as installer

        value = {
            "vps": {
                "codex_gateway_env": {"CODEX_GATEWAY_TOKEN": "old"},
                "newsletter_env": {"SMTP_PASSWORD": "old", "RESEND_API_KEY": "keep", "NEWSLETTER_OPS_TOKEN": "old"},
                "trigger_env": {"NEWSLETTER_TIME_ZONE": "Etc/UTC", "NEWSLETTER_TRIGGER_URL": "old"},
            }
        }
        vps = private_input.vps_credentials(value, private_input.generated_secrets(value), "x" * 32)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "credentials.json"
            path.write_text(json.dumps(vps))
            path.chmod(0o600)
            current = installer.credentials(path, prepare.allowed_keys(ROOT))
        self.assertNotIn("codex_gateway_env", current)
        self.assertNotIn("SMTP_PASSWORD", current["newsletter_env"])
        self.assertEqual(current["newsletter_env"]["RESEND_API_KEY"], "keep")
        self.assertEqual(current["trigger_env"]["NEWSLETTER_TIME_ZONE"], "Etc/UTC")
        self.assertNotIn("NEWSLETTER_TRIGGER_URL", current["trigger_env"])

    def test_keys_of_restored_data_reach_every_consumer(self):
        """The keys a private input takes over from the recovery vault: what is encrypted with them stays readable, and
        the restored Mail Hero's own token still opens Todofy, so no other token is made up beside its digest."""
        import cloud_profile

        private = {
            "infra_values": {"access_owner_emails": ["owner@example.test"]},
            "worker_secrets": {
                "mail-hero": {"CREDENTIAL_KEY": "old-credential", "BACKUP_RECEIPT_KEY": "old-receipt"},
                "todofy": {"MAIL_WEBHOOK_TOKEN_SHA256": "0" * 64},
            },
            "integration_credentials": {"report_user": "old-user", "report_password": "old-password"},
        }
        scalar = private_input.generated_secrets(private)
        maps, _ = github_secrets.worker_secret_values(private, scalar, cloud_profile.worker_secret_specs(ROOT))
        mail_hero = json.loads(maps["MAIL_HERO_WORKER_SECRETS"])
        self.assertEqual(mail_hero["CREDENTIAL_KEY"], "old-credential")
        self.assertEqual(mail_hero["BACKUP_RECEIPT_KEY"], "old-receipt")
        todofy = json.loads(maps["TODOFY_WORKER_SECRETS"])
        self.assertEqual(todofy["MAIL_WEBHOOK_TOKEN_SHA256"], "0" * 64)
        self.assertNotIn("mail_webhook_token", private["integration_credentials"])
        self.assertEqual(todofy["REPORT_BASIC_AUTH_SHA256"], hashlib.sha256(b"old-user:old-password").hexdigest())
        newsletter = private_input.vps_credentials(private, scalar, "x" * 32)["newsletter_env"]
        self.assertEqual((newsletter["TODO_API_USER"], newsletter["TODO_API_PASSWORD"]), ("old-user", "old-password"))

    def test_a_login_or_token_beside_another_ones_digest_is_refused(self):
        login = {"report_user": "user", "report_password": "password"}
        digest = hashlib.sha256(b"user:password").hexdigest()
        # As Todofy reads them: several, with spaces, in either case.
        accepted = {"TODOFY_REPORT_BASIC_AUTH_SHA256": "0" * 64 + ", " + digest.upper()}
        made = private_input.generated_secrets({"integration_credentials": login, "github_secrets": accepted})
        self.assertEqual(made["TODOFY_REPORT_BASIC_AUTH_SHA256"], accepted["TODOFY_REPORT_BASIC_AUTH_SHA256"])
        for name, integration in (
            ("TODOFY_REPORT_BASIC_AUTH_SHA256", login),
            ("TODOFY_MAIL_WEBHOOK_TOKEN_SHA256", {"mail_webhook_token": "token"}),
        ):
            with (
                self.subTest(name),
                self.assertRaisesRegex(BootstrapError, "^INTEGRATION_CREDENTIAL_MISMATCH$") as raised,
            ):
                private_input.generated_secrets(
                    {"integration_credentials": dict(integration), "github_secrets": {name: "0" * 64}}
                )
            self.assertEqual(raised.exception.details, {"name": name})

    def test_the_newsletter_and_todofy_never_get_two_logins(self):
        previous = {"newsletter_env": {"TODO_API_USER": "old-user", "TODO_API_PASSWORD": "old-password"}}
        private = {"vps": previous}
        made = private_input.generated_secrets(private)
        digest = hashlib.sha256(b"old-user:old-password").hexdigest()
        self.assertEqual(made["TODOFY_REPORT_BASIC_AUTH_SHA256"], digest)
        host = private_input.vps_credentials(private, made, "x" * 32)
        self.assertEqual(host["newsletter_env"]["TODO_API_PASSWORD"], "old-password")
        two = {"vps": previous, "integration_credentials": {"report_user": "old-user", "report_password": "new"}}
        with self.assertRaisesRegex(BootstrapError, "^INTEGRATION_CREDENTIAL_MISMATCH$") as raised:
            private_input.generated_secrets(two)
        self.assertEqual(raised.exception.details, {"name": "TODO_API_PASSWORD"})
        # An adopted account generates nothing, so there the VPS file is where the two meet.
        with self.assertRaisesRegex(BootstrapError, "^VPS_SECRET_CONSUMER_MISMATCH$"):
            private_input.vps_credentials(two, made, "x" * 32)

    def test_a_field_left_as_the_example_has_it_is_never_taken_for_a_value(self):
        import bootstrap

        example = json.loads((ROOT / "tools/cloud-bootstrap/example.private.json").read_text())
        unfilled = private_input.placeholders(example)
        self.assertIn("worker_secrets.home.CF_ANALYTICS_TOKEN", unfilled)
        self.assertIn("infra_values.access_owner_emails", unfilled)
        self.assertNotIn("vps.newsletter_env.NEWSLETTER_MODE", unfilled)
        private = {
            "infra_values": {"mail_receive_address": "<local-part>@inbox.example.test"},
            "worker_secrets": {"home": {"CF_ANALYTICS_TOKEN": "a<b>c"}},
        }
        with self.assertRaisesRegex(BootstrapError, "^PRIVATE_INPUT_UNFILLED$") as raised:
            bootstrap.materialize(private, {}, fresh=True)
        self.assertEqual(raised.exception.details, {"fields": ["infra_values.mail_receive_address"]})

    def test_private_files_refuse_repo_and_non_owner_permissions(self):
        with self.assertRaises(BootstrapError):
            private_input.write_private(ROOT / "secret.json", {}, ROOT)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "private.json"
            private_input.write_private(path, {"version": 1}, ROOT)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(private_input.read_private(path, ROOT), {"version": 1})
            path.chmod(0o644)
            with self.assertRaises(BootstrapError):
                private_input.read_private(path, ROOT)

    def test_regular_token_file_is_read_without_public_output(self):
        with tempfile.TemporaryDirectory() as directory:
            token, source = Path(directory) / "token", Path(directory) / "private.json"
            token.write_text("synthetic-private-token\n")
            token.chmod(0o600)
            private_input.write_private(source, {"version": 1, "cloudflare_api_token_file": str(token)}, ROOT)
            self.assertEqual(
                private_input.read_private(source, ROOT)["cloudflare_api_token"], "synthetic-private-token"
            )
            token.chmod(0o644)
            with self.assertRaisesRegex(BootstrapError, "PERMISSIONS_INVALID"):
                private_input.read_private(source, ROOT)

    def test_notion_read_credentials_belong_only_to_website_actions(self):
        result = private_input.generated_secrets(
            {
                "github_secrets": {
                    "WEBSITE_NOTION_TOKEN": "synthetic-notion",
                    "WEBSITE_NOTION_DATA_SOURCE_ID": "synthetic-source",
                }
            },
            generate=False,
        )
        self.assertEqual(result["WEBSITE_NOTION_TOKEN"], "synthetic-notion")
        self.assertEqual(result["WEBSITE_NOTION_DATA_SOURCE_ID"], "synthetic-source")
        self.assertNotIn("WEBSITE_RELAY_NOTION_WEBHOOK_SECRET", result)


class GitHub(unittest.TestCase):
    def test_secrets_go_to_1password_never_to_github(self):
        """The values go to tools/github-secrets' store (1Password, then a sync); its own tests hold them to stdin."""
        stored = []

        def store(values, repository, run, *, keep):
            stored.append((dict(values), repository, keep))
            return ["PRIVATE_ONLY"]

        with mock.patch.object(github_secrets, "store", store):
            kept = github_secrets.store_production("owner/cloud", {"PRIVATE_KEY": "synthetic-hidden-key"})
        self.assertEqual(kept, ["PRIVATE_ONLY"])
        self.assertEqual(stored, [({"PRIVATE_KEY": "synthetic-hidden-key"}, "owner/cloud", frozenset())])
        for repository, values in (("not a repository", {}), ("owner/cloud", {"lower": "x"})):
            with self.subTest(repository=repository), self.assertRaises(github_secrets.BootstrapError):
                github_secrets.store_production(repository, values)

    def test_a_store_failure_is_a_fixed_code(self):
        def store(values, repository, run, *, keep):
            raise github_secrets.SecretsError("SECRETS_SYNC_TOKEN_ITEM_MISSING")

        with (
            mock.patch.object(github_secrets, "store", store),
            self.assertRaises(github_secrets.BootstrapError) as caught,
        ):
            github_secrets.store_production("owner/cloud", {"PRIVATE_KEY": "synthetic-hidden-key"})
        self.assertEqual(str(caught.exception), "GITHUB_SECRET_STORE_FAILED_SECRETS_SYNC_TOKEN_ITEM_MISSING")

    def test_secrets_never_puts_the_first_token_over_a_narrowed_release_token(self):
        """`secrets` runs again after an interruption or on an adopted account: a release token the private file names
        is stored as given, and the first token's copy only fills an item that does not exist yet."""
        import bootstrap

        for mode in ("fresh", "adopt"):
            for given, stored_value, keep in (
                (None, "first", {"CF_DEPLOY_TOKEN"}),
                ("first", "first", {"CF_DEPLOY_TOKEN"}),
                ("narrow", "narrow", set()),
            ):
                configured = {
                    "CF_API_TOKEN": "first",
                    "FLEET_REPORT_HMAC_KEY": "ab" * 32,
                    **({"CF_DEPLOY_TOKEN": given} if given else {}),
                }
                private = {
                    "services_connector_token": "synthetic",
                    "cloudflare_api_token": "first",
                    "vps": {"newsletter_env": {"RETIRED_SETTING": "never-print-this"}},
                }
                with (
                    self.subTest(mode=mode, given=given),
                    tempfile.TemporaryDirectory() as directory,
                    mock.patch.object(bootstrap, "read_private", return_value=private),
                    mock.patch.object(bootstrap, "materialize", return_value=(configured, [])),
                    mock.patch.object(bootstrap, "vps_credentials", return_value={}),
                    mock.patch.object(bootstrap, "derived_variables", return_value={}),
                    mock.patch.object(bootstrap, "initialize_github", return_value={}),
                    mock.patch.object(bootstrap, "update_private") as saved,
                    mock.patch.object(bootstrap, "write_private"),
                    mock.patch.object(bootstrap, "register_trace_destination") as traces,
                    mock.patch.object(bootstrap, "store_production", return_value=[]) as store,
                    contextlib.redirect_stdout(io.StringIO()) as output,
                ):
                    arguments = ["secrets", "--mode", mode, "--private-file", "unused.json"]
                    self.assertEqual(bootstrap.main([*arguments, "--output", directory + "/vps.json"]), 0)
                    self.assertIn("RETIRED_SETTING", output.getvalue())
                    self.assertNotIn("never-print-this", output.getvalue())
                    self.assertEqual(store.call_args.args[1]["CF_DEPLOY_TOKEN"], stored_value)
                    self.assertEqual(store.call_args.kwargs, {"keep": frozenset(keep)})
                    # Only a new account lacks the destination its Workers will name.
                    self.assertEqual(traces.called, mode == "fresh")
                    # The copy never enters the private file, where a later first token would make it look narrowed.
                    saved_token = saved.call_args.args[1]["github_secrets"].get("CF_DEPLOY_TOKEN")
                    self.assertEqual(saved_token, "narrow" if given == "narrow" else None)

    def test_the_trace_destination_is_registered_or_named_as_missing(self):
        import trace_destination

        key = "ab" * 32
        for printed, code, error in (
            (b"TRACE_DESTINATION_CREATED\n", 0, None),
            (b"::warning::TRACE_DESTINATION_REFUSED: ...\n", 0, "TRACE_DESTINATION_REFUSED"),
            (b"TRACE_DESTINATION_FAILED: GET: HTTP 500\n", 1, "TRACE_DESTINATION_FAILED"),
        ):
            answer = subprocess.CompletedProcess([], code, stdout=printed, stderr=b"")
            with (
                self.subTest(printed),
                mock.patch.object(trace_destination.subprocess, "run", return_value=answer) as run,
            ):
                if error is None:
                    trace_destination.register("synthetic-token", "0" * 32, "example.test", key)
                else:
                    with self.assertRaisesRegex(BootstrapError, error):
                        trace_destination.register("synthetic-token", "0" * 32, "example.test", key)
                command, environment = run.call_args.args[0], run.call_args.kwargs["env"]
                self.assertEqual(command[2:], ["register", "--account", "0" * 32, "--host", "traces.example.test"])
                self.assertEqual(environment["FLEET_REPORT_HMAC_KEY"], key)
                self.assertNotIn("synthetic-token", " ".join(command))

    def test_worker_maps_require_names_and_preserve_existing_keys(self):
        specs = {"app": {"github_secret": "APP_WORKER_SECRETS", "required": ["KEY"], "optional": []}}
        maps, missing = github_secrets.worker_secret_values({}, {}, specs)
        self.assertEqual(missing, ["app.KEY"])
        self.assertEqual(github_secrets.worker_secret_values({}, {}, specs, complete=False), ({}, []))
        maps, missing = github_secrets.worker_secret_values({"worker_secrets": {"app": {"KEY": "existing"}}}, {}, specs)
        self.assertEqual(json.loads(maps["APP_WORKER_SECRETS"]), {"KEY": "existing"})
        self.assertFalse(missing)

    def test_worker_maps_drop_only_the_exact_retired_csrf_binding(self):
        specs = {"links": {"github_secret": "LINKS_WORKER_SECRETS", "required": ["KEY"], "optional": []}}
        private = {"worker_secrets": {"links": {"KEY": "existing", "CSRF_SIGNING_KEY": 7}}}
        maps, missing = github_secrets.worker_secret_values(private, {}, specs)
        self.assertEqual(json.loads(maps["LINKS_WORKER_SECRETS"]), {"KEY": "existing"})
        self.assertEqual(private["worker_secrets"]["links"]["CSRF_SIGNING_KEY"], 7)
        self.assertFalse(missing)
        for name in ("csrf_signing_key", "CSRF_SIGNING_KEY_EXTRA", "UNDECLARED"):
            value = {
                "worker_secrets": {
                    "links": {"KEY": "existing", "CSRF_SIGNING_KEY": "retired", name: "synthetic-private"}
                }
            }
            with self.subTest(name=name), self.assertRaises(BootstrapError) as caught:
                github_secrets.worker_secret_values(value, {}, specs)
            self.assertEqual(str(caught.exception), "WORKER_SECRET_NAME_INVALID")
            self.assertNotIn("synthetic-private", str(caught.exception))
        with self.assertRaises(BootstrapError) as caught:
            github_secrets.worker_secret_values({"worker_secrets": {"links": {"KEY": 7}}}, {}, specs)
        self.assertEqual(str(caught.exception), "WORKER_SECRET_VALUE_INVALID")

    def test_a_borrowed_owner_identity_never_writes_or_replaces_a_map(self):
        """The Newsletter console borrows Home's owner identity (cloud_profile identity_from): bootstrap writes Home's
        map as before and none for the console, so the console never gets a GitHub secret and Home's map is never
        replaced by the identity alone."""
        import cloud_profile

        specs = cloud_profile.worker_secret_specs(ROOT)
        self.assertEqual(specs["newsletter-console"]["github_secret"], specs["home"]["github_secret"])
        scalar = {"DASHBOARD_ACCESS_OWNER": "owner@example.test", "DASHBOARD_CF_ANALYTICS_TOKEN": "synthetic-analytics"}
        maps, missing = github_secrets.worker_secret_values({}, scalar, specs, complete=False)
        self.assertEqual(maps, {})
        maps, missing = github_secrets.worker_secret_values(
            {"worker_secrets": {"home": {}}}, scalar, specs, complete=False
        )
        self.assertEqual(
            json.loads(maps["DASHBOARD_WORKER_SECRETS"]),
            {"ACCESS_OWNER": "owner@example.test", "CF_ANALYTICS_TOKEN": "synthetic-analytics"},
        )
        self.assertNotIn("NEWSLETTER_CONSOLE_WORKER_SECRETS", maps)
        maps, missing = github_secrets.worker_secret_values({}, scalar, specs)
        self.assertNotIn("NEWSLETTER_CONSOLE_WORKER_SECRETS", maps)
        self.assertFalse([name for name in missing if name.startswith("newsletter-console.")])
        with self.assertRaises(BootstrapError) as caught:
            github_secrets.worker_secret_values(
                {"worker_secrets": {"newsletter-console": {"ACCESS_OWNER": "synthetic-private"}}},
                scalar,
                specs,
                complete=False,
            )
        self.assertEqual(str(caught.exception), "WORKER_SECRETS_INVALID")
        self.assertNotIn("synthetic-private", str(caught.exception))

    def test_every_owner_identity_comes_from_the_owner_emails_on_a_fresh_account(self):
        """`prepare --mode fresh` derives the owner's identity once (Home's, from access_owner_emails); every Worker
        that requires ACCESS_OWNER gets it, including apps added after bootstrap was written, so the documented
        example input reports nothing missing (account_drill.py runs it end to end)."""
        import cloud_profile

        specs = cloud_profile.worker_secret_specs(ROOT)
        private = {"infra_values": {"access_owner_emails": ["owner@example.test", "alias@example.test"]}}
        scalar = private_input.generated_secrets(private, generate=True)
        maps, missing = github_secrets.worker_secret_values(private, scalar, specs)
        self.assertFalse([name for name in missing if ".ACCESS_OWNER" in name])
        for worker, spec in specs.items():
            if "ACCESS_OWNER" not in spec["required"] or "identity_from" in spec:
                continue
            with self.subTest(worker=worker):
                identity = json.loads(maps[spec["github_secret"]])
                self.assertEqual(identity["ACCESS_OWNER"], "owner@example.test")
                if "ACCESS_OWNER_ALIASES" in spec["optional"]:
                    self.assertEqual(identity["ACCESS_OWNER_ALIASES"], "alias@example.test")

    def test_cloud_fills_each_workers_service_token_from_the_apply(self):
        """`cloud` reads every machine identity's token from the apply (infra_state.TOKEN_OUTPUTS). On a new account
        they are new objects: Personal MCP's accepted operations token id replaces any earlier value and reaches the
        Worker's map; an adopted account keeps a configured value."""
        import bootstrap
        import cloud_profile

        tokens = {
            "personal_mcp_ops_bootstrap": {"client_id": "mcp-id.access", "client_secret": "synthetic-mcp-secret"},
            "personal_mcp_automation_bootstrap": {
                "client_id": "mcp-auto-id.access",
                "client_secret": "synthetic-mcp-auto-secret",
            },
            "codex_gateway_bootstrap": {"client_id": "codex-id.access", "client_secret": "synthetic-codex-secret"},
            "k3s_api_bootstrap": {"client_id": "k3s-id.access", "client_secret": "synthetic-k3s-secret"},
        }
        credentials = {"client_id": "deploy-id", "client_secret": "deploy-secret", "service_tokens": tokens}
        stale = {"PERSONAL_MCP_OPS_ACCESS_SERVICE_TOKENS": "old-account.access", "PLATFORM_ACCESS_CLIENT_ID": "old"}
        fresh = bootstrap.captured_secrets(credentials, stale, fresh=True)
        self.assertEqual(
            fresh,
            {
                "PLATFORM_ACCESS_CLIENT_ID": "deploy-id",
                "PLATFORM_ACCESS_CLIENT_SECRET": "deploy-secret",
                "PERSONAL_MCP_OPS_ACCESS_SERVICE_TOKENS": "mcp-id.access",
                "PERSONAL_MCP_AUTOMATION_ACCESS_SERVICE_TOKENS": "mcp-auto-id.access",
                "K3S_ACCESS_CLIENT_ID": "k3s-id.access",
                "K3S_ACCESS_CLIENT_SECRET": "synthetic-k3s-secret",
            },
        )
        adopted = bootstrap.captured_secrets(credentials, stale, fresh=False)
        # An adopted account without the transport pair takes it from the apply.
        self.assertEqual(adopted["K3S_ACCESS_CLIENT_SECRET"], "synthetic-k3s-secret")
        self.assertNotIn("PERSONAL_MCP_OPS_ACCESS_SERVICE_TOKENS", adopted)
        self.assertEqual(adopted["PLATFORM_ACCESS_CLIENT_ID"], "deploy-id")
        with self.assertRaisesRegex(BootstrapError, "PLATFORM_CREDENTIAL_OUTPUT_MISSING"):
            bootstrap.captured_secrets({**credentials, "service_tokens": {}}, {}, fresh=True)
        self.assertEqual(bootstrap.captured_secrets({}, {}, fresh=False), {})

        private = {
            "infra_values": {"access_owner_emails": ["owner@example.test"]},
            "github_secrets": fresh,
        }
        scalar = private_input.generated_secrets(private, generate=True)
        specs = cloud_profile.worker_secret_specs(ROOT)
        maps, _ = github_secrets.worker_secret_values(private, scalar, specs)
        mcp = json.loads(maps[specs["personal-mcp"]["github_secret"]])
        self.assertEqual(mcp["OPS_ACCESS_SERVICE_TOKENS"], "mcp-id.access")
        self.assertEqual(mcp["AUTOMATION_ACCESS_SERVICE_TOKENS"], "mcp-auto-id.access")
        self.assertNotIn("synthetic-codex-secret", json.dumps(maps))

    def test_a_service_token_output_carries_its_pair_or_is_refused(self):
        value = {"client_id": "id.access", "client_secret": "synthetic", "app_id": "app", "audience": "aud"}
        self.assertEqual(tofu_bootstrap.service_token(value), {"client_id": "id.access", "client_secret": "synthetic"})
        for broken in ({"client_id": "id.access"}, {"client_id": "", "client_secret": "x"}, {"client_secret": 1}):
            with self.subTest(broken=broken), self.assertRaisesRegex(BootstrapError, "SERVICE_TOKEN_OUTPUT_INVALID"):
                tofu_bootstrap.service_token(broken)

    def test_the_example_private_input_names_no_secret_bootstrap_refuses(self):
        """Every Worker secret example.private.json shows is one bootstrap accepts (none retired or owner-machine)."""
        import cloud_profile

        example = json.loads((ROOT / "tools/cloud-bootstrap/example.private.json").read_text())
        specs = cloud_profile.worker_secret_specs(ROOT)
        filled = {
            worker: {name: "synthetic-value" for name in bindings}
            for worker, bindings in example["worker_secrets"].items()
        }
        github_secrets.worker_secret_values(
            {"worker_secrets": filled},
            {},
            specs,
            complete=False,
            owner_machine=cloud_profile.owner_machine_secrets(ROOT),
        )

    def test_owner_machine_secrets_never_reach_github(self):
        specs = {"app": {"github_secret": "APP_WORKER_SECRETS", "required": ["KEY"], "optional": []}}
        owner_machine = {"app": ["GRANT_TOKEN"]}
        maps, _missing = github_secrets.worker_secret_values(
            {"worker_secrets": {"app": {"KEY": "existing"}}}, {}, specs, owner_machine=owner_machine
        )
        self.assertEqual(json.loads(maps["APP_WORKER_SECRETS"]), {"KEY": "existing"})
        for private, scalar in (
            ({"worker_secrets": {"app": {"KEY": "existing", "GRANT_TOKEN": "synthetic-grant"}}}, {}),
            ({"worker_secrets": {"app": {"KEY": "existing"}}}, {"APP_GRANT_TOKEN": "synthetic-grant"}),
        ):
            with (
                self.subTest(private=sorted(private["worker_secrets"]["app"]), scalar=sorted(scalar)),
                self.assertRaises(github_secrets.BootstrapError) as caught,
            ):
                github_secrets.worker_secret_values(private, scalar, specs, owner_machine=owner_machine)
            self.assertEqual(str(caught.exception), "WORKER_SECRET_OWNER_MACHINE_ONLY")
            self.assertNotIn("synthetic-grant", str(caught.exception))

    def test_gmail_grants_and_migrated_provider_connections_never_enter_github(self):
        import cloud_profile

        specs = cloud_profile.worker_secret_specs(ROOT)
        owner_machine = cloud_profile.owner_machine_secrets(ROOT)
        refused = {
            "todofy-core": ["GEMINI_API_KEY"],
            "mailsort": [
                "GMAIL_CLIENT_ID",
                "GMAIL_CLIENT_SECRET",
                "GMAIL_REFRESH_TOKEN",
                "ANTHROPIC_API_KEY",
                "CODEX_ENDPOINT_TOKEN",
                "CODEX_ACCESS_CLIENT_ID",
                "CODEX_ACCESS_CLIENT_SECRET",
            ],
            "model-router": ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
        }
        for worker, names in refused.items():
            prefix = specs[worker]["github_secret"].removesuffix("_WORKER_SECRETS")
            for name in names:
                for private, scalar in (
                    ({"worker_secrets": {worker: {name: "synthetic-private-provider"}}}, {}),
                    ({}, {prefix + "_" + name: "synthetic-private-provider"}),
                ):
                    with self.subTest(worker=worker, name=name), self.assertRaises(BootstrapError) as caught:
                        github_secrets.worker_secret_values(
                            private, scalar, specs, complete=False, owner_machine=owner_machine
                        )
                    self.assertEqual(str(caught.exception), "WORKER_SECRET_OWNER_MACHINE_ONLY")
                    self.assertNotIn("synthetic-private-provider", str(caught.exception))

    def test_a_new_production_environment_admits_main_and_pause_defaults(self):
        calls, api = github_api()
        result = github_config.initialize("owner/cloud", call=api)
        self.assertEqual(result["environments_created"], ["production"])
        environments = [
            (path, body)
            for path, method, body in calls
            if method in ("PUT", "POST") and "/environments/" in path and not path.endswith("/variables")
        ]
        self.assertEqual(
            environments,
            [
                (
                    "repos/owner/cloud/environments/production",
                    {"deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True}},
                ),
                (
                    "repos/owner/cloud/environments/production/deployment-branch-policies",
                    {"name": "main", "type": "branch"},
                ),
            ],
        )
        variables = {
            body["name"]: body["value"]
            for path, method, body in calls
            if method == "POST" and path.endswith("variables")
        }
        self.assertEqual(variables["TODOFY_PROCESSING_PAUSED"], "true")
        self.assertEqual(variables["MAIL_HERO_FORCE_SEND_PAUSED"], "true")
        self.assertEqual(variables["PERSONAL_CLOUD_AUTO_REPAIR"], "false")
        # Their deploy wrappers refuse a missing value.
        self.assertEqual(variables["MODEL_ROUTER_MAINTENANCE_MODE"], "false")
        self.assertEqual(variables["MAILSORT_MODE"], "off")
        # Home's passkey window is the production environment's alone.
        self.assertIn(
            ("repos/owner/cloud/environments/production/variables", "POST", "DASHBOARD_PASSKEY_REGISTRATION_UNTIL"),
            [(path, method, body["name"]) for path, method, body in calls if method == "POST"],
        )
        self.assertNotIn("DASHBOARD_PASSKEY_REGISTRATION_UNTIL", github_config.DEFAULT_VARIABLES)

    def test_existing_protection_and_flags_are_never_overwritten(self):
        calls, api = github_api(
            {"protection_rules": [{"type": "required_reviewers"}]},
            github_config.DEFAULT_VARIABLES,
            github_config.ENVIRONMENT_VARIABLES,
        )
        self.assertEqual(
            github_config.initialize("owner/cloud", call=api), {"environments_created": [], "variables_created": []}
        )
        self.assertEqual({method for _, method, _ in calls}, {"GET"})

    def test_extra_variables_update_derived_public_keys(self):
        key = {"name": "OPS_FIX_GRANT_PUBLIC_KEY", "value": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"}
        calls, api = github_api(
            {}, [*github_config.DEFAULT_VARIABLES, key["name"]], github_config.ENVIRONMENT_VARIABLES
        )
        result = github_config.initialize("owner/cloud", extra_variables={key["name"]: key["value"]}, call=api)
        self.assertEqual(result, {"environments_created": [], "variables_created": []})
        self.assertIn(("repos/owner/cloud/actions/variables/OPS_FIX_GRANT_PUBLIC_KEY", "PATCH", key), calls)


class Cloud(unittest.TestCase):
    def test_foreign_zone_account_stops_before_mutation(self):
        calls = []

        def fetch(token, path, method="GET", body=None):
            calls.append(method)
            return {"id": ZONE, "name": "example.invalid", "account": {"id": "c" * 32}}

        with self.assertRaisesRegex(BootstrapError, "TARGET_MISMATCH"):
            cloud_api.verify_target("synthetic", ACCOUNT, ZONE, "example.invalid", fetch)
        self.assertEqual(calls, ["GET"])

    def test_state_bucket_uses_explicit_account(self):
        calls = []
        cloud_api.create_state_bucket("synthetic", ACCOUNT, lambda *args: calls.append(args))
        self.assertEqual(calls[0][1:], ("/accounts/" + ACCOUNT + "/r2/buckets", "POST", {"name": "infra-state"}))

    def test_existing_workers_subdomain_is_never_renamed(self):
        calls = []

        def fetch(token, path, method="GET", body=None):
            calls.append(method)
            return {"subdomain": "existing"}

        with self.assertRaisesRegex(BootstrapError, "SUBDOMAIN_MISMATCH"):
            cloud_api.ensure_workers_subdomain("synthetic", ACCOUNT, "desired", True, fetch)
        self.assertEqual(calls, ["GET"])

    def test_mail_rule_requires_exact_dedicated_inbox_domain(self):
        adopt_metadata.validate_address("receive" + "@inbox.example.invalid", "example.invalid")
        for value in (
            "receive" + "@example.invalid",
            "receive" + "@other.example.invalid",
            "x\n" + "@inbox.example.invalid",
        ):
            with self.assertRaises(BootstrapError):
                adopt_metadata.validate_address(value, "example.invalid")

    def test_adopt_gate_only_allows_imports_and_noops(self):
        owner = "cloudflare_zero_trust_access_policy.owner"
        tofu_bootstrap.bootstrap_gate(planned(owner, "no-op"), "adopt")
        for actions in (["create"], ["update"], ["delete"], ["delete", "create"]):
            with self.assertRaises(BootstrapError):
                tofu_bootstrap.bootstrap_gate(planned(owner, *actions), "adopt")

    def test_extend_creates_only_explicit_new_resources_and_never_updates_existing(self):
        address = 'cloudflare_d1_database.app["tasks"]'
        tofu_bootstrap.bootstrap_gate(planned(address, "create"), "extend", (address,))
        with self.assertRaisesRegex(BootstrapError, "EXTEND_UNEXPECTED_CREATE"):
            tofu_bootstrap.bootstrap_gate(
                planned(address, "create"), "extend", ('cloudflare_d1_database.app["other"]',)
            )
        for actions in (["update"], ["delete"], ["delete", "create"]):
            with self.assertRaisesRegex(BootstrapError, "EXISTING_RESOURCE_CHANGE"):
                tofu_bootstrap.bootstrap_gate(planned(address, *actions), "extend", (address,))

    def check_only(self, mode, address, action, exit_code, **private):
        """`tofu_bootstrap.run --check-only` for a plan of one action: its report, credentials, the session's calls, the
        imports it started with and whether it may write the workers.dev subdomain."""
        operations, imports = [], []

        class Session:
            def __init__(self, **kwargs):
                assert not any(kwargs["work"].iterdir()), "session must start in an empty private directory"
                imports.append((kwargs["directory"] / "imports.tf").read_text())
                self.tofu = SimpleNamespace(init=lambda environment: operations.append("init"))

            def s3(self, method, key):
                operations.append(method)
                return 200, b""

            def plan_full(self, name):
                operations.append("plan")
                return exit_code, {"rows": [(action, address)]}, "", planned(address, action)

            def cleanup(self):
                operations.append("cleanup")

        private = {
            "infra_values": {
                "account_id": ACCOUNT,
                "access_owner_emails": ["owner"],
                "access_github_owner_emails": ["owner"],
                "access_allowed_idp_ids": ["idp"],
                "access_github_idp_id": "idp",
            },
            "cloudflare_api_token": "synthetic",
            "infra_state_passphrase": "synthetic-passphrase",
            **private,
        }
        profile = {
            "zone": "example.invalid",
            "workers_dev_subdomain": "desired",
            "vps": {"k3s_api_host": "k3s-api.example.invalid"},
        }
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(tofu_bootstrap, "verify_target"),
            mock.patch.object(tofu_bootstrap, "prepare"),
            mock.patch.object(tofu_bootstrap, "refuse_conflicts"),
            mock.patch.object(tofu_bootstrap, "ensure_workers_subdomain") as workers,
        ):
            report, credentials = tofu_bootstrap.run(
                private,
                profile,
                {"account_id": ACCOUNT, "zone_id": ZONE},
                mode,
                Path(directory),
                session_factory=Session,
                check_only=True,
            )
            self.assertFalse(credentials)
            self.assertEqual(workers.call_args.args[3], False)
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assertEqual(operations, ["HEAD", "HEAD", "init", "plan", "cleanup"])
        return report, imports[0]

    def test_a_checked_plan_never_writes_state_or_creates_account_resources(self):
        owner = "cloudflare_zero_trust_access_policy.owner"
        report, _ = self.check_only("adopt", owner, "no-op", 0)
        self.assertEqual(report, {"actions": {"no-op": 1}, "state_exists": True, "creates": []})
        # The gate stands between the plan and everything after it.
        with self.assertRaisesRegex(BootstrapError, "BOOTSTRAP_EXISTING_RESOURCE_CHANGE"):
            self.check_only("adopt", owner, "update", 2)

    def test_an_extension_plans_a_create_without_importing_the_new_object(self):
        address = 'cloudflare_r2_bucket.app["watch-evidence"]'
        report, imports = self.check_only("extend", address, "create", 2, create_addresses=[address])
        self.assertEqual(report["creates"], [address])
        self.assertNotIn('app["watch-evidence"]', imports)
        self.assertIn('app["mail-hero-store"]', imports)

    def test_operations_identities_are_managed_ids_and_never_owner_tables(self):
        """Personal MCP's operations connections are created by IaC: their ids land in managed_ids (accepted by the
        public inventory loader), not in the owner
        application or policy tables; the connections' audiences are recorded like any other (the generator accepts them
        ahead of the release that takes them). Nothing else an object holds is exported."""
        import cloud_profile

        self.assertEqual(inventory.MANAGED_ADDRESSES, cloud_profile.MANAGED_ADDRESSES)
        ids = {
            address: f"0000{index:04}-0000-4000-8000-000000000000"
            for index, address in enumerate(sorted(inventory.OPERATIONS_ADDRESSES), start=1)
        }
        audiences = {"personal-mcp-ops": "agent-audience", "personal-mcp-ops-owner": "owner-audience"}
        for fresh in (True, False):
            with self.subTest(fresh=fresh):
                result = exported({"access_aud": {"value": audiences}}, ids, fresh=fresh)
                self.assertEqual(result["access_audiences"], audiences)
                self.assertEqual(result["managed_ids"], ids)
                self.assertEqual((result["access_app_ids"], result["access_policy_ids"]), ({}, {}))
                self.assertNotIn("synthetic-hidden", json.dumps(result))
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE, "managed_ids": ids}, {})
        for address, identifier in ids.items():
            prefix = ACCOUNT if "_policy." in address else "accounts/" + ACCOUNT
            self.assertEqual(imports[address], f"{prefix}/{identifier}")

    def test_provider_import_segments_match_the_resource_kind(self):
        """Every managed address, not only those config/resources.toml records now: a new account records them all."""
        resources = tomllib.loads((ROOT / "config/resources.toml").read_text())
        every = dict.fromkeys(inventory.MANAGED_ADDRESSES, "00000000-0000-4000-8000-000000000000")
        imports = inventory.known_imports(resources, {}, every)
        self.assertLessEqual(inventory.MANAGED_ADDRESSES, imports.keys())
        segments = {
            "cloudflare_d1_database": 2,
            "cloudflare_r2_bucket": 3,
            "cloudflare_zero_trust_access_application": 3,
            "cloudflare_zero_trust_access_identity_provider": 3,
            "cloudflare_zero_trust_access_policy": 2,
            "cloudflare_zero_trust_access_service_token": 3,
            "cloudflare_zero_trust_tunnel_cloudflared": 2,
            "cloudflare_zero_trust_tunnel_cloudflared_config": 2,
            "cloudflare_dns_record": 2,
            "cloudflare_email_routing_rule": 2,
        }
        self.assertTrue(imports)
        for address, identifier in imports.items():
            kind = address.split(".")[0]
            with self.subTest(kind=kind):
                self.assertEqual(len(identifier.split("/")), segments[kind])
                if kind == "cloudflare_r2_bucket":
                    self.assertTrue(identifier.endswith("/default"))
                elif segments[kind] == 3:
                    self.assertTrue(identifier.startswith("accounts/"))

    def test_every_login_policy_and_machine_application_has_a_name_in_the_inventory(self):
        """A new account's inventory is written from the plan's addresses. One the exporter does not know keeps its HCL
        name, whose underscore config/resources.toml refuses, or is left out: only the New account drill would tell."""
        declared = re.findall(
            r'^resource "cloudflare_zero_trust_access_(policy|application)" "(\w+)"',
            "".join(path.read_text() for path in sorted((ROOT / "infra").glob("*.tf"))),
            re.MULTILINE,
        )
        self.assertGreater(len(declared), 10)
        managed = {address.partition("[")[0] for address in inventory.MANAGED_ADDRESSES}
        for kind, name in declared:
            address = f"cloudflare_zero_trust_access_{kind}.{name}"
            if address in managed or address == inventory.TABLES["access_app_ids"]:
                continue
            with self.subTest(address=address):
                if kind == "application":
                    self.assertIn(address, inventory.STANDALONE.values())
                else:
                    known = {hcl: key for key, hcl in inventory.POLICY_KEYS.items()}
                    self.assertRegex(known.get(name, name), r"\A[a-z][a-z0-9-]*\Z")

    def test_the_inference_client_digest_is_exported_from_its_public_output(self):
        """The Codex gateway's image bakes config/resources.toml access_client_digests: the exporter takes it from the
        public output (a digest of the client ID; the ID and secret stay in the sensitive handoff output)."""
        digest = "e" * 64

        def digests(output, base, fresh):
            return exported({"codex_gateway_client_digest": output}, recorded=base, fresh=fresh).get(
                "access_client_digests"
            )

        recorded = {**RECORDED, "access_client_digests": {"codex-gateway": "f" * 64}}
        for base in (RECORDED, recorded):
            self.assertEqual(digests({"value": digest}, base, False), {"codex-gateway": digest})
        # Unknown before a fresh account's apply: an extension keeps the recorded value, a fresh account has none.
        self.assertEqual(digests({"sensitive": False}, recorded, False), {"codex-gateway": "f" * 64})
        self.assertIsNone(digests({"sensitive": False}, recorded, True))
        self.assertNotIn("access_client_digests", exported())

    def test_the_owner_agents_client_id_is_exported_without_its_secret(self):
        """The Workers list the owner agent by its client ID (config/resources.toml owner_agent_client_id)."""
        agent, before = "e" * 32 + ".access", "f" * 32 + ".access"
        output = {"owner_agent_bootstrap": {"value": {"client_id": agent, "client_secret": "synthetic-hidden"}}}
        recorded = {**RECORDED, "owner_agent_client_id": before}
        result = exported(output, recorded=recorded)
        self.assertEqual(result["owner_agent_client_id"], agent)
        self.assertNotIn("synthetic-hidden", json.dumps(result))
        # Unknown before the apply: an extension keeps the recorded one, a fresh account has none.
        unknown = {"owner_agent_bootstrap": {"sensitive": True}}
        self.assertEqual(exported(unknown, recorded=recorded, fresh=False)["owner_agent_client_id"], before)
        self.assertNotIn("owner_agent_client_id", exported(unknown, recorded=recorded, fresh=True))

    def test_adoption_matches_every_declared_application_bucket(self):
        storage = (ROOT / "infra/storage.tf").read_text()
        # The string-to-string entries of this one map use TOML-compatible assignments.
        names = tomllib.loads(storage.split("r2_buckets = {", 1)[1].split("}", 1)[0])
        expected = {f'cloudflare_r2_bucket.app["{name}"]': f"{ACCOUNT}/{name}/default" for name in names}
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE}, {})
        self.assertIn('cloudflare_r2_bucket.app["watch-evidence"]', expected)
        self.assertEqual(
            {key: value for key, value in imports.items() if key.startswith("cloudflare_r2_bucket.")}, expected
        )

    def test_bucket_inventory_refuses_incomplete_maps(self):
        for text in ("", "r2_buckets = {\n}", 'r2_buckets = {\n"ok" = "one"\nother = var.name\n}'):
            with self.subTest(text=text), self.assertRaises(BootstrapError):
                inventory.application_buckets(text)

    def test_watch_evidence_bucket_is_adopted_by_exact_name(self):
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE}, {})
        self.assertEqual(imports['cloudflare_r2_bucket.app["watch-evidence"]'], ACCOUNT + "/watch-evidence/default")

    def test_fresh_and_adopt_inventory_retains_gateway_audience_and_drops_only_retired_backup(self):
        audiences = {
            "links": "worker-audience",
            "mail-hero": "mail-audience",
            "codex-gateway": "gateway-audience",
            "mail-hero-backup": "legacy-audience",
            "unexpected": "unexpected-audience",
        }
        kept = {name: value for name, value in audiences.items() if name != "mail-hero-backup"}
        for fresh in (True, False):
            with self.subTest(fresh=fresh):
                self.assertEqual(exported({"access_aud": {"value": audiences}}, fresh=fresh)["access_audiences"], kept)
        self.assertEqual(len(audiences), 5, "the full Terraform output remains available for drift checks")

    def test_only_missing_state_addresses_import_and_resume(self):
        calls = []
        session = SimpleNamespace(
            tofu=SimpleNamespace(run=lambda *args: calls.append(args) or 0),
            values_file=Path("/private/synthetic.tfvars"),
        )
        imports = {
            "cloudflare_zero_trust_access_identity_provider.github[0]": "accounts/selected/id",
            "cloudflare_zero_trust_access_application.mail_hero_backup[0]": "selected/legacy",
        }
        existing = {"cloudflare_zero_trust_access_application.mail_hero_backup"}
        with (
            mock.patch.object(state_imports, "addresses", return_value=existing),
            mock.patch.object(state_imports.infra_state, "backup_state") as backup,
        ):
            imported = state_imports.adopt(session, imports, True, {})
            backup.assert_called_once()
        self.assertEqual(imported, ["cloudflare_zero_trust_access_identity_provider.github[0]"])
        self.assertEqual(calls[0][0], "import")
        self.assertNotIn("apply", calls[0])
        with (
            mock.patch.object(state_imports, "addresses", return_value=existing | set(imported)),
            mock.patch.object(state_imports.infra_state, "backup_state") as backup,
        ):
            self.assertEqual(state_imports.adopt(session, imports, True, {}), [])
            backup.assert_not_called()

    def test_failed_import_keeps_only_sanitized_headlines_and_stops(self):
        address = 'cloudflare_d1_database.app["links"]'
        calls = []
        private_value = "sensitive-credential-" + "x" * 40
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "tofu.log"
            log.write_text('Error: Cannot import "' + private_value + '"\nprivate detail: ' + private_value)
            tofu = state_imports.infra_state.Tofu({}, log)
            tofu.run = lambda *args: calls.append(args) or 1
            session = SimpleNamespace(tofu=tofu, values_file=Path("/private/synthetic.tfvars"))
            with self.assertRaises(BootstrapError) as caught:
                state_imports.adopt(session, {address: "selected/id", "later": "selected/later"}, False, {})
        self.assertEqual(str(caught.exception), "BOOTSTRAP_IMPORT_FAILED")
        self.assertEqual(caught.exception.details, {"address": address, "headlines": ["Error: Cannot import <…>"]})
        self.assertNotIn(private_value, json.dumps(caught.exception.details))
        self.assertEqual(len(calls), 1)

    def test_adopt_metadata_prepare_validates_fresh_and_adopt_inputs(self):
        for code, values in (("INFRA_PRIVATE_INPUT_INVALID", "bad"), ("GITHUB_OAUTH_INPUT_REQUIRED", {})):
            with self.assertRaisesRegex(BootstrapError, code):
                adopt_metadata.prepare({"infra_values": values}, {}, "example.invalid", "fresh")

        fresh_private = {
            "infra_values": {
                "access_github_oauth": {"client_id": "cid", "client_secret": "csec"},
            },
            "github_secrets": {"MAIL_HERO_RECEIVE_ADDRESS": "inbox@inbox.example.invalid"},
        }
        adopt_metadata.prepare(fresh_private, {}, "example.invalid", "fresh")
        self.assertEqual(
            fresh_private["infra_values"],
            {
                "access_github_oauth": {"client_id": "cid", "client_secret": "csec"},
                "legacy_mail_hero_backup": False,
                "mail_route_ready": False,
                "mail_receive_address": "inbox@inbox.example.invalid",
            },
        )

        def fake_fetch(token, path):
            if path.endswith("/gh-idp"):
                return {"type": "github", "name": "GitHub SSO", "config": {"client_id": "gh-client"}}
            if path.endswith("/otp-idp"):
                return {"type": "onetimepin", "name": "One-time Pin"}
            if path.endswith("/rule-1"):
                return {
                    "name": "Mail Hero Rule",
                    "enabled": True,
                    "priority": 0,
                    "source": "api",
                    "actions": [{"type": "worker", "value": ["mail-hero"]}],
                    "matchers": [{"type": "literal", "field": "to", "value": "mail@inbox.example.invalid"}],
                }
            if path.endswith("/bad-rule"):
                return {"enabled": False, "actions": [], "matchers": []}
            raise AssertionError(f"unexpected path {path}")

        adopt_private = {
            "cloudflare_api_token": "tok",
            "infra_values": {
                "account_id": ACCOUNT,
                "access_github_idp_id": "gh-idp",
                "access_allowed_idp_ids": ["gh-idp", "otp-idp"],
            },
            "adopt_ids": {adopt_metadata.MAIL_RULE: "rule-1"},
        }
        adopt_metadata.prepare(
            adopt_private,
            {"zone_id": ZONE, "managed_ids": {}},
            "example.invalid",
            "adopt",
            fetch=fake_fetch,
        )
        self.assertEqual(
            adopt_private["infra_values"]["access_github_oauth"],
            {"client_id": "gh-client", "name": "GitHub SSO"},
        )
        self.assertEqual(adopt_private["infra_values"]["access_email_idp_name"], "One-time Pin")
        self.assertTrue(adopt_private["infra_values"]["mail_route_ready"])
        self.assertEqual(adopt_private["infra_values"]["mail_receive_address"], "mail@inbox.example.invalid")
        self.assertEqual(adopt_private["adopt_ids"][adopt_metadata.GITHUB], "gh-idp")
        self.assertEqual(adopt_private["adopt_ids"][adopt_metadata.EMAIL], "otp-idp")

        github = {"access_github_idp_id": "gh-idp"}
        for code, values, fetch in (
            ("ADOPT_GITHUB_ID_REQUIRED", {}, fake_fetch),
            ("ADOPT_GITHUB_IDENTITY_MISMATCH", github, lambda token, path: {"type": "other"}),
            ("ADOPT_EMAIL_IDENTITY_AMBIGUOUS", {**github, "access_allowed_idp_ids": []}, fake_fetch),
            ("ADOPT_MAIL_RULE_MISMATCH", {**github, "access_allowed_idp_ids": ["otp-idp"]}, fake_fetch),
        ):
            private = {
                "cloudflare_api_token": "tok",
                "infra_values": {"account_id": ACCOUNT, **values},
                "adopt_ids": {adopt_metadata.MAIL_RULE: "bad-rule"},
            }
            with self.subTest(code=code), self.assertRaisesRegex(BootstrapError, code):
                adopt_metadata.prepare(private, {"zone_id": ZONE}, "example.invalid", "adopt", fetch=fetch)


class Finalize(unittest.TestCase):
    def test_first_releases_name_every_durable_object_namespace(self):
        # finalize requires the namespaces read from these apps' first releases to be exactly DO_KEYS, so an app missing
        # here stops every fresh or adopt rebuild with FIRST_RELEASE_NAMESPACE_MISSING, and a class missing from DO_KEYS
        # is never captured. The release units come from control.py (on sys.path through finalize), so the test reads
        # only finalize's APPS, however that is written.
        from control import WORKERS, read_toml

        bound = {
            binding["class_name"]
            for app in finalize.APPS
            for path in WORKERS[app]
            for binding in read_toml(ROOT / path).get("durable_objects", {}).get("bindings", [])
        }
        self.assertEqual(bound, set(finalize.DO_KEYS))

    @staticmethod
    def runs(*answers):
        """Each command finalize starts, in turn, exits and prints as given."""
        results = [SimpleNamespace(returncode=code, stdout=stdout) for code, stdout in answers]
        return mock.patch.object(finalize.subprocess, "run", side_effect=results)

    @staticmethod
    def namespaces(resources=None):
        return finalize.namespaces(
            {"cloudflare_api_token": "tok"},
            {"repository": "owner/repo"},
            resources or {},
            github=SimpleNamespace(),
            cloud=SimpleNamespace(),
        )

    def test_the_github_client_reads_json_or_stops(self):
        with self.runs((0, b'{"ok":true}')):
            self.assertEqual(finalize.Github().call("repos/x/y"), {"ok": True})
        for code, answer in (
            ("GITHUB_DEPLOYMENT_METADATA_UNAVAILABLE", (1, b"")),
            ("GITHUB_DEPLOYMENT_METADATA_INVALID", (0, b"not-json")),
        ):
            with self.subTest(code=code), self.runs(answer), self.assertRaisesRegex(BootstrapError, code):
                finalize.Github().call("repos/x/y")

    def test_namespaces_come_from_the_verified_first_releases(self):
        sha, checked = "a" * 40, "c" * 40
        source = ((0, f"{sha}\n".encode()), (0, f"{checked}\n".encode()))
        first, *others = finalize.DO_KEYS.values()
        namespaces = {key: f"{index:032x}" for index, key in enumerate((first, *others), start=1)}
        release = {"sha": sha, "payload": {"workers": [{"script": "worker-a"}, {"script": "worker-b"}]}}

        def observe(cloud, config, desired, resources, build, *, baseline, tree):
            return {
                "changes": [] if (build, tree) == (sha, checked) else [{"field": "BUILD_TREE"}],
                "namespaces": {key: namespaces[key] for key in ([first] if config["name"] == "worker-a" else others)},
            }

        for code, answers in (
            ("BOOTSTRAP_SOURCE_SHA_INVALID", ((1, b"bad"),)),
            ("BOOTSTRAP_SOURCE_TREE_INVALID", (source[0], (128, b""))),
        ):
            with self.subTest(code=code), self.runs(*answers), self.assertRaisesRegex(BootstrapError, code):
                self.namespaces()
        with (
            mock.patch.object(finalize, "APPS", ("a", "b")),
            mock.patch.object(finalize, "last_good", return_value=release) as last_good,
            mock.patch.object(
                finalize,
                "release_inputs",
                side_effect=lambda src, app: (
                    None,
                    None,
                    [{"name": "worker-" + app}],
                    {"worker-a": {}, "worker-b": {}},
                ),
            ),
            mock.patch.object(finalize, "observe", side_effect=observe),
        ):
            with self.runs(*source):
                self.assertEqual(self.namespaces(), namespaces)
            with self.runs(*source), self.assertRaisesRegex(BootstrapError, "EXISTING_NAMESPACE_BASELINE_CHANGED"):
                self.namespaces({"durable_objects": {first: "f" * 32}})
            last_good.side_effect = finalize.ReleaseError("API_ERROR")
            with (
                self.runs(*source),
                self.assertRaisesRegex(BootstrapError, "FIRST_RELEASE_PROVIDER_METADATA_UNVERIFIED"),
            ):
                self.namespaces()


class InventoryPullRequest(unittest.TestCase):
    def test_inventory_pr_enforces_allowed_file_scope_and_creates_pr(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary) / "repo"
            (repo / "config").mkdir(parents=True)
            (repo / "config/resources.toml").write_text("account_id = 'a'\n")

            for answer in (
                {"side_effect": OSError("spawn failed")},
                {"return_value": SimpleNamespace(returncode=1, stdout=b"")},
            ):
                with (
                    mock.patch.object(inventory_pr.subprocess, "run", **answer),
                    self.assertRaisesRegex(BootstrapError, "INVENTORY_PR_COMMAND_FAILED"),
                ):
                    inventory_pr._run(["git", "status"], repo)

            sha = "a" * 40

            def make_runner(diff_output: str):
                calls = []

                def fake_run(arguments, cwd):
                    calls.append(arguments)
                    if arguments == ["git", "rev-parse", "HEAD"]:
                        return sha
                    if arguments[:2] == ["git", "clone"]:
                        target = Path(arguments[-1])
                        (target / "config").mkdir(parents=True, exist_ok=True)
                        return ""
                    if arguments == ["git", "diff", "--name-only"]:
                        return diff_output
                    if arguments[:3] == ["gh", "pr", "create"]:
                        return "https://github.com/owner/cloud/pull/42"
                    return ""

                return calls, fake_run

            _, empty_runner = make_runner("")
            with mock.patch.object(inventory_pr, "_run", side_effect=empty_runner):
                self.assertEqual(inventory_pr.create(repo, "owner/cloud"), "")

            _, forbidden_runner = make_runner("config/resources.toml\nsecret.txt")
            with (
                mock.patch.object(inventory_pr, "_run", side_effect=forbidden_runner),
                self.assertRaisesRegex(BootstrapError, "INVENTORY_PR_SCOPE_INVALID"),
            ):
                inventory_pr.create(repo, "owner/cloud")

            calls, valid_runner = make_runner(
                "config/resources.toml\ninfra/ids.tf\ndashboard/worker/src/account-inventory.json"
            )
            with mock.patch.object(inventory_pr, "_run", side_effect=valid_runner):
                url = inventory_pr.create(repo, "owner/cloud")
            self.assertEqual(url, "https://github.com/owner/cloud/pull/42")
            self.assertTrue(any(cmd[:3] == ["gh", "workflow", "run"] for cmd in calls))
            # The first namespaces change Home's account inventory too: the PR regenerates it with the other files.
            self.assertTrue(any(cmd[1:] == ["tools/service-catalog/inventory.py", "--generate"] for cmd in calls))


if __name__ == "__main__":
    unittest.main()
