"""Synthetic bootstrap checks: account scoping, secret reuse and read-only adoption."""

import contextlib
import io
import json
import re
import stat
import subprocess
import sys
import tempfile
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


def inventory_pr_generators():
    """The scripts inventory_pr.create runs, read from its source in order."""
    text = (ROOT / "tools/cloud-bootstrap/inventory_pr.py").read_text()
    return re.findall(r'\[sys\.executable, "([^"]+)"', text)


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
                "newsletter_env": {"SMTP_PASSWORD": "existing-smtp", "NEWSLETTER_EDITOR_TOKEN": "existing-editor"},
                "platform_env": {"PLATFORM_DEPLOY_TOKEN": "existing-deploy"},
                "fleet_key": "existing-hmac",
            }
        }
        configured = private_input.generated_secrets(value)
        vps = private_input.vps_credentials(value, configured, "new-connector")
        self.assertEqual(vps["newsletter_env"]["SMTP_PASSWORD"], "existing-smtp")
        self.assertEqual(vps["newsletter_env"]["NEWSLETTER_EDITOR_TOKEN"], "existing-editor")
        self.assertEqual(vps["platform_env"]["PLATFORM_DEPLOY_TOKEN"], "existing-deploy")
        self.assertEqual(vps["fleet_key"], "existing-hmac")
        self.assertNotIn("services_connector_token", vps)
        vps_with_services = private_input.vps_credentials(
            value, configured, "new-connector", services_connector="new-services-connector"
        )
        self.assertEqual(vps_with_services["services_connector_token"], "new-services-connector")

    def test_gateway_private_input_keeps_only_the_independent_inference_token(self):
        value = {"vps": {"codex_gateway_env": {"CODEX_GATEWAY_TOKEN": "existing-inference"}}}
        configured = private_input.generated_secrets(value)
        vps = private_input.vps_credentials(value, configured, "connector")
        self.assertEqual(vps["codex_gateway_env"], value["vps"]["codex_gateway_env"])
        value["vps"]["codex_gateway_env"]["PLATFORM_DEPLOY_TOKEN"] = "forbidden"
        with self.assertRaisesRegex(BootstrapError, "VPS_PRIVATE_INPUT_INVALID"):
            private_input.vps_credentials(value, configured, "connector")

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
                configured = {"CF_API_TOKEN": "first", **({"CF_DEPLOY_TOKEN": given} if given else {})}
                with (
                    self.subTest(mode=mode, given=given),
                    tempfile.TemporaryDirectory() as directory,
                    mock.patch.object(bootstrap, "read_private", return_value={"connector_token": "synthetic"}),
                    mock.patch.object(bootstrap, "materialize", return_value=(configured, [])),
                    mock.patch.object(bootstrap, "vps_credentials", return_value={}),
                    mock.patch.object(bootstrap, "derived_variables", return_value={}),
                    mock.patch.object(bootstrap, "initialize_github", return_value={}),
                    mock.patch.object(bootstrap, "update_private") as saved,
                    mock.patch.object(bootstrap, "write_private"),
                    mock.patch.object(bootstrap, "store_production", return_value=[]) as store,
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    arguments = ["secrets", "--mode", mode, "--private-file", "unused.json"]
                    self.assertEqual(bootstrap.main([*arguments, "--output", directory + "/vps.json"]), 0)
                    self.assertEqual(store.call_args.args[1]["CF_DEPLOY_TOKEN"], stored_value)
                    self.assertEqual(store.call_args.kwargs, {"keep": frozenset(keep)})
                    # The copy never enters the private file, where a later first token would make it look narrowed.
                    saved_token = saved.call_args.args[1]["github_secrets"].get("CF_DEPLOY_TOKEN")
                    self.assertEqual(saved_token, "narrow" if given == "narrow" else None)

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
        they are new objects: Home's platform operations token and Personal MCP's accepted operations token id replace
        any earlier value and reach the Workers' maps; an adopted account keeps a configured value. Home's operations
        bearer is the VPS private input's (platform_env), never a second value."""
        import bootstrap
        import cloud_profile

        tokens = {
            "platform_ops_bootstrap": {"client_id": "ops-id.access", "client_secret": "synthetic-ops-secret"},
            "personal_mcp_ops_bootstrap": {"client_id": "mcp-id.access", "client_secret": "synthetic-mcp-secret"},
            "personal_mcp_automation_bootstrap": {
                "client_id": "mcp-auto-id.access",
                "client_secret": "synthetic-mcp-auto-secret",
            },
            "codex_gateway_bootstrap": {"client_id": "codex-id.access", "client_secret": "synthetic-codex-secret"},
            "k3s_api_bootstrap": {"client_id": "k3s-id.access", "client_secret": "synthetic-k3s-secret"},
        }
        credentials = {"client_id": "deploy-id", "client_secret": "deploy-secret", "service_tokens": tokens}
        stale = {"DASHBOARD_PLATFORM_OPS_ACCESS_CLIENT_ID": "old-account.access", "PLATFORM_ACCESS_CLIENT_ID": "old"}
        fresh = bootstrap.captured_secrets(credentials, stale, fresh=True)
        self.assertEqual(
            fresh,
            {
                "PLATFORM_ACCESS_CLIENT_ID": "deploy-id",
                "PLATFORM_ACCESS_CLIENT_SECRET": "deploy-secret",
                "DASHBOARD_PLATFORM_OPS_ACCESS_CLIENT_ID": "ops-id.access",
                "DASHBOARD_PLATFORM_OPS_ACCESS_CLIENT_SECRET": "synthetic-ops-secret",
                "PERSONAL_MCP_OPS_ACCESS_SERVICE_TOKENS": "mcp-id.access",
                "PERSONAL_MCP_AUTOMATION_ACCESS_SERVICE_TOKENS": "mcp-auto-id.access",
                "K3S_ACCESS_CLIENT_ID": "k3s-id.access",
                "K3S_ACCESS_CLIENT_SECRET": "synthetic-k3s-secret",
            },
        )
        adopted = bootstrap.captured_secrets(credentials, stale, fresh=False)
        # An adopted account without the transport pair takes it from the apply.
        self.assertEqual(adopted["K3S_ACCESS_CLIENT_SECRET"], "synthetic-k3s-secret")
        self.assertNotIn("DASHBOARD_PLATFORM_OPS_ACCESS_CLIENT_ID", adopted)
        self.assertEqual(adopted["PLATFORM_ACCESS_CLIENT_ID"], "deploy-id")
        with self.assertRaisesRegex(BootstrapError, "PLATFORM_CREDENTIAL_OUTPUT_MISSING"):
            bootstrap.captured_secrets({**credentials, "service_tokens": {}}, {}, fresh=True)
        self.assertEqual(bootstrap.captured_secrets({}, {}, fresh=False), {})

        private = {
            "infra_values": {"access_owner_emails": ["owner@example.test"]},
            "github_secrets": fresh,
            "vps": {"platform_env": {"PLATFORM_OPS_TOKEN": "synthetic-operations-bearer-0001"}},
        }
        scalar = private_input.generated_secrets(private, generate=True)
        specs = cloud_profile.worker_secret_specs(ROOT)
        maps, _ = github_secrets.worker_secret_values(private, scalar, specs)
        home = json.loads(maps[specs["home"]["github_secret"]])
        self.assertEqual(
            {name: home[name] for name in home if name.startswith("PLATFORM_OPS_")},
            {
                "PLATFORM_OPS_ACCESS_CLIENT_ID": "ops-id.access",
                "PLATFORM_OPS_ACCESS_CLIENT_SECRET": "synthetic-ops-secret",
                "PLATFORM_OPS_TOKEN": "synthetic-operations-bearer-0001",
            },
        )
        mcp = json.loads(maps[specs["personal-mcp"]["github_secret"]])
        self.assertEqual(mcp["OPS_ACCESS_SERVICE_TOKENS"], "mcp-id.access")
        self.assertEqual(mcp["AUTOMATION_ACCESS_SERVICE_TOKENS"], "mcp-auto-id.access")
        self.assertNotIn("synthetic-codex-secret", json.dumps(maps))
        private["github_secrets"] = {**fresh, "DASHBOARD_PLATFORM_OPS_TOKEN": "another-operations-bearer-0002"}
        with self.assertRaisesRegex(BootstrapError, "WORKER_SECRET_CONSUMER_MISMATCH"):
            private_input.generated_secrets(private, generate=False)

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

    def test_bootstrap_refuses_the_mailsort_gmail_grant_from_the_repository_declarations(self):
        import cloud_profile

        specs = cloud_profile.worker_secret_specs(ROOT)
        owner_machine = cloud_profile.owner_machine_secrets(ROOT)
        for name in ("GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"):
            with self.subTest(name=name), self.assertRaises(github_secrets.BootstrapError):
                github_secrets.worker_secret_values(
                    {}, {"MAILSORT_" + name: "synthetic"}, specs, complete=False, owner_machine=owner_machine
                )

    def test_migrated_and_router_provider_connections_never_enter_github(self):
        import cloud_profile

        specs = cloud_profile.worker_secret_specs(ROOT)
        owner_machine = cloud_profile.owner_machine_secrets(ROOT)
        retired = {
            "todofy-core": ["GEMINI_API_KEY"],
            "mailsort": [
                "ANTHROPIC_API_KEY",
                "CODEX_ENDPOINT_TOKEN",
                "CODEX_ACCESS_CLIENT_ID",
                "CODEX_ACCESS_CLIENT_SECRET",
            ],
            "model-router": ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
        }
        for worker, names in retired.items():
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
        calls = []

        def api(path, method="GET", body=None, missing=False):
            calls.append((path, method, body))
            if path == "repos/owner/cloud":
                return {"default_branch": "main", "owner": {"id": 7, "type": "User"}}
            if method == "GET" and missing:
                return None
            if "/variables?" in path:
                return {"variables": []}
            return {}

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
        writes = []

        def api(path, method="GET", body=None, missing=False):
            if method != "GET":
                writes.append((path, method, body))
                return {}
            if path == "repos/owner/cloud":
                return {"default_branch": "main", "owner": {"id": 7, "type": "User"}}
            if "/variables?" in path:
                return {
                    "variables": [
                        {"name": name, "value": "operator-existing"}
                        for name in [*github_config.DEFAULT_VARIABLES, *github_config.ENVIRONMENT_VARIABLES]
                    ]
                }
            return {"protection_rules": [{"type": "required_reviewers"}]}

        self.assertEqual(
            github_config.initialize("owner/cloud", call=api), {"environments_created": [], "variables_created": []}
        )
        self.assertFalse(writes)

    def test_the_retired_website_schedule_flag_is_never_created(self):
        self.assertNotIn("WEBSITE_SCHEDULED_RECONCILE", github_config.DEFAULT_VARIABLES)

    def test_extra_variables_create_or_update_derived_public_keys(self):
        calls = []

        def api(path, method="GET", body=None, missing=False):
            calls.append((path, method, body))
            if path == "repos/owner/cloud":
                return {"default_branch": "main"}
            if "/environments/production/variables?" in path:
                return {"variables": [{"name": name, "value": "x"} for name in github_config.ENVIRONMENT_VARIABLES]}
            if "/actions/variables?" in path:
                return {
                    "variables": [
                        *({"name": name, "value": "x"} for name in github_config.DEFAULT_VARIABLES),
                        {"name": "OPS_FIX_GRANT_PUBLIC_KEY", "value": "old"},
                    ]
                }
            return {}

        result = github_config.initialize(
            "owner/cloud",
            extra_variables={"OPS_FIX_GRANT_PUBLIC_KEY": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"},
            call=api,
        )
        self.assertEqual(result, {"environments_created": [], "variables_created": []})
        self.assertIn(
            (
                "repos/owner/cloud/actions/variables/OPS_FIX_GRANT_PUBLIC_KEY",
                "PATCH",
                {"name": "OPS_FIX_GRANT_PUBLIC_KEY", "value": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"},
            ),
            calls,
        )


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
        plan = {
            "resource_changes": [
                {
                    "mode": "managed",
                    "type": "cloudflare_zero_trust_access_policy",
                    "address": "cloudflare_zero_trust_access_policy.owner",
                    "change": {"actions": ["no-op"]},
                }
            ]
        }
        tofu_bootstrap.bootstrap_gate(plan, "adopt")
        for action in (["create"], ["update"], ["delete"], ["delete", "create"]):
            plan["resource_changes"][0]["change"]["actions"] = action
            with self.assertRaises(BootstrapError):
                tofu_bootstrap.bootstrap_gate(plan, "adopt")

    def test_extend_creates_only_explicit_new_resources_and_never_updates_existing(self):
        address = 'cloudflare_d1_database.app["tasks"]'
        plan = {
            "resource_changes": [
                {
                    "mode": "managed",
                    "type": "cloudflare_d1_database",
                    "address": address,
                    "change": {"actions": ["create"]},
                }
            ]
        }
        tofu_bootstrap.bootstrap_gate(plan, "extend", (address,))
        with self.assertRaisesRegex(BootstrapError, "EXTEND_UNEXPECTED_CREATE"):
            tofu_bootstrap.bootstrap_gate(plan, "extend", ('cloudflare_d1_database.app["other"]',))
        for actions in (["update"], ["delete"], ["delete", "create"]):
            plan["resource_changes"][0]["change"]["actions"] = actions
            with self.assertRaisesRegex(BootstrapError, "EXISTING_RESOURCE_CHANGE"):
                tofu_bootstrap.bootstrap_gate(plan, "extend", (address,))

    def test_adopt_plan_never_writes_state_or_creates_account_resources(self):
        plan = {
            "resource_changes": [
                {
                    "mode": "managed",
                    "type": "cloudflare_zero_trust_access_policy",
                    "address": "cloudflare_zero_trust_access_policy.owner",
                    "change": {"actions": ["no-op"]},
                }
            ]
        }
        operations = []

        class Session:
            def __init__(self, **kwargs):
                self.work = kwargs["work"]
                assert not any(self.work.iterdir()), "session must start in an empty private directory"
                self.tofu = SimpleNamespace(init=lambda environment: operations.append("init"))

            def s3(self, method, key):
                operations.append(method)
                return 200, b""

            def plan_full(self, name):
                operations.append("plan")
                return 0, {"rows": [("no-op", "owner")]}, "", plan

            def cleanup(self):
                operations.append("cleanup")

        values = {
            "account_id": ACCOUNT,
            "access_owner_emails": ["owner"],
            "access_github_owner_emails": ["owner"],
            "access_allowed_idp_ids": ["idp"],
            "access_github_idp_id": "idp",
        }
        private = {
            "infra_values": values,
            "cloudflare_api_token": "synthetic",
            "infra_state_passphrase": "synthetic-passphrase",
        }
        resources = {"account_id": ACCOUNT, "zone_id": ZONE, "managed_ids": {}, "standalone_access_app_ids": {}}
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(tofu_bootstrap, "verify_target"),
            mock.patch.object(tofu_bootstrap, "prepare"),
            mock.patch.object(tofu_bootstrap, "ensure_workers_subdomain") as workers,
        ):
            report, credentials = tofu_bootstrap.run(
                private,
                {"zone": "example.invalid", "workers_dev_subdomain": "desired"},
                resources,
                "adopt",
                Path(directory),
                session_factory=Session,
                check_only=True,
            )
            self.assertEqual(report, {"actions": {"no-op": 1}, "state_exists": True, "creates": []})
            self.assertFalse(credentials)
            self.assertEqual(workers.call_args.args[3], False)
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assertEqual(operations, ["HEAD", "HEAD", "init", "plan", "cleanup"])

    def test_inventory_does_not_export_private_attributes(self):
        plan = {
            "planned_values": {
                "outputs": {
                    "access_aud": {"value": {"app": "public-audience"}},
                    "d1_database_ids": {"value": {"app": "public-db"}},
                },
                "root_module": {
                    "resources": [
                        {
                            "mode": "managed",
                            "address": "cloudflare_zero_trust_access_service_token.platform_deploy",
                            "values": {"id": "public-id", "client_secret": "synthetic-hidden"},
                        }
                    ]
                },
            }
        }
        previous = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}
        self.assertNotIn("synthetic-hidden", json.dumps(inventory.exported_resources(previous, plan, fresh=True)))

    def test_operations_connection_identities_are_managed_ids_and_never_owner_tables(self):
        """Personal MCP's operations connections are created by IaC: their application, token and policy ids land in
        managed_ids (accepted by the public inventory loader), not in the owner application or policy tables; their
        audiences are recorded like any other (the generator accepts them ahead of the release that takes them)."""
        import cloud_profile

        self.assertEqual(inventory.MANAGED_ADDRESSES, cloud_profile.MANAGED_ADDRESSES)
        ids = {
            address: f"0000000{index}-0000-4000-8000-000000000000"
            for index, address in enumerate(sorted(inventory.OPERATIONS_ADDRESSES), start=1)
        }
        plan = {
            "planned_values": {
                "outputs": {
                    "access_aud": {
                        "value": {"personal-mcp-ops": "agent-audience", "personal-mcp-ops-owner": "owner-audience"}
                    },
                    "d1_database_ids": {"value": {}},
                },
                "root_module": {
                    "resources": [
                        {
                            "mode": "managed",
                            "address": address,
                            "values": {"id": identifier, "client_secret": "synthetic-hidden"},
                        }
                        for address, identifier in ids.items()
                    ]
                },
            }
        }
        previous = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}
        exported = inventory.exported_resources(previous, plan, fresh=False)
        self.assertEqual(
            exported["access_audiences"],
            {"personal-mcp-ops": "agent-audience", "personal-mcp-ops-owner": "owner-audience"},
        )
        self.assertEqual(exported["managed_ids"], ids)
        self.assertEqual(exported["access_app_ids"], {})
        self.assertEqual(exported["access_policy_ids"], {})
        self.assertNotIn("synthetic-hidden", json.dumps(exported))
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE, "managed_ids": ids}, {})
        for address, identifier in ids.items():
            self.assertEqual(imports[address], ACCOUNT + "/" + identifier)

    def test_the_inference_client_digest_is_exported_from_its_public_output(self):
        """The Codex gateway's image bakes config/resources.toml access_client_digests: the exporter takes it from the
        public output (a digest of the client ID; the ID and secret stay in the sensitive handoff output)."""
        digest = "e" * 64
        previous = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}

        def exported(outputs, base, fresh):
            plan = {
                "planned_values": {
                    "outputs": {"access_aud": {"value": {}}, "d1_database_ids": {"value": {}}, **outputs},
                    "root_module": {"resources": []},
                }
            }
            return inventory.exported_resources(base, plan, fresh=fresh)

        output = {"codex_gateway_client_digest": {"value": digest}}
        self.assertEqual(exported(output, previous, False)["access_client_digests"], {"codex-gateway": digest})
        recorded = {**previous, "access_client_digests": {"codex-gateway": "f" * 64}}
        self.assertEqual(exported(output, recorded, False)["access_client_digests"], {"codex-gateway": digest})
        # Unknown before a fresh account's apply: an extension keeps the recorded value, a fresh account has none.
        unknown = {"codex_gateway_client_digest": {"sensitive": False}}
        self.assertEqual(exported(unknown, recorded, False)["access_client_digests"], {"codex-gateway": "f" * 64})
        self.assertNotIn("access_client_digests", exported(unknown, recorded, True))
        self.assertNotIn("access_client_digests", exported({}, previous, False))

    def test_platform_operations_identities_are_managed_ids_and_never_owner_tables(self):
        """Home's platform operations token, its policy and path application are created by IaC, like the inference
        gateway's: their ids land in managed_ids (accepted by the public inventory loader), not in the owner tables."""
        import cloud_profile

        self.assertEqual(inventory.MANAGED_ADDRESSES, cloud_profile.MANAGED_ADDRESSES)
        addresses = sorted(
            f"cloudflare_zero_trust_access_{kind}.platform_ops" for kind in ("service_token", "policy", "application")
        )
        ids = {
            address: f"0000000{index}-0000-4000-8000-000000000000" for index, address in enumerate(addresses, start=1)
        }
        plan = {
            "planned_values": {
                "outputs": {"access_aud": {"value": {}}, "d1_database_ids": {"value": {}}},
                "root_module": {
                    "resources": [
                        {
                            "mode": "managed",
                            "address": address,
                            "values": {"id": identifier, "client_secret": "synthetic-hidden"},
                        }
                        for address, identifier in ids.items()
                    ]
                },
            }
        }
        previous = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}
        exported = inventory.exported_resources(previous, plan, fresh=False)
        self.assertEqual(exported["managed_ids"], ids)
        self.assertEqual(exported["access_app_ids"], {})
        self.assertEqual(exported["access_policy_ids"], {})
        self.assertNotIn("synthetic-hidden", json.dumps(exported))
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE, "managed_ids": ids}, {})
        for address, identifier in ids.items():
            self.assertEqual(imports[address], ACCOUNT + "/" + identifier)

    def test_watch_evidence_bucket_is_adopted_by_exact_name(self):
        imports = inventory.known_imports({"account_id": ACCOUNT, "zone_id": ZONE}, {})
        self.assertEqual(imports['cloudflare_r2_bucket.app["watch-evidence"]'], ACCOUNT + "/watch-evidence")

    def test_watch_evidence_extension_plans_a_create_without_importing_the_new_bucket(self):
        address = 'cloudflare_r2_bucket.app["watch-evidence"]'
        plan = {
            "resource_changes": [
                {
                    "mode": "managed",
                    "type": "cloudflare_r2_bucket",
                    "address": address,
                    "change": {"actions": ["create"]},
                }
            ]
        }

        class Session:
            def __init__(self, **kwargs):
                imports = (kwargs["directory"] / "imports.tf").read_text()
                assert 'app["watch-evidence"]' not in imports
                assert 'app["mail-hero-store"]' in imports
                self.tofu = SimpleNamespace(init=lambda environment: None)

            def s3(self, method, key):
                return 200, b""

            def plan_full(self, name):
                return 2, {"rows": [("create", address)]}, "", plan

            def cleanup(self):
                pass

        values = {
            "account_id": ACCOUNT,
            "access_owner_emails": ["owner"],
            "access_github_owner_emails": ["owner"],
            "access_allowed_idp_ids": ["idp"],
            "access_github_idp_id": "idp",
        }
        private = {
            "infra_values": values,
            "cloudflare_api_token": "synthetic",
            "infra_state_passphrase": "synthetic-passphrase",
            "create_addresses": [address],
        }
        resources = {"account_id": ACCOUNT, "zone_id": ZONE}
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(tofu_bootstrap, "verify_target"),
            mock.patch.object(tofu_bootstrap, "prepare"),
            mock.patch.object(tofu_bootstrap, "ensure_workers_subdomain"),
            mock.patch.object(tofu_bootstrap, "refuse_conflicts"),
        ):
            report, credentials = tofu_bootstrap.run(
                private,
                {
                    "zone": "example.invalid",
                    "workers_dev_subdomain": "desired",
                    "vps": {"k3s_api_host": "k3s-api.example.invalid"},
                },
                resources,
                "extend",
                Path(directory),
                session_factory=Session,
                check_only=True,
            )
        self.assertEqual(report["creates"], [address])
        self.assertFalse(credentials)

    def test_fresh_and_adopt_inventory_retains_gateway_audience_and_drops_only_retired_backup(self):
        audiences = {
            "links": "worker-audience",
            "mail-hero": "mail-audience",
            "codex-gateway": "gateway-audience",
            "mail-hero-backup": "legacy-audience",
            "unexpected": "unexpected-audience",
        }
        plan = {
            "planned_values": {
                "outputs": {"access_aud": {"value": audiences}, "d1_database_ids": {"value": {}}},
                "root_module": {"resources": []},
            }
        }
        previous = {"account_id": ACCOUNT, "zone_id": ZONE, "d1_databases": {}, "durable_objects": {}}
        for fresh in (True, False):
            with self.subTest(fresh=fresh):
                exported = inventory.exported_resources(previous, plan, fresh=fresh)
                self.assertEqual(
                    exported["access_audiences"],
                    {
                        "links": "worker-audience",
                        "mail-hero": "mail-audience",
                        "codex-gateway": "gateway-audience",
                        "unexpected": "unexpected-audience",
                    },
                )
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
        with self.assertRaisesRegex(BootstrapError, "INFRA_PRIVATE_INPUT_INVALID"):
            adopt_metadata.prepare({"infra_values": "bad"}, {}, "example.invalid", "fresh")

        with self.assertRaisesRegex(BootstrapError, "GITHUB_OAUTH_INPUT_REQUIRED"):
            adopt_metadata.prepare({"infra_values": {}}, {}, "example.invalid", "fresh")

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

        with self.assertRaisesRegex(BootstrapError, "ADOPT_GITHUB_ID_REQUIRED"):
            adopt_metadata.prepare(
                {"cloudflare_api_token": "tok", "infra_values": {"account_id": ACCOUNT}},
                {},
                "example.invalid",
                "adopt",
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

        with self.assertRaisesRegex(BootstrapError, "ADOPT_GITHUB_IDENTITY_MISMATCH"):
            adopt_metadata.prepare(
                {
                    "cloudflare_api_token": "tok",
                    "infra_values": {"account_id": ACCOUNT, "access_github_idp_id": "gh-idp"},
                },
                {},
                "example.invalid",
                "adopt",
                fetch=lambda token, path: {"type": "other"},
            )

        with self.assertRaisesRegex(BootstrapError, "ADOPT_EMAIL_IDENTITY_AMBIGUOUS"):
            adopt_metadata.prepare(
                {
                    "cloudflare_api_token": "tok",
                    "infra_values": {
                        "account_id": ACCOUNT,
                        "access_github_idp_id": "gh-idp",
                        "access_allowed_idp_ids": [],
                    },
                },
                {},
                "example.invalid",
                "adopt",
                fetch=fake_fetch,
            )

        with self.assertRaisesRegex(BootstrapError, "ADOPT_MAIL_RULE_MISMATCH"):
            adopt_metadata.prepare(
                {
                    "cloudflare_api_token": "tok",
                    "infra_values": {
                        "account_id": ACCOUNT,
                        "access_github_idp_id": "gh-idp",
                        "access_allowed_idp_ids": ["otp-idp"],
                    },
                    "adopt_ids": {adopt_metadata.MAIL_RULE: "bad-rule"},
                },
                {"zone_id": ZONE},
                "example.invalid",
                "adopt",
                fetch=lambda token, path: (
                    fake_fetch(token, path)
                    if not path.endswith("/bad-rule")
                    else {"enabled": False, "actions": [], "matchers": []}
                ),
            )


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

    def test_github_client_and_namespaces_validate_live_observation(self):
        with mock.patch.object(
            finalize.subprocess,
            "run",
            return_value=SimpleNamespace(returncode=0, stdout=b'{"ok":true}'),
        ):
            self.assertEqual(finalize.Github().call("repos/x/y"), {"ok": True})
        with (
            mock.patch.object(
                finalize.subprocess,
                "run",
                return_value=SimpleNamespace(returncode=1, stdout=b""),
            ),
            self.assertRaisesRegex(BootstrapError, "GITHUB_DEPLOYMENT_METADATA_UNAVAILABLE"),
        ):
            finalize.Github().call("repos/x/y")
        with (
            mock.patch.object(
                finalize.subprocess,
                "run",
                return_value=SimpleNamespace(returncode=0, stdout=b"not-json"),
            ),
            self.assertRaisesRegex(BootstrapError, "GITHUB_DEPLOYMENT_METADATA_INVALID"),
        ):
            finalize.Github().call("repos/x/y")

        sha = "a" * 40
        expected_ns = {key: f"{idx + 1:032x}" for idx, key in enumerate(sorted(finalize.DO_KEYS.values()))}
        app_keys = list(finalize.DO_KEYS.values())
        fake_configs = [[{"name": "worker-a"}], [{"name": "worker-b"}]]

        with (
            mock.patch.object(
                finalize.subprocess,
                "run",
                return_value=SimpleNamespace(returncode=1, stdout=b"bad"),
            ),
            self.assertRaisesRegex(BootstrapError, "BOOTSTRAP_SOURCE_SHA_INVALID"),
        ):
            finalize.namespaces(
                {"cloudflare_api_token": "tok"},
                {"repository": "owner/repo"},
                {},
                github=SimpleNamespace(),
                cloud=SimpleNamespace(),
            )
        with (
            mock.patch.object(
                finalize.subprocess,
                "run",
                side_effect=[
                    SimpleNamespace(returncode=0, stdout=(sha + "\n").encode()),
                    SimpleNamespace(returncode=128, stdout=b""),
                ],
            ),
            self.assertRaisesRegex(BootstrapError, "BOOTSTRAP_SOURCE_TREE_INVALID"),
        ):
            finalize.namespaces(
                {"cloudflare_api_token": "tok"},
                {"repository": "owner/repo"},
                {},
                github=SimpleNamespace(),
                cloud=SimpleNamespace(),
            )

        checked_tree = "c" * 40
        sources = [(sha + "\n").encode(), (checked_tree + "\n").encode()]

        with (
            mock.patch.object(finalize, "APPS", ("app-a", "app-b")),
            mock.patch.object(
                finalize.subprocess,
                "run",
                side_effect=lambda arguments, **_: SimpleNamespace(
                    returncode=0, stdout=sources[arguments[-1] == "HEAD^{tree}"]
                ),
            ),
            mock.patch.object(
                finalize,
                "last_good",
                side_effect=lambda gh, repo, app: {
                    "sha": sha,
                    "payload": {"workers": [{"script": "worker-a"}, {"script": "worker-b"}]},
                },
            ),
            mock.patch.object(
                finalize,
                "release_inputs",
                side_effect=lambda src, app: (
                    None,
                    None,
                    fake_configs[0] if app == "app-a" else fake_configs[1],
                    {"worker-a": {}, "worker-b": {}},
                ),
            ),
            mock.patch.object(
                finalize,
                "observe",
                side_effect=lambda cloud, cfg, des, res, s, *, baseline, tree: {
                    "changes": [] if (s, tree) == (sha, checked_tree) else [{"field": "BUILD_TREE"}],
                    "namespaces": (
                        {k: expected_ns[k] for k in app_keys[:1]}
                        if cfg["name"] == "worker-a"
                        else {k: expected_ns[k] for k in app_keys[1:]}
                    ),
                },
            ),
        ):
            captured = finalize.namespaces(
                {"cloudflare_api_token": "tok"},
                {"repository": "owner/repo"},
                {},
                github=SimpleNamespace(),
                cloud=SimpleNamespace(),
            )
            self.assertEqual(captured, expected_ns)

            with self.assertRaisesRegex(BootstrapError, "EXISTING_NAMESPACE_BASELINE_CHANGED"):
                finalize.namespaces(
                    {"cloudflare_api_token": "tok"},
                    {"repository": "owner/repo"},
                    {"durable_objects": {app_keys[0]: "f" * 32}},
                    github=SimpleNamespace(),
                    cloud=SimpleNamespace(),
                )

        with (
            mock.patch.object(finalize, "APPS", ("app-a",)),
            mock.patch.object(
                finalize.subprocess,
                "run",
                return_value=SimpleNamespace(returncode=0, stdout=(sha + "\n").encode()),
            ),
            mock.patch.object(
                finalize,
                "last_good",
                side_effect=finalize.ReleaseError("API_ERROR"),
            ),
            self.assertRaisesRegex(BootstrapError, "FIRST_RELEASE_PROVIDER_METADATA_UNVERIFIED"),
        ):
            finalize.namespaces(
                {"cloudflare_api_token": "tok"},
                {"repository": "owner/repo"},
                {},
                github=SimpleNamespace(),
                cloud=SimpleNamespace(),
            )


class InventoryPullRequest(unittest.TestCase):
    def test_inventory_pr_enforces_allowed_file_scope_and_creates_pr(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary) / "repo"
            (repo / "config").mkdir(parents=True)
            (repo / "config/resources.toml").write_text("account_id = 'a'\n")

            with (
                mock.patch.object(
                    inventory_pr.subprocess,
                    "run",
                    side_effect=OSError("spawn failed"),
                ),
                self.assertRaisesRegex(BootstrapError, "INVENTORY_PR_COMMAND_FAILED"),
            ):
                inventory_pr._run(["git", "status"], repo)

            with (
                mock.patch.object(
                    inventory_pr.subprocess,
                    "run",
                    return_value=SimpleNamespace(returncode=1, stdout=b""),
                ),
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
