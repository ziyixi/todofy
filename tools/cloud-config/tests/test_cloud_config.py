"""Public profile schema and bounded deployment generation on synthetic files."""

import importlib.util
import json
import shutil
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

TOOL = Path(__file__).absolute().parents[1]
sys.path.insert(0, str(TOOL))
import cloud_profile  # noqa: E402

spec = importlib.util.spec_from_file_location("cloud_config_generate", TOOL / "generate.py")
if spec is None or spec.loader is None:
    raise ImportError("generate.py has no module loader")
generate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(generate)

CLOUD = """version = 1
zone = "example.test"
repository = "example/personal-cloud"
access_issuer = "https://synthetic.cloudflareaccess.com"
workers_dev_subdomain = "synthetic-workers"
platform_hostname = "fleet.example.test"
[vps]
platform_runtime_host = "platform-runtime.example.test"
k3s_api_host = "k3s-api.example.test"
namespace = "personal-cloud"
state_root = "/srv/personal-cloud"
observer_node_key = "vps"
expected_daemons = ["k3s", "ssh", "cloudflared_platform"]
"""
RESOURCE = """version = 1
account_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
zone_id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
[access_audiences]
demo = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
[d1_databases]
demo = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
[durable_objects]
demo-state = "cccccccccccccccccccccccccccccccc"
"""
MANIFEST = """version = 1
id = "demo"
target = "cloudflare"
[[workers]]
config = "demo/wrangler.toml"
hosts = ["demo"]
"""
CONFIG = """# Synthetic unrelated settings must stay byte-identical.
name = "demo"
account_id = "dddddddddddddddddddddddddddddddd" # retained comment
main = "src/index.ts"
compatibility_flags = ["nodejs_compat"]
workers_dev = false
routes = [{ pattern = "demo.example.test", custom_domain = true }]
[[d1_databases]]
binding = "DB"
database_name = "demo"
database_id = "dddddddd-dddd-dddd-dddd-dddddddddddd"
migrations_dir = "migrations"
[[r2_buckets]]
binding = "ARCHIVE"
bucket_name = "demo-archive"
[browser]
binding = "BROWSER"
[vars]
PUBLIC_HOST = "demo.example.test"
ACCESS_ISSUER = "https://old.cloudflareaccess.com"
ACCESS_AUDIENCE = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
ACCOUNT_ID = "dddddddddddddddddddddddddddddddd"
SAFETY_BUDGET = "10"
GEMINI_MODELS = "model-report,model-fallback"
GEMINI_EMAIL_MODELS = "model-email,model-report"
"""


def alternate_profile(text):
    """config/cloud.toml moved to another zone, repository, Access team and workers.dev subdomain: the current values
    are read from the file, so the test holds on any account the repository is regenerated for (docs/rebuild.md)."""
    current = tomllib.loads(text)
    for old, new in (
        (current["repository"], "new-owner/new-cloud"),
        (current["access_issuer"], "https://new-team.cloudflareaccess.com"),
        ('"' + current["workers_dev_subdomain"] + '"', '"new-workers"'),
        (current["zone"], "example.test"),
    ):
        text = text.replace(old, new)
    return current, text


class CloudConfigurationTests(unittest.TestCase):
    def fixture(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        for directory in ("config", "demo", "dashboard/worker/src", "infra"):
            (root / directory).mkdir(parents=True)
        (root / "config/cloud.toml").write_text(CLOUD)
        (root / "config/resources.toml").write_text(RESOURCE)
        (root / "config/account-resources.toml").write_text("version = 1\n")
        (root / "demo/app.toml").write_text(MANIFEST)
        (root / "demo/wrangler.toml").write_text(CONFIG)
        return root

    def test_k3s_api_hostname_is_generated_from_the_validated_profile(self):
        root = self.fixture()
        output = generate.generated_files(root)[generate.PLATFORM_IDENTITY]
        self.assertRegex(output, r'platform_k3s_api_hostname\s*= "k3s-api.example.test"')
        for hostname in (
            "192.0.2.1",
            "https://k3s-api.example.test",
            "k3s-api.outside.test",
            "fleet.example.test",
            "platform-runtime.example.test",
        ):
            with self.subTest(hostname=hostname):
                (root / "config/cloud.toml").write_text(CLOUD.replace("k3s-api.example.test", hostname))
                with self.assertRaises(cloud_profile.ProfileError) as error:
                    cloud_profile.load_profile(root)
                self.assertNotIn(hostname, str(error.exception))

    def test_generate_only_declared_identity_fields_and_preserve_comments(self):
        root = self.fixture()
        outputs = generate.generated_files(root)
        updated = outputs["demo/wrangler.toml"]
        expected = CONFIG.replace("d" * 64, "b" * 64).replace("d" * 32, "a" * 32)
        expected = expected.replace("dddddddd-dddd-dddd-dddd-dddddddddddd", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
        expected = expected.replace("https://old.cloudflareaccess.com", "https://synthetic.cloudflareaccess.com")
        self.assertEqual(updated, expected)
        module = outputs[generate.IDENTITY_MODULE]
        self.assertIn('"demo-db": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"', module)
        self.assertIn('"demo-state": "' + "c" * 32 + '"', module)
        self.assertNotIn("access_issuer", module)
        self.assertNotIn("a" * 32, module)
        infrastructure = outputs[generate.PLATFORM_IDENTITY]
        self.assertIn("e" * 32, infrastructure)
        self.assertIn("platform-runtime.example.test", infrastructure)
        self.assertNotIn("a" * 32, infrastructure)
        self.assertEqual(outputs, generate.generated_files(root))

    def test_tunnel_team_identity_follows_validated_issuer_on_a_fresh_account(self):
        root = self.fixture()
        (root / "config/cloud.toml").write_text(
            CLOUD.replace("synthetic.cloudflareaccess.com", "new-team.cloudflareaccess.com")
        )
        outputs = generate.generated_files(root)
        infrastructure = outputs[generate.PLATFORM_IDENTITY]
        self.assertIn("platform_access_team", infrastructure)
        self.assertIn('= "new-team"', infrastructure)
        self.assertNotIn("synthetic", infrastructure)
        self.assertIn('ACCESS_ISSUER = "https://new-team.cloudflareaccess.com"', outputs["demo/wrangler.toml"])

    def test_fleet_host_key_follows_node_alias_without_resetting_epoch(self):
        fleet = """name = "fleet"
account_id = "dddddddddddddddddddddddddddddddd"
[vars]
HOST_KEY = "vps" # public node alias
HOST_EPOCH = "7" # operator-managed recovery epoch
SAFETY_BUDGET = "10"
NEWSLETTER_URL = "https://news.old.test/"
"""
        for node_key in ("vps", "replacement-vps"):
            with self.subTest(node_key=node_key):
                root = self.fixture()
                (root / "config/cloud.toml").write_text(
                    CLOUD.replace('observer_node_key = "vps"', f'observer_node_key = "{node_key}"')
                )
                (root / "fleet").mkdir()
                (root / "fleet/app.toml").write_text(
                    MANIFEST.replace("demo", "fleet").replace('hosts = ["fleet"]', "hosts = []")
                )
                (root / "fleet/wrangler.toml").write_text(fleet)
                demo = CONFIG + 'HOST_KEY = "unrelated-host"\nNEWSLETTER_URL = "https://unrelated.example.test/"\n'
                (root / "demo/wrangler.toml").write_text(demo)
                outputs = generate.generated_files(root)
                expected = fleet.replace("d" * 32, "a" * 32).replace('HOST_KEY = "vps"', f'HOST_KEY = "{node_key}"')
                expected = expected.replace("https://news.old.test/", "https://news.example.test/")
                self.assertEqual(outputs["fleet/wrangler.toml"], expected)
                self.assertIn('HOST_KEY = "unrelated-host"', outputs["demo/wrangler.toml"])
                # Fleet's console link follows the zone; another Worker's var of the same name is its own.
                self.assertIn('NEWSLETTER_URL = "https://unrelated.example.test/"', outputs["demo/wrangler.toml"])
                self.assertEqual((root / "fleet/wrangler.toml").read_text(), fleet)

    def test_router_executor_origin_follows_the_existing_runtime_host_only(self):
        original = """name = "model-router"
account_id = "dddddddddddddddddddddddddddddddd"
routes = [{ pattern = "model-router.example.test", custom_domain = true }]
[vars]
CODEX_EXECUTOR_ORIGIN = "https://old.example.test" # public origin
SAFETY_BUDGET = "10"
"""
        for runtime_host in ("platform-runtime.example.test", "replacement-runtime.example.test"):
            with self.subTest(runtime_host=runtime_host):
                root = self.fixture()
                (root / "config/cloud.toml").write_text(CLOUD.replace("platform-runtime.example.test", runtime_host))
                (root / "model-router").mkdir()
                (root / "model-router/app.toml").write_text(MANIFEST.replace("demo", "model-router"))
                (root / "model-router/wrangler.toml").write_text(original)
                (root / "demo/wrangler.toml").write_text(
                    CONFIG + 'CODEX_EXECUTOR_ORIGIN = "https://unrelated.example.test/"\n'
                )
                outputs = generate.generated_files(root)
                expected = original.replace("d" * 32, "a" * 32).replace("old.example.test", runtime_host)
                self.assertEqual(outputs["model-router/wrangler.toml"], expected)
                self.assertIn(
                    'CODEX_EXECUTOR_ORIGIN = "https://unrelated.example.test/"', outputs["demo/wrangler.toml"]
                )
                self.assertEqual((root / "model-router/wrangler.toml").read_text(), original)

    def test_data_plane_origins_prefer_services_host_while_ops_stays_on_runtime_host(self):
        root = self.fixture()
        (root / "config/cloud.toml").write_text(
            CLOUD.replace(
                'platform_runtime_host = "platform-runtime.example.test"\n',
                'platform_runtime_host = "platform-runtime.example.test"\n'
                + 'platform_services_host = "platform-services.example.test"\n',
            )
        )
        for app, config in (
            (
                "model-router",
                'name = "model-router"\n'
                + 'account_id = "dddddddddddddddddddddddddddddddd"\n'
                + 'routes = [{ pattern = "model-router.example.test", custom_domain = true }]\n'
                + '[vars]\nCODEX_EXECUTOR_ORIGIN = "https://old.example.test"\n',
            ),
            (
                "newsletter-console",
                'name = "newsletter-console"\n'
                + 'account_id = "dddddddddddddddddddddddddddddddd"\n'
                + 'routes = [{ pattern = "newsletter-console.example.test", custom_domain = true }]\n'
                + '[vars]\nNEWSLETTER_ORIGIN = "https://old.example.test"\n',
            ),
            (
                "dashboard",
                'name = "home"\n'
                + 'account_id = "dddddddddddddddddddddddddddddddd"\n'
                + 'routes = [{ pattern = "dashboard.example.test", custom_domain = true }]\n'
                + '[vars]\nPLATFORM_OPS_ORIGIN = "https://old.example.test"\n',
            ),
        ):
            (root / app).mkdir(exist_ok=True)
            (root / app / "app.toml").write_text(MANIFEST.replace("demo", app))
            (root / app / "wrangler.toml").write_text(config)
        outputs = generate.generated_files(root)
        self.assertIn(
            'CODEX_EXECUTOR_ORIGIN = "https://platform-services.example.test"', outputs["model-router/wrangler.toml"]
        )
        self.assertIn(
            'NEWSLETTER_ORIGIN = "https://platform-services.example.test"', outputs["newsletter-console/wrangler.toml"]
        )
        self.assertIn(
            'PLATFORM_OPS_ORIGIN = "https://platform-runtime.example.test"', outputs["dashboard/wrangler.toml"]
        )

    def test_check_does_not_mutate_and_write_is_idempotent(self):
        root = self.fixture()
        outputs = generate.generated_files(root)
        self.assertEqual(
            set(generate.check(root, outputs)),
            {"demo/wrangler.toml", generate.IDENTITY_MODULE, generate.PLATFORM_IDENTITY},
        )
        self.assertEqual((root / "demo/wrangler.toml").read_text(), CONFIG)
        self.assertEqual(len(generate.write(root, outputs)), 3)
        self.assertEqual(generate.check(root, generate.generated_files(root)), [])
        self.assertEqual(generate.write(root, generate.generated_files(root)), [])

    def test_schema_rejects_unknown_secret_and_untrusted_public_values_without_echo(self):
        mutations = [
            ("version = 1", "version = true"),
            ('zone = "example.test"', 'zone = "192.168.1.20"'),
            ('platform_hostname = "fleet.example.test"', 'platform_hostname = "fleet.outside.test"'),
            ('repository = "example/personal-cloud"', 'repository = "owner@example.test/private"'),
            ("https://synthetic.cloudflareaccess.com", "https://synthetic.cloudflareaccess.com/path"),
            ('namespace = "personal-cloud"', 'namespace = "../private"'),
            ('state_root = "/srv/personal-cloud"', 'state_root = "/etc"'),
        ]
        for old, new in mutations:
            root = self.fixture()
            (root / "config/cloud.toml").write_text(CLOUD.replace(old, new))
            with self.subTest(field=old), self.assertRaises(cloud_profile.ProfileError) as caught:
                generate.generated_files(root)
            self.assertNotIn(new, str(caught.exception))
        root = self.fixture()
        (root / "config/cloud.toml").write_text(
            CLOUD.replace("version = 1", 'version = 1\ntoken = "synthetic-private"')
        )
        with self.assertRaises(cloud_profile.ProfileError) as caught:
            generate.generated_files(root)
        self.assertNotIn("synthetic-private", str(caught.exception))

    def test_resource_shape_and_coverage_refuse_missing_extra_zero_and_duplicate_ids(self):
        mutations = [
            ("version = 1", "version = true"),
            ("a" * 32, "0" * 32),
            ('demo = "' + "b" * 64 + '"', 'other = "' + "b" * 64 + '"'),
            ('demo = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"', 'other = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"'),
            ("[durable_objects]", '[durable_objects]\nother-state = "' + "c" * 32 + '"'),
            ("version = 1", 'version = 1\nsecret = "synthetic-private"'),
        ]
        for old, new in mutations:
            root = self.fixture()
            (root / "config/resources.toml").write_text(RESOURCE.replace(old, new))
            with self.subTest(field=old), self.assertRaises(cloud_profile.ProfileError):
                generate.generated_files(root)

    def test_only_a_database_named_as_awaiting_its_binding_may_be_recorded_unbound(self):
        root = self.fixture()
        (root / "config/resources.toml").write_text(
            RESOURCE.replace("[d1_databases]", '[d1_databases]\nnext = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"')
        )
        with self.assertRaises(cloud_profile.ProfileError):
            generate.generated_files(root)
        (root / "config/account-resources.toml").write_text('version = 1\n[[d1]]\nname = "next"\n')
        self.assertIn("demo/wrangler.toml", generate.generated_files(root))

    def test_a_new_apps_worker_takes_its_audience_once_recorded(self):
        """A new app's Worker has no ACCESS_AUDIENCE until the Infra apply that creates its Access application; the
        exporter's record of that application's AUD adds it after the last field of [vars], and every other byte stays.
        """
        audience = 'ACCESS_AUDIENCE = "' + "d" * 64 + '"\n'
        root = self.fixture()
        (root / "demo/wrangler.toml").write_text(CONFIG.replace(audience, ""))
        (root / "config/resources.toml").write_text(RESOURCE.replace('demo = "' + "b" * 64 + '"\n', ""))
        self.assertNotIn("ACCESS_AUDIENCE", generate.generated_files(root)["demo/wrangler.toml"])
        (root / "config/resources.toml").write_text(RESOURCE)
        updated = generate.generated_files(root)["demo/wrangler.toml"]
        recorded = audience.replace("d", "b")
        expected = generate.generated_files(self.fixture())["demo/wrangler.toml"].replace(recorded, "")
        self.assertEqual(updated, expected + recorded)

    def test_only_the_images_baked_audiences_need_no_worker(self):
        # The inference gateway's, KV store's and the console's: Newsletter's image bakes it before its Worker takes it.
        for name in ("codex-gateway", "kv-store", "newsletter-console", "unregistered-vps"):
            root = self.fixture()
            baseline = generate.generated_files(root)["demo/wrangler.toml"]
            (root / "config/resources.toml").write_text(
                RESOURCE.replace("[d1_databases]", f'"{name}" = "' + "f" * 64 + '"\n[d1_databases]')
            )
            if name != "unregistered-vps":
                self.assertEqual(generate.generated_files(root)["demo/wrangler.toml"], baseline)
            else:
                with self.assertRaises(cloud_profile.ProfileError):
                    generate.generated_files(root)

    # A Worker with a further Access connection (an [[access]] rule of kind "connection"): its second host and the
    # connection's own audience var, empty until the exporter records the audience.
    CONNECTION = (
        '[[access]]\nkey = "demo-ops"\nkind = "connection"\nworker = "demo"\nname = "Demo operations"\n'
        'host = "demo-ops"\nsession = "24h"\n'
    )

    def connection_fixture(self, recorded: bool):
        root = self.fixture()
        (root / "demo/app.toml").write_text(
            MANIFEST.replace('hosts = ["demo"]', 'hosts = ["demo", "demo-ops"]') + self.CONNECTION
        )
        config = CONFIG.replace(
            'routes = [{ pattern = "demo.example.test", custom_domain = true }]',
            'routes = [{ pattern = "demo.old.test", custom_domain = true }, '
            '{ pattern = "demo-ops.old.test", custom_domain = true }]',
        )
        (root / "demo/wrangler.toml").write_text(config + 'OPS_HOST = "demo-ops.old.test"\nOPS_ACCESS_AUDIENCE = ""\n')
        if recorded:
            (root / "config/resources.toml").write_text(
                RESOURCE.replace("[d1_databases]", '"demo-ops" = "' + "e" * 64 + '"\n[d1_databases]')
            )
        return root

    def test_a_connection_takes_its_host_and_its_own_audience_once_recorded(self):
        for recorded in (False, True):
            with self.subTest(recorded=recorded):
                output = generate.generated_files(self.connection_fixture(recorded))["demo/wrangler.toml"]
                variables = tomllib.loads(output)["vars"]
                self.assertEqual(
                    tomllib.loads(output)["routes"],
                    [
                        {"pattern": "demo.example.test", "custom_domain": True},
                        {"pattern": "demo-ops.example.test", "custom_domain": True},
                    ],
                )
                self.assertEqual(variables["OPS_HOST"], "demo-ops.example.test")
                # Its own audience, never the Worker's; empty (no application named) until the exporter records it.
                self.assertEqual(variables["OPS_ACCESS_AUDIENCE"], "e" * 64 if recorded else "")
                self.assertEqual(variables["ACCESS_AUDIENCE"], "b" * 64)

    def test_an_audience_without_its_connection_or_a_connection_without_its_vars_is_refused(self):
        # The temporary allowance for Personal MCP's two audiences is gone: a recorded audience no Worker takes fails.
        for name in ("personal-mcp-ops", "personal-mcp-ops-owner", "demo-ops"):
            with self.subTest(audience=name):
                root = self.fixture()
                (root / "config/resources.toml").write_text(
                    RESOURCE.replace("[d1_databases]", f'"{name}" = "' + "e" * 64 + '"\n[d1_databases]')
                )
                with self.assertRaises(cloud_profile.ProfileError):
                    generate.generated_files(root)
        mutations = {
            "no audience var": ('OPS_ACCESS_AUDIENCE = ""\n', ""),
            "no host var": ('OPS_HOST = "demo-ops.old.test"\n', ""),
            "the primary host": ('host = "demo-ops"', 'host = "demo"'),
            "a host the Worker lacks": ('host = "demo-ops"', 'host = "other"'),
            "another Worker's key": ('key = "demo-ops"', 'key = "other-ops"'),
            "a key without a name": ('key = "demo-ops"', 'key = "demo-"'),
            "an unknown Worker": ('worker = "demo"\nname', 'worker = "other"\nname'),
        }
        for label, (old, new) in mutations.items():
            with self.subTest(mutation=label):
                root = self.connection_fixture(False)
                for path in (root / "demo/app.toml", root / "demo/wrangler.toml"):
                    path.write_text(path.read_text().replace(old, new))
                with self.assertRaises(cloud_profile.ProfileError):
                    generate.generated_files(root)

    def test_connection_vars_name_the_access_aud_key_both_ways(self):
        self.assertEqual(
            cloud_profile.connection_vars("personal-mcp", "personal-mcp-ops-owner"),
            ("OPS_OWNER_HOST", "OPS_OWNER_ACCESS_AUDIENCE"),
        )
        self.assertEqual(
            cloud_profile.connection_key("personal-mcp", "OPS_OWNER_ACCESS_AUDIENCE"), "personal-mcp-ops-owner"
        )
        self.assertEqual(cloud_profile.connection_key("personal-mcp", "OPS_ACCESS_AUDIENCE"), "personal-mcp-ops")
        for variable in (
            "ACCESS_AUDIENCE",
            "OPS_HOST",
            "ops_ACCESS_AUDIENCE",
            "_ACCESS_AUDIENCE",
            "OPS__ACCESS_AUDIENCE",
        ):
            with self.subTest(variable=variable):
                self.assertIsNone(cloud_profile.connection_key("personal-mcp", variable))
        for key in (
            "personal-mcp",
            "personal-mcp-",
            "personal-mcp-Ops",
            "personal-mcp-ops_owner",
            "home-ops",
            "personal-mcp--ops",
        ):
            with self.subTest(key=key), self.assertRaises(cloud_profile.ProfileError):
                cloud_profile.connection_vars("personal-mcp", key)

    def test_path_escape_and_symlinks_fail_before_any_write(self):
        for relative in (
            "../demo/wrangler.toml",
            "/demo/wrangler.toml",
            "demo/../demo/wrangler.toml",
            "other/wrangler.toml",
            "demo/.private/wrangler.toml",
            "demo//wrangler.toml",
            "demo\\wrangler.toml",
        ):
            root = self.fixture()
            (root / "demo/app.toml").write_text(MANIFEST.replace("demo/wrangler.toml", relative))
            with self.assertRaises(cloud_profile.ProfileError):
                generate.generated_files(root)
            self.assertEqual((root / "demo/wrangler.toml").read_text(), CONFIG)
        root = self.fixture()
        path = root / "config/cloud.toml"
        path.rename(root / "outside.toml")
        path.symlink_to(root / "outside.toml")
        with self.assertRaises(cloud_profile.ProfileError):
            generate.generated_files(root)

    def test_env_keep_vars_and_ambiguous_fields_are_refused(self):
        for config in (
            CONFIG + '\n[env.preview]\nname="preview"\n',
            CONFIG.replace("main =", "keep_vars = true\nmain ="),
            CONFIG.replace("account_id =", 'account_id = "' + "c" * 32 + '"\naccount_id ='),
        ):
            root = self.fixture()
            (root / "demo/wrangler.toml").write_text(config)
            with self.assertRaises(cloud_profile.ProfileError):
                generate.generated_files(root)

    def test_no_env_or_credentials_are_read(self):
        root = self.fixture()
        (root / ".env").write_text("TOKEN=synthetic-private")
        (root / "demo/.dev.vars").write_text("KEY=synthetic-private")
        outputs = generate.generated_files(root)
        self.assertTrue(all("synthetic-private" not in value for value in outputs.values()))

    def test_expected_daemons_are_exact_and_fresh_hosts_need_no_legacy_connector(self):
        root = self.fixture()
        self.assertEqual(
            cloud_profile.load_profile(root)["vps"]["expected_daemons"], ["k3s", "ssh", "cloudflared_platform"]
        )
        for daemons in (
            '["k3s", "ssh"]',
            '["k3s", "ssh", "unknown"]',
            '["k3s", "ssh", "cloudflared_platform", "ssh"]',
            '["k3s", "ssh", "cloudflared_platform", "secret-unit"]',
        ):
            (root / "config/cloud.toml").write_text(CLOUD.replace('["k3s", "ssh", "cloudflared_platform"]', daemons))
            with self.subTest(daemons=daemons), self.assertRaises(cloud_profile.ProfileError):
                cloud_profile.load_profile(root)

    def test_managed_ids_allow_only_known_addresses_and_public_nonzero_provider_ids(self):
        root = self.fixture()
        tunnel = "cloudflare_zero_trust_tunnel_cloudflared.platform"
        config = "cloudflare_zero_trust_tunnel_cloudflared_config.platform"
        shared_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        inventory = (
            RESOURCE + '[managed_ids]\n"' + tunnel + '" = "' + shared_id + '"\n"' + config + '" = "' + shared_id + '"\n'
        )
        (root / "config/resources.toml").write_text(inventory)
        self.assertEqual(cloud_profile.load_resources(root)["managed_ids"][tunnel], shared_id)
        for old, new in (
            (tunnel, "unknown-resource-secret"),
            (shared_id, "private-value"),
            (shared_id, "0" * 32),
            (shared_id, "00000000-0000-0000-0000-000000000000"),
        ):
            (root / "config/resources.toml").write_text(inventory.replace(old, new))
            with self.subTest(field=old), self.assertRaises(cloud_profile.ProfileError) as caught:
                cloud_profile.load_resources(root)
            self.assertNotIn("private-value", str(caught.exception))
            self.assertNotIn("unknown-resource-secret", str(caught.exception))

    def test_client_digests_are_hex_sha256_of_an_application_with_an_audience(self):
        root = self.fixture()
        digest = "d" * 64
        (root / "config/resources.toml").write_text(RESOURCE + f'[access_client_digests]\ndemo = "{digest}"\n')
        self.assertEqual(cloud_profile.load_resources(root)["access_client_digests"], {"demo": digest})
        for line in (f'demo = "{digest.upper()}"', f'demo = "{digest[:63]}"', f'other = "{digest}"'):
            (root / "config/resources.toml").write_text(RESOURCE + f"[access_client_digests]\n{line}\n")
            with self.subTest(line=line), self.assertRaises(cloud_profile.ProfileError):
                cloud_profile.load_resources(root)

    def test_worker_secret_declarations_are_public_bounded_and_do_not_read_values(self):
        root = self.fixture()
        manifest = (
            MANIFEST
            + 'personal_secrets = ["ACCESS_OWNER"]\nmanual_secrets = ["API_TOKEN"]\noptional_secrets = ["API_TOKEN"]\n'
        )
        (root / "demo/app.toml").write_text(manifest)
        self.assertEqual(
            cloud_profile.worker_secret_specs(root),
            {
                "demo": {
                    "github_secret": "DEMO_WORKER_SECRETS",
                    "required": ["ACCESS_OWNER"],
                    "optional": ["API_TOKEN"],
                },
            },
        )
        for old, new in (
            ('["API_TOKEN"]', '["private-value"]'),
            ('manual_secrets = ["API_TOKEN"]', 'manual_secrets = ["ACCESS_OWNER"]'),
            ('optional_secrets = ["API_TOKEN"]', 'optional_secrets = ["UNKNOWN"]'),
            ('personal_secrets = ["ACCESS_OWNER"]', 'personal_secrets = ["ACCESS_OWNER", "ACCESS_OWNER"]'),
        ):
            (root / "demo/app.toml").write_text(manifest.replace(old, new))
            with self.subTest(field=old), self.assertRaises(cloud_profile.ProfileError) as caught:
                cloud_profile.worker_secret_specs(root)
            self.assertNotIn("private-value", str(caught.exception))

    def test_a_borrowed_owner_identity_names_its_source_map_and_nothing_else(self):
        """identity_from: a Worker whose owner is another Worker's has no map of its own; its spec names the source's
        GitHub map, and it may declare only the owner identity, which the source must hold."""
        root = self.fixture()
        (root / "demo/app.toml").write_text(
            MANIFEST + 'personal_secrets = ["ACCESS_OWNER", "ACCESS_OWNER_ALIASES", "API_TOKEN"]\n'
            'manual_secrets = []\noptional_secrets = ["ACCESS_OWNER_ALIASES"]\n'
        )
        (root / "reader").mkdir()
        reader = (
            'version = 1\nid = "reader"\ntarget = "cloudflare"\n[[workers]]\nconfig = "reader/wrangler.toml"\n'
            'hosts = ["reader"]\nidentity_from = "demo"\npersonal_secrets = ["ACCESS_OWNER", "ACCESS_OWNER_ALIASES"]\n'
            'manual_secrets = []\noptional_secrets = ["ACCESS_OWNER_ALIASES"]\n'
        )
        (root / "reader/app.toml").write_text(reader)
        (root / "reader/wrangler.toml").write_text('name = "reader"\n')
        specs = cloud_profile.worker_secret_specs(root)
        self.assertEqual(
            specs["reader"],
            {
                "github_secret": "DEMO_WORKER_SECRETS",
                "identity_from": "demo",
                "required": ["ACCESS_OWNER"],
                "optional": ["ACCESS_OWNER_ALIASES"],
            },
        )
        self.assertEqual(specs["demo"]["github_secret"], "DEMO_WORKER_SECRETS")
        self.assertNotIn("identity_from", specs["demo"])
        for old, new in (
            ('identity_from = "demo"', 'identity_from = "missing"'),
            ('identity_from = "demo"', 'identity_from = "reader"'),
            ('identity_from = "demo"', "identity_from = 7"),
            ('"ACCESS_OWNER_ALIASES"]\nmanual', '"ACCESS_OWNER_ALIASES", "API_TOKEN"]\nmanual'),
            (
                'personal_secrets = ["ACCESS_OWNER", "ACCESS_OWNER_ALIASES"]',
                'personal_secrets = ["ACCESS_OWNER_ALIASES"]',
            ),
            ("manual_secrets = []", 'manual_secrets = ["API_TOKEN"]'),
            (
                'optional_secrets = ["ACCESS_OWNER_ALIASES"]\n',
                'optional_secrets = ["ACCESS_OWNER_ALIASES"]\nowner_machine_secrets = ["GRANT_TOKEN"]\n',
            ),
        ):
            (root / "reader/app.toml").write_text(reader.replace(old, new))
            with self.subTest(field=new), self.assertRaises(cloud_profile.ProfileError):
                cloud_profile.worker_secret_specs(root)
        # The source must hold the identity it lends.
        (root / "reader/app.toml").write_text(reader)
        (root / "demo/app.toml").write_text(
            MANIFEST + 'personal_secrets = ["API_TOKEN"]\nmanual_secrets = []\noptional_secrets = []\n'
        )
        with self.assertRaises(cloud_profile.ProfileError):
            cloud_profile.worker_secret_specs(root)

    def test_the_newsletter_console_borrows_only_homes_owner_identity(self):
        spec = cloud_profile.worker_secret_specs(TOOL.parents[1])["newsletter-console"]
        self.assertEqual(
            spec,
            {
                "github_secret": "DASHBOARD_WORKER_SECRETS",
                "identity_from": "home",
                "required": ["ACCESS_OWNER"],
                "optional": ["ACCESS_OWNER_ALIASES"],
            },
        )

    def test_owner_machine_secrets_stay_out_of_the_github_spec(self):
        root = self.fixture()
        manifest = MANIFEST + (
            'personal_secrets = ["ACCESS_OWNER"]\nmanual_secrets = []\noptional_secrets = []\n'
            'owner_machine_secrets = ["GRANT_TOKEN"]\n'
        )
        (root / "demo/app.toml").write_text(manifest)
        self.assertEqual(
            cloud_profile.worker_secret_specs(root),
            {
                "demo": {"github_secret": "DEMO_WORKER_SECRETS", "required": ["ACCESS_OWNER"], "optional": []},
            },
        )
        self.assertEqual(cloud_profile.owner_machine_secrets(root), {"demo": ["GRANT_TOKEN"]})
        # The same name may not also be a GitHub-delivered one.
        for old, new in (
            ("manual_secrets = []", 'manual_secrets = ["GRANT_TOKEN"]'),
            ('owner_machine_secrets = ["GRANT_TOKEN"]', 'owner_machine_secrets = ["ACCESS_OWNER"]'),
            ('owner_machine_secrets = ["GRANT_TOKEN"]', 'owner_machine_secrets = ["grant"]'),
        ):
            (root / "demo/app.toml").write_text(manifest.replace(old, new))
            with self.subTest(field=new), self.assertRaises(cloud_profile.ProfileError):
                cloud_profile.worker_secret_specs(root)

    def test_owner_machine_secrets_never_reach_the_github_maps_in_the_repository(self):
        """Provider credentials, Gmail grants, machine-token digests and Home's copy of the vault's fingerprints stay
        owner-machine only."""
        source = TOOL.parents[1]
        # Migrated callers retain only their external credentials; model connections belong to Router.
        grant = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"]
        digests = [
            "EXPORT_TOKEN_SHA256",
            "EXPORT_TOKEN_SHA256_PREVIOUS",
            "INGEST_TOKEN_SHA256",
            "INGEST_TOKEN_SHA256_PREVIOUS",
        ]
        router = sorted(
            [
                "ANTHROPIC_API_KEY",
                "GEMINI_API_KEY",
                "OPENAI_API_KEY",
                "CODEX_ACCESS_CLIENT_ID",
                "CODEX_ACCESS_CLIENT_SECRET",
                "MODEL_ROUTER_NEWSLETTER_TOKEN",
                "MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS",
            ]
        )
        expected = {"home": ["VAULT_FINGERPRINTS"], "mailsort": grant, "recall": digests, "model-router": router}
        self.assertEqual(cloud_profile.owner_machine_secrets(source), expected)
        for worker in ("todofy-core", "mailsort"):
            spec = cloud_profile.worker_secret_specs(source)[worker]
            self.assertFalse(
                {"ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"} & set(spec["required"] + spec["optional"]),
                worker,
            )
        for worker, names in expected.items():
            spec = cloud_profile.worker_secret_specs(source)[worker]
            self.assertFalse(set(names) & set(spec["required"] + spec["optional"]), worker)

    def manifest_fixture(self):
        """The demo fixture with the secret manifests' directory, a Worker borrowing demo's owner identity and an
        assets-only Worker (no `main`)."""
        root = self.fixture()
        (root / "tools/cloud-config/secrets").mkdir(parents=True)
        (root / "demo/app.toml").write_text(
            MANIFEST + 'personal_secrets = ["ACCESS_OWNER", "ACCESS_OWNER_ALIASES"]\n'
            'manual_secrets = ["API_TOKEN"]\noptional_secrets = ["ACCESS_OWNER_ALIASES"]\n'
            'owner_machine_secrets = ["GRANT_TOKEN"]\n'
        )
        for name, extra, config in (
            (
                "reader",
                (
                    'identity_from = "demo"\npersonal_secrets = ["ACCESS_OWNER"]\nmanual_secrets = []\n'
                    "optional_secrets = []\n"
                ),
                'main = "src/index.ts"\n',
            ),
            (
                "site",
                "personal_secrets = []\nmanual_secrets = []\noptional_secrets = []\n",
                '[assets]\ndirectory = "./out"\n',
            ),
        ):
            (root / name).mkdir()
            (root / name / "app.toml").write_text(
                f'version = 1\nid = "{name}"\ntarget = "cloudflare"\n[[workers]]\n'
                f'config = "{name}/wrangler.toml"\nhosts = []\n' + extra
            )
            (root / name / "wrangler.toml").write_text(f'name = "{name}"\naccount_id = "{"d" * 32}"\n' + config)
        return root

    def test_each_worker_that_runs_a_script_has_its_own_secret_manifest(self):
        root = self.manifest_fixture()
        specs = cloud_profile.worker_secret_specs(root)
        manifests = generate.worker_secret_manifests(root)
        # The assets-only Worker runs no code: no manifest. Owner-machine secrets stay out, as in the spec.
        self.assertEqual(set(manifests), {"demo", "reader"})
        self.assertEqual(manifests["demo"], specs["demo"])
        self.assertEqual(
            manifests["demo"],
            {
                "github_secret": "DEMO_WORKER_SECRETS",
                "required": ["ACCESS_OWNER", "API_TOKEN"],
                "optional": ["ACCESS_OWNER_ALIASES"],
            },
        )
        # A borrowed identity carries the source's declared names, so its deploy needs no other manifest.
        self.assertEqual(
            manifests["reader"],
            {
                **specs["reader"],
                "source": {"required": ["ACCESS_OWNER", "API_TOKEN"], "optional": ["ACCESS_OWNER_ALIASES"]},
            },
        )
        self.assertEqual(manifests["reader"]["github_secret"], "DEMO_WORKER_SECRETS")
        # An assets-only Worker that declares a secret would lose it: refused.
        for field in ('manual_secrets = ["API_TOKEN"]', 'owner_machine_secrets = ["GRANT_TOKEN"]'):
            text = (root / "site/app.toml").read_text().replace("manual_secrets = []\n", "")
            (root / "site/app.toml").write_text(text + field + "\n")
            with self.subTest(field=field), self.assertRaises(cloud_profile.ProfileError):
                generate.worker_secret_manifests(root)
            (root / "site/app.toml").write_text(text + "manual_secrets = []\n")

    def test_generation_writes_one_manifest_per_worker_and_check_catches_stale_or_extra_ones(self):
        root = self.manifest_fixture()
        outputs = generate.generated_files(root)
        manifests = {
            relative: text for relative, text in outputs.items() if relative.startswith(generate.SECRET_MANIFESTS + "/")
        }
        self.assertEqual(
            set(manifests), {"tools/cloud-config/secrets/demo.json", "tools/cloud-config/secrets/reader.json"}
        )
        for relative, text in manifests.items():
            self.assertEqual(json.loads(text), generate.worker_secret_manifests(root)[Path(relative).stem])
            self.assertTrue(text.endswith("}\n"))
        generate.write(root, outputs)
        self.assertEqual(generate.check(root, generate.generated_files(root)), [])
        # A hand-edited manifest is stale; a manifest of a Worker that is gone (or never ran a script) is extra. Both
        # fail the check, and generation rewrites the one and removes the other, leaving unrelated files alone.
        stale, gone = root / "tools/cloud-config/secrets/demo.json", root / "tools/cloud-config/secrets/retired.json"
        stale.write_text(stale.read_text().replace("API_TOKEN", "OTHER_TOKEN"))
        gone.write_text("{}\n")
        (root / "tools/cloud-config/secrets/BUILD.bazel").write_text("# synthetic\n")
        self.assertEqual(
            generate.check(root, generate.generated_files(root)),
            ["tools/cloud-config/secrets/demo.json", "tools/cloud-config/secrets/retired.json"],
        )
        self.assertEqual(
            sorted(generate.write(root, generate.generated_files(root))),
            ["tools/cloud-config/secrets/demo.json", "tools/cloud-config/secrets/retired.json"],
        )
        self.assertFalse(gone.exists())
        self.assertTrue((root / "tools/cloud-config/secrets/BUILD.bazel").is_file())
        self.assertEqual(generate.check(root, generate.generated_files(root)), [])
        # A missing manifest directory is stale too, never silently skipped.
        for path in (root / "tools/cloud-config/secrets").iterdir():
            path.unlink()
        (root / "tools/cloud-config/secrets").rmdir()
        self.assertIn("tools/cloud-config/secrets/demo.json", generate.check(root, generate.generated_files(root)))
        with self.assertRaises(cloud_profile.ProfileError):
            generate.write(root, generate.generated_files(root))

    def test_the_repository_has_one_manifest_per_deploy_wrapper_with_the_specs_names(self):
        source = TOOL.parents[1]
        specs = cloud_profile.worker_secret_specs(source)
        manifests = generate.worker_secret_manifests(source)
        # Every Worker with a deploy-vars wrapper (.github/scripts/drift_desired.py WRAPPERS), a new app's too; the
        # assets-only website has none.
        self.assertLessEqual(
            {
                "fleet",
                "home",
                "links",
                "mail-hero",
                "mailsort",
                "model-router",
                "newsletter-console",
                "personal-mcp",
                "recall",
                "storage",
                "tasks",
                "todofy",
                "todofy-core",
                "watch",
                "ziyixi-notion-publish",
            },
            set(manifests),
        )
        self.assertEqual(set(specs) - set(manifests), {"ziyixi-website"})
        owner_machine = cloud_profile.owner_machine_secrets(source)
        for worker, manifest in manifests.items():
            with self.subTest(worker=worker):
                self.assertEqual({key: value for key, value in manifest.items() if key != "source"}, specs[worker])
                self.assertFalse(set(owner_machine.get(worker, [])) & set(manifest["required"] + manifest["optional"]))
                committed = source / generate.SECRET_MANIFESTS / (worker + ".json")
                self.assertEqual(json.loads(committed.read_text()), manifest)
        for worker in ("storage", "newsletter-console"):
            with self.subTest(worker=worker):
                self.assertEqual(manifests[worker]["identity_from"], "home")
                self.assertEqual(
                    manifests[worker]["source"],
                    {"required": specs["home"]["required"], "optional": specs["home"]["optional"]},
                )
        self.assertEqual({path.stem for path in (source / generate.SECRET_MANIFESTS).glob("*.json")}, set(manifests))

    def test_infrastructure_inventory_updates_ids_preserving_current_bytes_and_optional_frozen_reference(self):
        source = TOOL.parents[1]
        resources = cloud_profile.load_resources(source)
        original = (source / "infra/ids.tf").read_text()
        self.assertEqual(generate.infrastructure_ids(original, resources), original)
        changed = resources | {
            "d1_databases": resources["d1_databases"] | {"links": "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"},
            "standalone_access_app_ids": {
                key: value for key, value in resources["standalone_access_app_ids"].items() if key != "mail-hero-backup"
            },
        }
        updated = generate.infrastructure_ids(original, changed)
        self.assertIn("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", updated)
        self.assertNotIn(resources["d1_databases"]["links"], updated)
        self.assertIn("mail_hero_backup_app_id = null", updated)
        self.assertIn('# Created by "Infra apply"', updated)
        self.assertEqual((source / "infra/ids.tf").read_text(), original)
        with self.assertRaises(cloud_profile.ProfileError):
            generate.infrastructure_ids(
                original, {key: value for key, value in resources.items() if key != "access_app_ids"}
            )

    def repository_fixture(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        source = TOOL.parents[1]
        for relative in (
            "config/account-resources.toml",
            "config/cloud.toml",
            "config/resources.toml",
            "dashboard/worker/src/registry.ts",
            "infra/access.tf",
            "infra/ids.tf",
            "website/content/site.config.ts",
        ):
            destination = root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / relative, destination)
        for path in source.glob("*/app.toml"):
            destination = root / path.relative_to(source)
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, destination)
            for worker in tomllib.loads(path.read_text()).get("workers", []):
                destination = root / worker["config"]
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / worker["config"], destination)
        (root / "watch/worker/src").mkdir(parents=True)
        (root / "todofy/worker/todofy").mkdir(parents=True)
        (root / "fleet/web/src").mkdir(parents=True)
        return root

    def test_bootstrap_hcl_uses_fresh_profile_without_resource_ids_or_public_worker_writes(self):
        root = self.repository_fixture()
        _, cloud = alternate_profile((root / "config/cloud.toml").read_text())
        (root / "config/cloud.toml").write_text(cloud)
        (root / "config/resources.toml").write_text("""version = 1
account_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
zone_id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
[access_audiences]
[d1_databases]
[durable_objects]
""")
        before = {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}
        with self.assertRaises(cloud_profile.ProfileError):
            generate.generated_files(root)
        outputs = generate.bootstrap_infra_files(root)
        self.assertEqual(set(outputs), {"infra/platform-identity.tf", "infra/ids.tf", "infra/access.tf"})
        self.assertIn("platform-runtime.example.test", outputs["infra/platform-identity.tf"])
        self.assertIn('= "new-team"', outputs["infra/platform-identity.tf"])
        self.assertIn("mail-hero.example.test", outputs["infra/access.tf"])
        self.assertIn("s.example.test/_/*", outputs["infra/access.tf"])
        self.assertIn("mail_hero_backup_app_id = null", outputs["infra/ids.tf"])
        self.assertNotRegex(outputs["infra/ids.tf"], r'"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"')
        self.assertEqual(
            before, {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}
        )
        import catalog

        with self.assertRaises(catalog.CatalogError):
            catalog.load_catalog(root)
        loaded = catalog.load_catalog(root, bootstrap=True)
        for config in loaded.configs.values():
            self.assertEqual(config["account_id"], "0" * 32)
            if "ACCESS_AUDIENCE" in config.get("vars", {}):
                self.assertEqual(config["vars"]["ACCESS_AUDIENCE"], "0" * 64)
            for database in config.get("d1_databases", []):
                self.assertEqual(database["database_id"], "00000000-0000-0000-0000-000000000000")
        self.assertEqual(loaded.apps["newsletter"]["image"], "ghcr.io/new-owner/new-cloud-newsletter")

    def test_alternate_profile_changes_routes_policies_images_and_site_without_old_account_probes(self):
        root = self.repository_fixture()
        source = TOOL.parents[1]
        current, cloud = alternate_profile((root / "config/cloud.toml").read_text())
        (root / "config/cloud.toml").write_text(cloud)
        resources = (root / "config/resources.toml").read_text()
        account = tomllib.loads(resources)["account_id"]
        resources = resources.replace(account, "a" * 32)
        (root / "config/resources.toml").write_text(resources)
        outputs = generate.generated_files(root)
        generate.write(root, outputs)
        self.assertEqual(generate.check(root, generate.generated_files(root)), [])
        gateway = tomllib.loads(outputs["todofy/gateway/wrangler.toml"])
        self.assertEqual(
            [route["pattern"] for route in gateway["routes"]],
            ["todofy.example.test", "todofy-hooks.example.test", "daily.example.test"],
        )
        self.assertEqual(gateway["vars"]["TODOFY_HOOKS_HOSTS"], "todofy-hooks.example.test,daily.example.test")
        relay = tomllib.loads(outputs["website/relay/wrangler.toml"])
        self.assertEqual(relay["vars"]["GITHUB_REPOSITORY"], "new-owner/new-cloud")
        self.assertEqual(relay["vars"]["CANONICAL_HOST"], "www.example.test")
        self.assertIn("https://www.example.test", outputs["website/content/site.config.ts"])
        self.assertNotIn(current["zone"], outputs["watch/worker/src/deployment.ts"])
        self.assertNotIn(current["workers_dev_subdomain"], outputs["watch/worker/src/deployment.ts"])
        self.assertIn("new-workers.workers.dev", outputs["watch/worker/src/deployment.ts"])
        self.assertNotIn("todofy/worker/todofy/deployment.py", outputs)
        self.assertIn(
            "https://github.com/new-owner/new-cloud/actions/workflows/personal-cloud-reconcile.yml",
            outputs["fleet/web/src/deployment.ts"],
        )
        self.assertIn(
            "https://github.com/new-owner/new-cloud/blob/main/docs/rebuild.md#host-recovery",
            outputs["fleet/web/src/deployment.ts"],
        )
        self.assertEqual(
            tomllib.loads(outputs["newsletter/app.toml"])["image"], "ghcr.io/new-owner/new-cloud-newsletter"
        )
        for relative, text in outputs.items():
            if relative.endswith("wrangler.toml"):
                self.assertEqual(tomllib.loads(text)["account_id"], "a" * 32)
        sys.path.insert(0, str(source / "tools/service-catalog"))
        import catalog

        loaded = catalog.load_catalog(root)
        for entry in loaded.entries:
            for url in (entry["url"], entry["status"].get("url")):
                if url:
                    self.assertIn("example.test", url)
                    self.assertNotIn(current["zone"], url)
        self.assertEqual(
            cloud_profile.deployment_urls(cloud_profile.load_profile(root)),
            {
                "website_url": "https://www.example.test",
                "relay_url": "https://ziyixi-notion-publish.new-workers.workers.dev",
            },
        )


if __name__ == "__main__":
    unittest.main()
