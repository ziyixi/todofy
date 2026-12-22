"""Static checks of infra/ against the production wrangler.toml files: python3 -m unittest discover -s .github/scripts

They live here, not in infra/, for the reason test_wrangler_configs.py does: they read other apps' folders,
and the Changes job runs this directory on every push, so a wrangler.toml change that infra/ no longer
matches fails at once, not at the next infra/ change. No OpenTofu and no network: infra_guard.py reads the
HCL structure, and regexes read the locals maps ("Infra checks" also runs `tofu validate`). Needs Python 3.11+
(tomllib), as CI's ubuntu-24.04 python3 has; with an older python3 the module is skipped locally (under
GitHub Actions a missing tomllib is an error):
    uv run --locked --only-group ci python -m unittest discover -s .github/scripts

What they keep true (infra/README.md):
- infra_guard.py finds nothing: only the four resource types of the monorepo boundary, each with its own
  prevent_destroy; no data source, module, provisioner, other config file kind or state/plan/values file;
  no backend without enforced state and plan encryption (test_infra_guard.py tests the guard itself).
- The state lives in the R2 bucket infra-state through a partial S3 backend (no key, endpoint or credentials
  committed), encrypted with the state_passphrase variable only, no fallback.
- Every Access application gates a Custom Domain its app's wrangler.toml declares (an application created ahead of
  its Worker's first deploy), and every Worker with an
  ACCESS_AUDIENCE has an application whose key is its name, so the access_aud output covers it.
- The D1 databases and R2 buckets are exactly those the production configs bind, and each D1 import id is
  the database_id committed there (ids.tf). The production configs are test_wrangler_configs.py's, minus the Workers
  named in NOT_ADOPTED (none since IaC P4 adopted the links app).
- infra_state.py's lists agree with the rest: WRANGLER_CONFIGS (the outputs check in the reconcile/"Infra apply") is
  test_wrangler_configs.py's PRODUCTION, its ALLOWED_TYPES (the apply's allowlist) and FROZEN are the guard's, each
  FROZEN object's id is the id ids.tf records, and its OUTPUTS are the outputs outputs.tf declares.
- The count of managed objects is one number: README.md "Managed here (N objects)", bootstrap_state.py's
  EXPECTED_OBJECTS (a rebuild by import must cover each) and the resources the configuration declares (each for_each
  map's keys) agree; ids.tf records the id of every application but one the apply has yet to create (never the
  all-zeros placeholder), so a rebuild by import can name it.
- No account or zone id (32 hex digits) and no email address is committed under infra/.
"""

import importlib.util
import os
import re
import sys
import unittest
from pathlib import Path
from typing import ClassVar

try:
    import tomllib
except ModuleNotFoundError:
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise
    raise unittest.SkipTest(
        f"test_infra_config needs Python 3.11+ (tomllib), this is {sys.version.split()[0]}: "
        "uv run --locked --only-group ci python -m unittest discover -s .github/scripts"
    ) from None

import infra_guard
import test_wrangler_configs

REPO = Path(__file__).absolute().parents[2]
INFRA = REPO / "infra"
sys.path.insert(0, str(INFRA / "scripts"))
import bootstrap_state  # noqa: E402
import infra_state  # noqa: E402

# A Cloudflare account or zone ID and an email address: neither is committed under infra/. docs_audit.InfraDocPrivacy
# applies the same two patterns to infra's Markdown, which is not an input of this audit.
ACCOUNT_ID = re.compile(r"(?<![0-9a-f-])[0-9a-f]{32}(?![0-9a-f-])")
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")

# Production Workers whose D1 database and Access applications are not adopted into infra/ yet. Empty since IaC P4
# adopted the links app. A new app's Worker goes here until a change writes its import blocks.
NOT_ADOPTED: dict[str, str] = {}
# Worker name -> production config: the catalog's list (test_wrangler_configs.py) without NOT_ADOPTED.
PRODUCTION = {worker: path for worker, path in test_wrangler_configs.PRODUCTION.items() if worker not in NOT_ADOPTED}
from cloud_profile import load_profile, load_resources  # noqa: E402

# The public configuration generator, loaded by file: its module name "generate" is too generic for sys.path.
_spec = importlib.util.spec_from_file_location("cloud_config_generate", REPO / "tools" / "cloud-config" / "generate.py")
if _spec is None or _spec.loader is None:
    raise ImportError("generate.py has no module loader")
generate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(generate)

# Owner applications that also gate a path of the data-plane tunnel host (the catalog's runtime_paths): the
# console's read path into Newsletter, which the data-plane K3s tunnel routes with that application's audience.
RUNTIME_HOST = load_profile(REPO)["vps"]["platform_runtime_host"]
SERVICES_HOST = load_profile(REPO)["vps"]["platform_services_host"]
SERVICES_PATHS = {
    "newsletter-console": {
        f"{SERVICES_HOST}/api/newsletter/v1/*": (
            "^/api/newsletter/v1/",
            "http://newsletter.personal-cloud.svc.cluster.local:8081",
        )
    }
}


def uncommented(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def config(worker: str) -> dict:
    with open(REPO / PRODUCTION[worker], "rb") as handle:
        return tomllib.load(handle)


def assert_router_keeps_its_backups_in_code(test: unittest.TestCase) -> None:
    """Model Router's Worker keeps its newest daily backups itself (model-router/docs/backup.md): its backup module
    declares how many and plans and deletes the other copies, and the RouterEngine Alarm runs both after a complete
    daily copy. Only while this holds may the Router's backup bucket do without an expiry rule."""
    backup = (REPO / "model-router/worker/src/backup.ts").read_text()
    engine = (REPO / "model-router/worker/src/engine.ts").read_text()
    test.assertRegex(backup, r"(?m)^export const DAILY_KEEP = 7;$")
    for name in ("planDailyPrune", "pruneStep"):
        test.assertRegex(backup, rf"(?m)^export async function {name}\(")
        test.assertIn(f"{name}(this.env.BACKUPS", engine)


def hcl_map(text: str, name: str) -> dict[str, str]:
    """A flat `name = { "key" = "value" ... }` or `name = { "key" = { ... } }` map from a locals block."""
    match = re.search(rf"^\s*{name}\s*=\s*\{{\n(.*?)^\s*\}}\n", text, re.MULTILINE | re.DOTALL)
    if not match:
        raise AssertionError(f"locals map {name} not found")
    return dict(re.findall(r'^\s*"([^"]+)"\s*=\s*(.+?)\s*$', match.group(1), re.MULTILINE))


def matched(pattern: str, text: str, flags: int = 0) -> re.Match[str]:
    """re.search that must find the pattern: a missing block fails the test, naming the pattern."""
    match = re.search(pattern, text, flags)
    if match is None:
        raise AssertionError(f"no match for {pattern!r}")
    return match


class Boundary(unittest.TestCase):
    def test_the_guard_finds_nothing(self):
        self.assertEqual(infra_guard.check(INFRA), [])

    def test_remote_state_is_the_r2_bucket_with_a_partial_configuration(self):
        """One S3 backend (R2 bucket infra-state, path-style, AWS-only checks skipped). The key, the endpoint (it
        holds the account id) and the credentials are never committed: infra_state.py passes them at runtime.
        No lock file until R2's conditional writes are proven (README.md "Remote state")."""
        backends = [
            (path.name, b)
            for path in sorted(INFRA.glob("*.tf"))
            for block in infra_guard.parse(path.read_text()).blocks
            if block.type == "terraform"
            for b in block.blocks
            if b.type in ("backend", "cloud")
        ]
        self.assertEqual([(name, b.type, b.labels) for name, b in backends], [("versions.tf", "backend", ["s3"])])
        backend = backends[0][1]
        self.assertEqual(backend.attrs["bucket"], [("STR", '"infra-state"')])
        self.assertEqual(backend.attrs["region"], [("STR", '"auto"')])
        for flag in (
            "use_path_style",
            "skip_credentials_validation",
            "skip_region_validation",
            "skip_requesting_account_id",
            "skip_metadata_api_check",
            "skip_s3_checksum",
        ):
            with self.subTest(flag=flag):
                self.assertTrue(backend.is_true(flag))
        for name in (
            "key",
            "endpoint",
            "endpoints",
            "access_key",
            "secret_key",
            "token",
            "profile",
            "shared_credentials_files",
            "use_lockfile",
            "dynamodb_table",
            "workspace_key_prefix",
        ):
            with self.subTest(attribute=name):
                self.assertNotIn(name, backend.attrs)
                self.assertFalse(backend.children(name))

    def test_state_and_plan_encryption_use_the_passphrase_variable_only(self):
        terraform = [
            b
            for path in sorted(INFRA.glob("*.tf"))
            for b in infra_guard.parse(path.read_text()).blocks
            if b.type == "terraform"
        ]
        [encryption] = [b for t in terraform for b in t.children("encryption")]
        [provider] = encryption.children("key_provider")
        # The provider's name changes at every passphrase rotation (state, state_2, ...); the method's never does.
        self.assertEqual(provider.labels[0], "pbkdf2")
        self.assertRegex(provider.labels[1], r"^state(_[0-9]+)?$")
        [method] = encryption.children("method")
        self.assertEqual(method.labels, ["aes_gcm", "state"])
        for kind in ("state", "plan"):
            with self.subTest(kind=kind):
                [block] = encryption.children(kind)
                self.assertTrue(block.is_true("enforced"))
                self.assertFalse(block.children("fallback"))
        variables = (INFRA / "variables.tf").read_text()
        block = re.search(r'^variable "state_passphrase" \{\n(.*?)^\}', variables, re.MULTILINE | re.DOTALL).group(1)
        self.assertNotIn("default", block)
        self.assertIn("length(var.state_passphrase) >= 16", block)

    def test_one_provider_pinned_exactly_and_locked(self):
        versions = uncommented((INFRA / "versions.tf").read_text())
        pin = re.search(r'source\s*=\s*"cloudflare/cloudflare"\s*\n\s*version\s*=\s*"(\d+\.\d+\.\d+)"', versions)
        self.assertIsNotNone(pin, "the provider must be pinned to an exact version")
        lock = (INFRA / ".terraform.lock.hcl").read_text()
        self.assertEqual(
            re.findall(r'^provider "([^"]+)"', lock, re.MULTILINE), ["registry.opentofu.org/cloudflare/cloudflare"]
        )
        self.assertIn(f'version     = "{pin.group(1)}"', lock)

    def test_no_account_ids_or_emails_committed(self):
        for path in sorted(INFRA.rglob("*")):
            if not path.is_file() or ".terraform" in path.parts or path.suffix == ".pyc":
                continue
            text = path.read_text(errors="replace")
            with self.subTest(path=path.relative_to(REPO).as_posix()):
                if path.name == "platform-identity.tf":
                    # The sole generated public zone identity is checked against its strict source;
                    # account IDs still come only from var.account_id, and no other literal is allowed.
                    self.assertEqual(text, generate.platform_identity(load_profile(REPO), load_resources(REPO)))
                    text = text.replace(load_resources(REPO)["zone_id"], "ZONE_ID")
                self.assertNotRegex(text, ACCOUNT_ID)
                self.assertNotRegex(text, EMAIL)
        # State, plan and values files of any name: infra_guard.ALLOWED_FILES (test_the_guard_finds_nothing).


class Coverage(unittest.TestCase):
    def test_the_state_driver_checks_every_production_config(self):
        """infra_state.py compares the outputs with exactly the production configs, and its apply allowlist is the
        guard's boundary."""
        self.assertEqual(sorted(infra_state.WRANGLER_CONFIGS), sorted(test_wrangler_configs.PRODUCTION.values()))
        self.assertEqual(infra_state.ALLOWED_TYPES, infra_guard.ALLOWED_TYPES)
        self.assertEqual(infra_state.FROZEN, infra_guard.FROZEN)
        # The addresses a network or credential type may have: what the guard lets HCL declare, an apply may act on.
        self.assertEqual(infra_state.PLATFORM_OBJECTS, infra_guard.PLATFORM_OBJECTS)

    def test_outputs_are_the_ones_the_state_driver_reads(self):
        outputs = [
            block.labels[0]
            for path in sorted(INFRA.glob("*.tf"))
            for block in infra_guard.parse(path.read_text()).blocks
            if block.type == "output"
        ]
        self.assertEqual(sorted(outputs), sorted(infra_state.OUTPUTS))

    def test_frozen_addresses_are_declared(self):
        code = "".join(path.read_text() for path in sorted(INFRA.glob("*.tf")))
        for address in infra_state.FROZEN:
            kind, name = address.split(".")
            with self.subTest(address=address):
                self.assertIn(f'resource "{kind}" "{name}" {{', code)

    def test_frozen_ids_are_the_adopted_objects(self):
        """The apply's gate also matches a FROZEN object by id: that id must be the one ids.tf records as adopted (the
        import blocks are gone since the first P4 apply)."""
        ids = (INFRA / "ids.tf").read_text()
        # A new account has no legacy backup application: ids.tf records null and the gate holds no id for it.
        value = re.search(r'^\s*mail_hero_backup_app_id\s*=\s*(null|"([^"]+)")\s*$', ids, re.MULTILINE)
        self.assertIsNotNone(value)
        recorded = {"cloudflare_zero_trust_access_application.mail_hero_backup": value.group(2)}
        self.assertEqual(infra_state.FROZEN_OBJECTS, recorded)

    def test_declared_resource_count_matches_the_bootstrap(self):
        """The import bootstrap must account for every declared resource instance."""
        code = "".join(path.read_text() for path in sorted(INFRA.glob("*.tf")))
        declared = 0
        for body in re.findall(r'^resource "[^"]+" "[^"]+" \{\n(.*?)^\}', code, re.MULTILINE | re.DOTALL):
            each = re.search(r"^\s*for_each\s*=\s*local\.(\w+)\s*$", body, re.MULTILINE)
            if each is None:
                declared += 1
                continue
            block = re.search(rf"^  {each.group(1)} = \{{\n(.*?)^  \}}\n", code, re.MULTILINE | re.DOTALL)
            self.assertIsNotNone(block, each.group(1))
            declared += len(re.findall(r'^    "[^"]+"\s*=', block.group(1), re.MULTILINE))
        self.assertEqual(bootstrap_state.EXPECTED_OBJECTS, declared)

    def test_ids_record_every_application_but_one_ahead_of_its_deploy(self):
        """ids.tf names every owner application by its id (a rebuild by import writes its import block
        from it), except one declared application "Infra apply" has yet to create: only the apply on main creates it,
        so its Worker records no ACCESS_AUDIENCE yet, and the commit that records the AUD records the id with it
        (README.md "Adding an app" step 2). The all-zeros placeholder never passes."""
        ids = (INFRA / "ids.tf").read_text()
        code = (INFRA / "access.tf").read_text()
        uuid = re.compile(r'^"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"$')
        placeholder = '"00000000-0000-0000-0000-000000000000"'
        owner_ids = hcl_map(ids, "access_app_ids")
        declared = set(hcl_map(code, "owner_apps"))
        self.assertLessEqual(set(owner_ids), declared)
        ahead = declared - set(owner_ids)
        self.assertLessEqual(len(ahead), 1, "record the id of the application the last apply created first")
        for key in ahead:
            with self.subTest(ahead=key):
                self.assertNotIn("ACCESS_AUDIENCE", config(key).get("vars", {}), "record its id with its AUD")
        for key, value in owner_ids.items():
            with self.subTest(app=key):
                self.assertRegex(value, uuid)
                self.assertNotEqual(value, placeholder, "fill in the application id read after the apply")

    def test_every_production_worker_is_adopted_or_listed_as_not_adopted(self):
        """Every Worker of test_wrangler_configs.PRODUCTION is checked here unless NOT_ADOPTED names it with its own
        config, so a new app's D1 database is never skipped silently by the checks below."""
        self.assertLessEqual(NOT_ADOPTED.items(), test_wrangler_configs.PRODUCTION.items())
        self.assertEqual({**PRODUCTION, **NOT_ADOPTED}, test_wrangler_configs.PRODUCTION)


class MatchesTheApps(unittest.TestCase):
    def test_access_applications_gate_the_apps_custom_domains(self):
        """Each application's key is its Worker's name, and each destination's host is one of that Worker's Custom
        Domains."""
        code = (INFRA / "access.tf").read_text()
        owner = hcl_map(code, "owner_apps")
        destinations = {
            key: [
                matched(r'domain\s*=\s*"([^"]+)"', value).group(1),
                *re.findall(r'"([^"]+)"', matched(r"more\s*=\s*\[(.*?)\]", value).group(1)),
            ]
            for key, value in owner.items()
        }
        # Every app's application stays; a new app's (generated from its [[access]]) may join them.
        self.assertLessEqual(
            {
                "mail-hero",
                "todofy",
                "home",
                "links",
                "watch",
                "fleet",
                "mailsort",
                "recall",
                "storage",
                "tasks",
                "personal-mcp",
                "model-router",
                "newsletter-console",
            },
            set(owner),
        )
        for worker, uris in destinations.items():
            hosts = {route["pattern"] for route in config(worker).get("routes", []) if route.get("custom_domain")}
            with self.subTest(app=worker):
                self.assertTrue(uris)
                self.assertIn(uris[0].split("/")[0], hosts, "the first destination is the app's own host")
                # Any other host is a platform host, at exactly a declared path (never the whole host).
                expected_paths = set(SERVICES_PATHS.get(worker, {}))
                self.assertEqual({uri for uri in uris if uri.split("/")[0] not in hosts}, expected_paths)
        backup = re.search(
            r'resource "cloudflare_zero_trust_access_application" "mail_hero_backup" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        )
        self.assertIn('domain                      = "mail-hero.ziyixi.science/api/internal/backup/*"', backup.group(1))

    def access_destinations(self, code: str) -> dict[str, list[str]]:
        """Every Access application's destinations (host or host/path, `*` as the last segment) by application key."""
        owner = {
            key: [
                matched(r'domain\s*=\s*"([^"]+)"', value).group(1),
                *re.findall(r'"([^"]+)"', matched(r"more\s*=\s*\[(.*?)\]", value).group(1)),
            ]
            for key, value in hcl_map(code, "owner_apps").items()
        }
        backup = matched(
            r'resource "cloudflare_zero_trust_access_application" "mail_hero_backup" \{.*?^\s*domain\s*=\s*"([^"]+)"',
            code,
            re.DOTALL | re.MULTILINE,
        )
        return {**owner, "mail-hero-backup": [backup.group(1)]}

    def test_the_dashboard_probes_only_paths_outside_access(self):
        """Each probe of dashboard/worker/src/registry.ts (a public_http status, or the `probe` beside an ops_v1 one) is
        anonymous, so Access must not govern its path: no destination matches it (the links app's /robots.txt is
        outside its application's /_ paths). A probe on a host with any Access application declares
        `outside_access: true`."""
        code = (INFRA / "access.tf").read_text()
        destinations = self.access_destinations(code)
        registry = (REPO / "dashboard" / "worker" / "src" / "registry.ts").read_text()
        probes = re.findall(r"type: 'public_http',(.*?)\}", registry, re.DOTALL) + re.findall(
            r"probe: \{(.*?)\}", registry
        )
        self.assertGreaterEqual(len(probes), 2)

        def governs(destination: str, host: str, path: str) -> bool:
            """Whether the destination covers host+path."""
            dest_host, _, rest = destination.partition("/")
            if dest_host != host:
                return False
            dest_path = f"/{rest}" if rest else ""
            if dest_path == "":
                return True
            if dest_path.endswith("/*"):
                return path.startswith(dest_path[:-1])
            return path == dest_path

        for body in probes:
            url = re.search(r"url: '([^']+)'", body).group(1)
            host, path = re.match(r"https://([^/]+)(/.*)", url).groups()
            with self.subTest(probe=url):
                matches = sorted(key for key, uris in destinations.items() for uri in uris if governs(uri, host, path))
                self.assertEqual(matches, [], "an Access application governs the probe")
                on_access_host = any(uri.split("/")[0] == host for uris in destinations.values() for uri in uris)
                self.assertEqual("outside_access: true" in body, on_access_host)

    def test_the_monorepo_applications_admit_only_a_github_login_of_the_owner(self):
        """Every owner application and both operations connections allow the GitHub provider alone and attach the shared
        GitHub owner policy alone (it requires that login method). The shared email policy and the one-time PIN provider
        stay declared, unattached here: Access applications outside this repository may still use them."""
        code = (INFRA / "access.tf").read_text()
        for name in ("owner", "personal_mcp_ops"):
            with self.subTest(application=name):
                application = re.search(
                    rf'resource "cloudflare_zero_trust_access_application" "{name}" \{{(.*?)^\}}',
                    code,
                    re.DOTALL | re.MULTILINE,
                ).group(1)
                self.assertIn("allowed_idps               = [local.github_idp]", application)
                # Tasks admits its Mac app token; Personal MCP admits its automation token; personal-mcp-ops admits ops.
                expected = (
                    ["github_owner", "tasks_mac", "personal_mcp_automation"]
                    if name == "owner"
                    else ["github_owner", "personal_mcp_ops"]
                )
                self.assertEqual(re.findall(r"policy\.(\w+)\.id", application), expected)
                self.assertIn("precedence = 1", application)
        github = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "github_owner" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        self.assertIn("require    = [{ login_method = { id = local.github_idp } }]", github)
        self.assertNotIn("access_policy.owner.id", code)
        self.assertRegex(code, r'(?m)^resource "cloudflare_zero_trust_access_policy" "owner" \{$')
        identity = (INFRA / "identity.tf").read_text()
        self.assertIn('type       = "onetimepin"', identity)
        self.assertNotIn("identity_provider.email", code + (INFRA / "platform.tf").read_text())

    def test_recall_machine_routes_bypass_only_the_exact_upload_path(self):
        """The Bypass of recall's machine routes (recall/docs/design.md section 2.1): its own everyone-bypass policy and
        the extension's exact upload route alone, never the export routes, the owner API, the UI or the whole host."""
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "recall_machine" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "recall_machine" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        prefix = "recall.ziyixi.science/api/machine/v1/"
        self.assertEqual(re.findall(r'uri = "([^"]+)"', application), [prefix + "batches"])
        self.assertIn(f'domain     = "{prefix}batches"', application)
        self.assertNotIn("*", application)
        self.assertEqual(re.findall(r"policy\.(\w+)\.id", application), ["recall_machine"])
        self.assertIn('decision   = "bypass"', policy)
        self.assertIn("include    = [{ everyone = {} }]", policy)
        self.assertIn("app_launcher_visible        = false", application)
        # The policy is attached to this application only.
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.recall_machine.id"), 1)
        # The routes are the Worker's (recall/worker/src/machine.ts), under the host of the application "recall".
        machine = (REPO / "recall" / "worker" / "src" / "machine.ts").read_text()
        self.assertIn("${V1}batches", machine)
        self.assertIn('domain = "recall.ziyixi.science", more = []', hcl_map(code, "owner_apps")["recall"])

    def test_storage_bypasses_only_its_three_bearer_authenticated_operations(self):
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "storage_machine" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "storage_machine" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        prefix = "storage.${local.platform_zone}/api/storage/v1/"
        self.assertEqual(
            re.findall(r'uri = "([^"]+)"', application), [prefix + name for name in ("stat", "list", "content")]
        )
        self.assertNotIn("*", application)
        self.assertIn('decision   = "bypass"', policy)
        self.assertIn("include    = [{ everyone = {} }]", policy)
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.storage_machine.id"), 1)
        self.assertIn('domain = "storage.ziyixi.science", more = []', hcl_map(code, "owner_apps")["storage"])

    def test_fleet_receipt_bypasses_only_the_exact_signed_machine_path(self):
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "fleet_receipt" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "fleet_receipt" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        exact = "${local.fleet_hostname}/api/internal/fleet/v1/receipt"
        self.assertIn('domain                      = "' + exact + '"', application)
        self.assertIn('uri = "' + exact + '"', application)
        self.assertNotIn("*", application)
        self.assertIn("cloudflare_zero_trust_access_policy.fleet_receipt.id", application)
        self.assertIn('decision   = "bypass"', policy)
        self.assertIn("include    = [{ everyone = {} }]", policy)
        self.assertIn("app_launcher_visible        = false", application)
        self.assertNotIn("fleet_receipt.id", code.split("# --- Fleet machine receipt")[0])

    def test_codex_access_identity_is_limited_to_the_inference_path(self):
        code = (INFRA / "platform.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "codex_gateway" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "codex_gateway" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        self.assertRegex(application, r'domain\s*=\s*"\$\{local\.platform_services_hostname\}/api/codex/v1/\*"')
        self.assertEqual(
            re.findall(r'uri = "([^"]+)"', application),
            ["${local.platform_services_hostname}/api/codex/v1/*"],
        )
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.codex_gateway.id", policy)
        self.assertNotIn("platform_deploy", application + policy)
        self.assertNotIn("bypass", application + policy)
        self.assertIn('path     = "^/api/codex/v1/"', code)
        self.assertIn('service  = "http://codex-gateway.personal-cloud.svc.cluster.local:8080"', code)
        self.assertNotIn("127.0.0.1:18766", code)
        self.assertIn("aud_tag   = [cloudflare_zero_trust_access_application.codex_gateway.aud]", code)

    def test_platform_services_tunnel_routes_data_plane_workloads_by_cluster_dns(self):
        """The cluster's tunnel routes codex-gateway, kv-store, the Newsletter console read API, the release daemon and
        the Kubernetes API to in-cluster addresses with their application audiences, and exports only its tunnel ID via
        sensitive handoff. The host's older tunnel routes nothing, and the hostnames leave it first."""
        code = (INFRA / "platform.tf").read_text()
        tunnel = re.search(
            r'resource "cloudflare_zero_trust_tunnel_cloudflared" "platform_services" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn('config_src = "cloudflare"', tunnel)
        self.assertIn("prevent_destroy = true", tunnel)
        dns = re.search(
            r'resource "cloudflare_dns_record" "platform_services" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn("name    = local.platform_services_hostname", dns)
        self.assertIn('type    = "CNAME"', dns)
        self.assertIn("proxied = true", dns)
        self.assertIn("prevent_destroy = true", dns)
        config_block = re.search(
            r'resource "cloudflare_zero_trust_tunnel_cloudflared_config" "platform_services" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn("prevent_destroy = true", config_block)
        ingress = re.search(r"ingress = \[\n(.*?)^    \]", config_block, re.DOTALL | re.MULTILINE).group(1)
        rules = re.findall(r"^      \{\n(.*?)^      \},?$", ingress, re.DOTALL | re.MULTILINE)

        def path(rule: str) -> str | None:
            found = re.search(r'path     = "([^"]+)"', rule)
            return found and found.group(1)

        self.assertEqual(
            [
                (
                    re.search(r"hostname = local\.platform_(\w+)_hostname", rule).group(1),
                    path(rule),
                    re.search(r'service  = "([^"]+)"', rule).group(1),
                    re.search(r"aud_tag   = \[(.+)\]$", rule, re.MULTILINE).group(1),
                )
                for rule in rules
            ],
            [
                (
                    "services",
                    "^/api/codex/v1/",
                    "http://codex-gateway.personal-cloud.svc.cluster.local:8080",
                    "cloudflare_zero_trust_access_application.codex_gateway.aud",
                ),
                (
                    "services",
                    "^/api/kv/v1/",
                    "http://kv-store.personal-cloud.svc.cluster.local:8080",
                    "cloudflare_zero_trust_access_application.kv_store.aud",
                ),
                (
                    "services",
                    "^/api/newsletter/v1/",
                    "http://newsletter.personal-cloud.svc.cluster.local:8081",
                    'cloudflare_zero_trust_access_application.owner["newsletter-console"].aud',
                ),
                (
                    "runtime",
                    "^/api/ops/v1/",
                    "http://platform-runtime.personal-cloud.svc.cluster.local:8080",
                    "cloudflare_zero_trust_access_application.platform_ops.aud",
                ),
                (
                    "runtime",
                    None,
                    "http://platform-runtime.personal-cloud.svc.cluster.local:8080",
                    'cloudflare_zero_trust_access_application.platform_machine["runtime"].aud',
                ),
                (
                    "k3s_api",
                    None,
                    "tcp://kubernetes.default.svc.cluster.local:443",
                    "cloudflare_zero_trust_access_application.k3s_api.aud",
                ),
            ],
        )
        for rule in rules:
            self.assertIn("required  = true", rule)
            self.assertIn("team_name = local.platform_access_team", rule)
        self.assertTrue(ingress.rstrip().endswith('{ service = "http_status:404" },'))
        host_tunnel = re.search(
            r'resource "cloudflare_zero_trust_tunnel_cloudflared_config" "platform" \{(.*?)^\}',
            (INFRA / "platform_host_tunnel.tf").read_text(),
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn('ingress = [{ service = "http_status:404" }]', host_tunnel)
        self.assertIn("depends_on = [cloudflare_dns_record.platform]", host_tunnel)
        hostnames = re.search(
            r'resource "cloudflare_dns_record" "platform" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        self.assertIn('"${cloudflare_zero_trust_tunnel_cloudflared.platform_services.id}.cfargotunnel.com"', hostnames)
        self.assertIn("depends_on = [cloudflare_zero_trust_tunnel_cloudflared_config.platform_services]", hostnames)
        kv_app = re.search(
            r'resource "cloudflare_zero_trust_access_application" "kv_store" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertEqual(
            re.findall(r'uri = "([^"]+)"', kv_app),
            ["${local.platform_services_hostname}/api/kv/v1/*"],
        )
        handoff = re.search(r'^output "platform_services_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE).group(
            1
        )
        self.assertIn("sensitive = true", handoff)
        self.assertIn("tunnel_id = cloudflare_zero_trust_tunnel_cloudflared.platform_services.id", handoff)
        self.assertNotIn("platform_services", (INFRA / "outputs.tf").read_text())

    def test_the_operations_agent_identity_is_attached_to_ops_agent_only(self):
        """Personal MCP's operations agent token (non-identity) is admitted on personal-mcp-ops only (never
        personal-mcp-ops-owner); its credentials leave only through the sensitive handoff output."""
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "personal_mcp_ops" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "personal_mcp_ops" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        handoff = re.search(r'^output "personal_mcp_ops_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE).group(1)
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.personal_mcp_ops.id", policy)
        self.assertNotIn('"bypass"', application + policy)
        self.assertNotIn("everyone", application + policy)
        for other in ("platform_deploy", "codex_gateway", "personal_mcp_automation"):
            self.assertNotIn(other, application + policy)
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.personal_mcp_ops.id"), 1)
        self.assertIn(
            'each.key == "personal-mcp-ops" ? '
            "[{ id = cloudflare_zero_trust_access_policy.personal_mcp_ops.id, precedence = 2 }] : []",
            application,
        )
        self.assertEqual(re.findall(r"policy\.(\w+)\.id", application), ["github_owner", "personal_mcp_ops"])
        self.assertIn("prevent_destroy = true", policy)
        self.assertIn("sensitive = true", handoff)
        self.assertIn('cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops"].aud', handoff)
        outputs = (INFRA / "outputs.tf").read_text()
        self.assertIn(
            "{ for key, app in cloudflare_zero_trust_access_application.personal_mcp_ops : key => app.aud },", outputs
        )
        self.assertNotIn("client_", outputs)

    def test_the_automation_identity_is_its_own_token_on_personal_mcp_only(self):
        """Personal MCP's unattended automation service token (non-identity) is admitted on personal-mcp only,
        never on any other owner app or operations app; credentials leave only via sensitive handoff output."""
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "owner" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "personal_mcp_automation" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        handoff = re.search(
            r'^output "personal_mcp_automation_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.personal_mcp_automation.id", policy)
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.personal_mcp_automation.id"), 1)
        self.assertIn(
            'each.key == "personal-mcp" ? '
            "[{ id = cloudflare_zero_trust_access_policy.personal_mcp_automation.id, precedence = 2 }] : []",
            application,
        )
        self.assertIn("prevent_destroy = true", policy)
        self.assertIn("sensitive = true", handoff)
        self.assertIn('cloudflare_zero_trust_access_application.owner["personal-mcp"].aud', handoff)

    def test_the_tasks_mac_identity_is_its_own_token_on_tasks_only(self):
        """The Tasks Mac app's service token (non-identity) is admitted on the Tasks owner application only, next to
        the owner policies; its credentials leave only through the sensitive handoff output."""
        code = (INFRA / "access.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "owner" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "tasks_mac" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        handoff = re.search(r'^output "tasks_mac_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE).group(1)
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.tasks_mac.id", policy)
        self.assertNotIn('"bypass"', application + policy)
        self.assertNotIn("everyone", application + policy)
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.tasks_mac.id"), 1)
        self.assertIn(
            'each.key == "tasks" ? [{ id = cloudflare_zero_trust_access_policy.tasks_mac.id, precedence = 2 }] : []',
            application,
        )
        self.assertIn("sensitive = true", handoff)
        self.assertIn('cloudflare_zero_trust_access_application.owner["tasks"].aud', handoff)
        self.assertNotIn("client_", (INFRA / "outputs.tf").read_text())

    def test_home_platform_operations_identity_is_limited_to_the_operations_path(self):
        """Home's own service token reaches only the deployment daemon's operations path: a path application with a
        non-identity policy for that token, and a tunnel rule to the daemon that requires this application's audience,
        before the daemon's catch-all (which keeps the release credential's application)."""
        code = (INFRA / "platform.tf").read_text()
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "platform_ops" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "platform_ops" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        handoff = re.search(r'^output "platform_ops_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE).group(1)
        self.assertIn('domain                     = "${local.platform_runtime_hostname}/api/ops/v1/*"', application)
        self.assertEqual(
            re.findall(r'uri = "([^"]+)"', application), ["${local.platform_runtime_hostname}/api/ops/v1/*"]
        )
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.platform_ops.id", policy)
        self.assertEqual(re.findall(r"policy\.(\w+)\.id", application), ["platform_ops"])
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.platform_ops.id"), 1)
        for other in ("platform_deploy", "codex_gateway", "owner", "bypass"):
            self.assertNotIn(other, application + policy)
        self.assertIn("sensitive = true", handoff)
        self.assertNotIn("platform_ops", (INFRA / "outputs.tf").read_text())
        ingress = re.search(r"ingress = \[\n(.*?)^    \]", code, re.DOTALL | re.MULTILINE).group(1)
        rules = re.findall(r"^      \{\n(.*?)^      \},?$", ingress, re.DOTALL | re.MULTILINE)
        [ops] = [rule for rule in rules if 'path     = "^/api/ops/v1/"' in rule]
        self.assertIn("hostname = local.platform_runtime_hostname", ops)
        self.assertIn('service  = "http://platform-runtime.personal-cloud.svc.cluster.local:8080"', ops)
        self.assertIn("required  = true", ops)
        self.assertIn("aud_tag   = [cloudflare_zero_trust_access_application.platform_ops.aud]", ops)
        self.assertIn("team_name = local.platform_access_team", ops)
        self.assertEqual(code.count("cloudflare_zero_trust_access_application.platform_ops.aud"), 2)

    def test_k3s_transport_has_its_own_access_identity_and_preserves_http_routes(self):
        """The Kubernetes API's TCP route is gated by its own application (its own token's policy first, the deployment
        policy after it while jobs move over), the runtime application no longer lists the hostname, and the tunnel
        rule requires the transport application's audience."""
        code = (INFRA / "platform.tf").read_text()
        self.assertEqual(hcl_map(code, "platform_machine_hosts"), {"runtime": "local.platform_runtime_hostname"})
        self.assertEqual(
            hcl_map(code, "platform_tunnel_hosts"),
            {"runtime": "local.platform_runtime_hostname", "k3s-api": "local.platform_k3s_api_hostname"},
        )
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "platform_machine" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn("for_each = local.platform_machine_hosts", application)
        self.assertRegex(application, r"domain\s*= each.value")
        self.assertIn('destinations               = [{ type = "public", uri = each.value }]', application)
        self.assertNotIn("k3s", application)
        self.assertIn("prevent_destroy = true", application)
        transport = re.search(
            r'resource "cloudflare_zero_trust_access_application" "k3s_api" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        policy = re.search(
            r'resource "cloudflare_zero_trust_access_policy" "k3s_api" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE
        ).group(1)
        token = re.search(
            r'resource "cloudflare_zero_trust_access_service_token" "k3s_api" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        handoff = re.search(r'^output "k3s_api_bootstrap" \{(.*?)^\}', code, re.DOTALL | re.MULTILINE).group(1)
        self.assertIn("domain                     = local.platform_k3s_api_hostname", transport)
        self.assertEqual(re.findall(r"uri = ([^ ]+) \}", transport), ["local.platform_k3s_api_hostname"])
        self.assertEqual(
            re.findall(r"policy\.(\w+)\.id, precedence = (\d)", transport), [("k3s_api", "1"), ("platform_deploy", "2")]
        )
        self.assertIn("depends_on = [cloudflare_zero_trust_access_application.platform_machine]", transport)
        self.assertIn('decision   = "non_identity"', policy)
        self.assertIn("token_id = cloudflare_zero_trust_access_service_token.k3s_api.id", policy)
        self.assertEqual(code.count("cloudflare_zero_trust_access_policy.k3s_api.id"), 1)
        for body in (transport, policy, token):
            self.assertIn("prevent_destroy = true", body)
            self.assertNotIn("bypass", body)
            self.assertNotIn("everyone", body)
        self.assertIn("sensitive = true", handoff)
        self.assertIn("cloudflare_zero_trust_access_application.k3s_api.aud", handoff)
        self.assertNotIn("k3s_api", (INFRA / "outputs.tf").read_text())
        ingress = re.search(r"ingress = \[\n(.*?)^    \]", code, re.DOTALL | re.MULTILINE).group(1)
        rules = re.findall(r"^      \{\n(.*?)^      \},?$", ingress, re.DOTALL | re.MULTILINE)
        api = rules[-1]
        self.assertIn("hostname = local.platform_k3s_api_hostname", api)
        self.assertNotIn("path", api)
        self.assertIn('service  = "tcp://kubernetes.default.svc.cluster.local:443"', api)
        self.assertIn("required  = true", api)
        self.assertIn("aud_tag   = [cloudflare_zero_trust_access_application.k3s_api.aud]", api)
        self.assertIn("team_name = local.platform_access_team", api)
        self.assertEqual(code.count("cloudflare_zero_trust_access_application.k3s_api.aud"), 2)
        self.assertNotIn("k3s_api", rules[-2])
        self.assertTrue(ingress.rstrip().endswith('{ service = "http_status:404" },'))

    def test_each_runtime_path_of_an_owner_application_has_its_pinned_tunnel_rule(self):
        """An owner application's destination on the data-plane tunnel host (the console's read path into Newsletter)
        is routed by exactly one rule in platform_services with that application's audience."""
        owner = hcl_map((INFRA / "access.tf").read_text(), "owner_apps")
        code = (INFRA / "platform.tf").read_text()
        services_block = re.search(
            r'resource "cloudflare_zero_trust_tunnel_cloudflared_config" "platform_services" \{(.*?)^\}',
            code,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        services_ingress = re.search(r"ingress = \[\n(.*?)^    \]", services_block, re.DOTALL | re.MULTILINE).group(1)
        services_rules = re.findall(r"^      \{\n(.*?)^      \},?$", services_ingress, re.DOTALL | re.MULTILINE)
        services_paths = [re.search(r'path     = "([^"]+)"', rule) for rule in services_rules]
        for worker, routes in SERVICES_PATHS.items():
            for destination, (path, service) in routes.items():
                with self.subTest(worker=worker, destination=destination):
                    self.assertIn(f'"{destination}"', owner[worker])
                    self.assertNotIn(f'"{RUNTIME_HOST}/api/newsletter/v1/*"', owner[worker])
                    [index] = [i for i, found in enumerate(services_paths) if found and found.group(1) == path]
                    self.assertIn(f'service  = "{service}"', services_rules[index])
                    self.assertIn(
                        f'aud_tag   = [cloudflare_zero_trust_access_application.owner["{worker}"].aud]',
                        services_rules[index],
                    )
                    self.assertIn("required  = true", services_rules[index])
                    self.assertEqual(code.count(f'service  = "{service}"'), 1)
        # cloudflared searches the path with the regex: each is the destination's prefix, anchored at the start.
        for path in filter(None, services_paths):
            self.assertRegex(path.group(1), r"^\^/api/[a-z]+/v1/$")

    def test_every_worker_that_checks_access_has_an_application_of_its_name(self):
        """The access_aud output is keyed by Worker name; a Worker whose ACCESS_AUDIENCE no application key matches
        would fail the outputs check in the reconcile."""
        code = (INFRA / "access.tf").read_text()
        keys = set(hcl_map(code, "owner_apps"))
        for worker in PRODUCTION:
            if "ACCESS_AUDIENCE" in config(worker).get("vars", {}):
                with self.subTest(worker=worker):
                    self.assertIn(config(worker)["name"], keys)

    def test_every_further_audience_a_worker_checks_has_its_connection_application_on_its_host(self):
        """A Worker's <NAME>_ACCESS_AUDIENCE (cloud_profile.connection_vars) is the audience of its own connection's
        application, keyed <worker>-<name> like the access_aud output, whose domain is that Worker's <NAME>_HOST: one of
        its Custom Domains. Only Personal MCP has such connections, its two operations connections."""
        from cloud_profile import connection_key, connection_vars

        connections = {
            key: re.search(r'domain = "([^"]+)"', value).group(1)
            for key, value in hcl_map((INFRA / "access.tf").read_text(), "personal_mcp_ops_apps").items()
        }
        found = set()
        for worker in PRODUCTION:
            variables = config(worker).get("vars", {})
            hosts = {route["pattern"] for route in config(worker).get("routes", [])}
            for variable in variables:
                key = connection_key(config(worker)["name"], variable)
                if key is None:
                    continue
                with self.subTest(worker=worker, variable=variable):
                    host_var, audience_var = connection_vars(config(worker)["name"], key)
                    self.assertEqual(audience_var, variable)
                    self.assertIn(key, connections)
                    self.assertEqual(connections[key], variables[host_var])
                    self.assertIn(variables[host_var], hosts)
                    found.add(key)
        self.assertEqual(found, set(connections))
        self.assertEqual(found, {"personal-mcp-ops", "personal-mcp-ops-owner"})

    def test_only_the_router_body_bucket_expires_objects(self):
        """Router's request-body bucket expires its bodies; Router keeps its backups in code, so the backup bucket's
        lifecycle only aborts unfinished uploads. That lifecycle stays declared: the pinned provider's delete never
        changes Cloudflare, so dropping the block would leave the last applied expiry in force, unmanaged. The expiry
        goes only while Model Router's own code keeps its backups."""
        assert_router_keeps_its_backups_in_code(self)
        storage = (INFRA / "storage.tf").read_text()
        lifecycles = dict(
            re.findall(
                r'^resource "cloudflare_r2_bucket_lifecycle" "(\w+)" \{\n(.*?)^\}', storage, re.DOTALL | re.MULTILINE
            )
        )
        self.assertEqual(set(lifecycles), {"model_router_request_bodies", "model_router_backups"})
        body, backups = lifecycles["model_router_request_bodies"], lifecycles["model_router_backups"]
        self.assertIn('cloudflare_r2_bucket.app["model-router-request-bodies"].name', body)
        self.assertEqual(body.count("delete_objects_transition"), 1)
        self.assertIn('cloudflare_r2_bucket.app["model-router-backups"].name', backups)
        self.assertNotIn("delete_objects_transition", backups)
        self.assertEqual(re.findall(r'id\s*= "([^"]+)"', backups), ["Default Multipart Abort Rule"])
        self.assertIn("abort_multipart_uploads_transition", backups)

    # Buckets declared before any production config binds them: an "Infra apply" creates them between the release
    # that declares them and the one that binds them, whose preflight stops on a missing bucket. None today: Home and
    # Storage bind their backup buckets. Until bound, each is registered in config/account-resources.toml.
    AHEAD_OF_BINDING: ClassVar[set[str]] = set()

    def test_d1_databases_and_buckets_are_the_ones_the_production_configs_bind(self):
        storage = (INFRA / "storage.tf").read_text()
        imports = (INFRA / "ids.tf").read_text()
        d1_names = set(hcl_map(storage, "d1_databases"))
        buckets = set(hcl_map(storage, "r2_buckets"))
        ids = {name: value.strip('"') for name, value in hcl_map(imports, "d1_database_ids").items()}
        bound_d1, bound_r2 = {}, set()
        for worker in PRODUCTION:
            data = config(worker)
            for database in data.get("d1_databases", []):
                bound_d1[database["database_name"]] = database["database_id"]
            bound_r2.update(bucket["bucket_name"] for bucket in data.get("r2_buckets", []))
        # A new database's id exists only after the apply that creates it: until it is recorded and bound, the
        # database is named in config/account-resources.toml, which the reconcile's account inventory reads.
        extras = tomllib.loads((REPO / "config/account-resources.toml").read_text())
        unrecorded = {item["name"] for item in extras.get("d1", [])}
        self.assertFalse(unrecorded & set(bound_d1), "a bound database's id is recorded")
        self.assertEqual(d1_names, set(bound_d1) | unrecorded)
        # A new account records every id at once, a not yet bound database's too.
        self.assertEqual({name: value for name, value in ids.items() if name not in unrecorded}, bound_d1)
        self.assertEqual(buckets - self.AHEAD_OF_BINDING, bound_r2)
        self.assertLessEqual(self.AHEAD_OF_BINDING, buckets)
        self.assertFalse(self.AHEAD_OF_BINDING & bound_r2, "a bound bucket is no longer ahead of its binding")
        # The reconcile's account inventory learns of a bucket nothing binds only from this file; without its entry the
        # bucket counts as unregistered from the apply that creates it until the release that binds it.
        self.assertLessEqual(self.AHEAD_OF_BINDING, {item["name"] for item in extras["r2"]})

    def test_router_keeps_its_own_backups_in_code(self):
        """Model Router keeps its seven newest daily backups in code, so the expiry rule of its backup bucket is not
        what keeps them; while one is still declared, it is no shorter than the seven days the bucket had."""
        assert_router_keeps_its_backups_in_code(self)
        storage = (INFRA / "storage.tf").read_text()
        block = re.search(
            r'^resource "cloudflare_r2_bucket_lifecycle" "model_router_backups" \{\n(.*?)^\}',
            storage,
            re.DOTALL | re.MULTILINE,
        )
        self.assertIsNotNone(block)
        ages = re.findall(
            r"delete_objects_transition\s*=\s*\{\s*condition\s*=\s*\{[^}]*max_age\s*=\s*(\d+)", block.group(1)
        )
        for age in ages:
            self.assertGreaterEqual(int(age), 7 * 86400)


if __name__ == "__main__":
    unittest.main()
