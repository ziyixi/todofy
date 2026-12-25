"""The private MCP releases independently and uses explicit private service bindings."""

import re
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).absolute().parents[2]


class PersonalMcpIntegration(unittest.TestCase):
    def test_home_reads_the_app(self):
        home = tomllib.loads((ROOT / "dashboard/wrangler.toml").read_text())
        self.assertTrue(any(item["service"] == "personal-mcp" for item in home["services"]))

    def test_worker_uses_one_sqlite_object_and_the_private_application_apis(self):
        config = tomllib.loads((ROOT / "personal-mcp/wrangler.toml").read_text())
        self.assertFalse(config["workers_dev"])
        self.assertFalse(config["preview_urls"])
        self.assertEqual(
            config["durable_objects"]["bindings"],
            [
                {"name": "SUBSCRIPTIONS", "class_name": "SubscriptionStore"},
            ],
        )
        self.assertEqual(
            config["migrations"],
            [
                {"tag": "v1", "new_sqlite_classes": ["SubscriptionStore"]},
            ],
        )
        # Beside these, one generated binding to each app that declares tools for the assistant (tools/service-catalog).
        self.assertEqual(
            [service for service in config["services"] if not service["binding"].startswith("ASSISTANT_")],
            [
                # Tasks' method set for the tools (test_tasks_mcp_access_names_every_call_the_tools_make).
                {"binding": "TASKS", "service": "tasks", "entrypoint": "TasksApi", "props": {"access": "mcp"}},
                # Todofy's Mail entry: reads and dismissal, never a deletion; Tasks converts the mail (through TASKS).
                {"binding": "TODOFY_MAIL", "service": "todofy", "entrypoint": "Mail", "props": {"access": "triage"}},
                {"binding": "RECALL", "service": "recall", "entrypoint": "RecallApi"},
                {"binding": "HOME", "service": "home", "entrypoint": "HomeApi"},
                # The notes gateway's NotesApi, its source only in the props (the gateway's notebook rule decides what
                # answers).
                {"binding": "NOTES", "service": "notes", "entrypoint": "NotesApi", "props": {"source": "personal-mcp"}},
                # The link graph's read-only GraphQueryApi, its source only in the props (the gateway's policy decides).
                {
                    "binding": "GRAPH",
                    "service": "graph",
                    "entrypoint": "GraphQueryApi",
                    "props": {"source": "personal-mcp"},
                },
                # Its review entrypoint: the open packs and the verdicts a reviewing session leaves (same source rule).
                {
                    "binding": "GRAPH_REVIEW",
                    "service": "graph",
                    "entrypoint": "GraphReviewApi",
                    "props": {"source": "personal-mcp"},
                },
                # The money app's write-only LedgerFeed: the ledger's daily hand-over, its source only in the props.
                {
                    "binding": "MONEY_FEED",
                    "service": "money",
                    "entrypoint": "LedgerFeed",
                    "props": {"source": "personal-mcp"},
                },
                {"binding": "WATCH", "service": "watch", "entrypoint": "WatchApi", "props": {"access": "read-write"}},
                # Home's ops entrypoint once per operations connection, its role only in the props
                # (worker/src/ops-*-tools.ts).
                {
                    "binding": "HOME_OPS_AGENT",
                    "service": "home",
                    "entrypoint": "OpsAgentApi",
                    "props": {"role": "agent"},
                },
                {
                    "binding": "HOME_OPS_OWNER",
                    "service": "home",
                    "entrypoint": "OpsAgentApi",
                    "props": {"role": "owner"},
                },
                # Storage's create-only BackupObjects: the backup's second copy (personal-mcp/docs/backup.md).
                {
                    "binding": "BACKUP_COPIES",
                    "service": "storage",
                    "entrypoint": "BackupObjects",
                    "props": {"app": "personal-mcp", "namespace": "personal-mcp-copies"},
                },
            ],
        )
        # The one bucket is the store's own daily backup (personal-mcp/docs/backup.md); no D1, assets or cron.
        self.assertEqual(config["r2_buckets"], [{"binding": "BACKUPS", "bucket_name": "personal-mcp-backups"}])
        for key in ("d1_databases", "assets", "triggers"):
            self.assertNotIn(key, config)

    def test_tasks_mcp_access_names_every_call_the_tools_make(self):
        """Tasks' "mcp" access (tasks/worker/src/binding-access.ts) admits exactly the TasksUiService methods that
        personal-mcp's Tasks clients call: a new call fails here until Tasks admits it, and an unused method leaves."""
        allowed = (ROOT / "tasks/worker/src/binding-access.ts").read_text()
        block = re.search(r"MCP_METHODS: ReadonlySet<string> = new Set\(\[(.*?)\]\);", allowed, re.DOTALL).group(1)
        methods = set(re.findall(r"'([A-Za-z]+)'", block))
        calls: set[str] = set()
        fetches = 0
        for path in sorted((ROOT / "personal-mcp/worker/src").glob("*.ts")):
            source = path.read_text()
            fetches += source.count("TASKS.fetch(")
            clients = set(re.findall(r"\b(?:const|let) (\w+) = createTasksClient\(", source))
            names = re.findall(r"createTasksClient\(\w*\)\.(\w+)\(", source)
            for client in clients:
                # Not a property of the same name (focus?.tasks.map).
                names += re.findall(rf"(?<![\w.]){client}\.(\w+)\(", source)
            calls |= {name[0].upper() + name[1:] for name in names}
        # Only createTasksClient reaches the binding, so its clients' calls are every Tasks call.
        self.assertEqual(fetches, 1)
        self.assertIn("GetCatalog", calls)
        self.assertEqual(calls, methods)
        rpcs = re.findall(
            r"^  rpc (\w+)\(", (ROOT / "proto/tasks/ui/v1/tasks_ui_service.proto").read_text(), re.MULTILINE
        )
        self.assertLessEqual(methods, set(rpcs))
        # AssistantApi admits the methods of the tools Tasks declares itself, which declared-tools.ts calls.
        tools = tomllib.loads((ROOT / "tasks/assistant/tools.toml").read_text())["tools"]
        declared = re.search(r"ASSISTANT_METHODS: ReadonlySet<string> = new Set\(\[(.*?)\]\);", allowed, re.DOTALL)
        self.assertEqual(set(re.findall(r"'([A-Za-z]+)'", declared.group(1))), {tool["method"] for tool in tools})

    def assert_hosted_callbacks(self, block: str) -> None:
        self.assertIn("enabled = true", block)
        self.assertIn("allow_any_on_localhost = false", block)
        self.assertIn("allow_any_on_loopback  = false", block)
        [literal] = re.findall(r"allowed_uris\s*=\s*\[[^\]]+\]", block)
        allowed = tomllib.loads(literal)["allowed_uris"]
        per_connector = "https://chatgpt.com/connector/oauth/*"
        self.assertEqual(
            allowed,
            [
                "https://claude.ai/api/mcp/auth_callback",
                "https://chatgpt.com/connector_platform_oauth_redirect",
                per_connector,
            ],
        )
        self.assertEqual([uri for uri in allowed if "*" in uri], [per_connector])

    def test_managed_oauth_applies_only_to_the_mcp_connections(self):
        source = (ROOT / "infra/access.tf").read_text()
        self.assertIn('oauth_configuration = each.key == "personal-mcp" ? {', source)
        block = source.split('oauth_configuration = each.key == "personal-mcp" ? {', 1)[1].split("} : null", 1)[0]
        self.assert_hosted_callbacks(block)
        self.assertEqual(
            tomllib.loads((ROOT / "personal-mcp/wrangler.toml").read_text())["vars"]["EVENTS_FROZEN"], "true"
        )
        # The owner applications' personal-mcp branch and the operations connections are the only Managed OAuth.
        self.assertEqual(source.count("oauth_configuration"), 2)

    def test_operations_connections_are_hosts_of_the_mcp_zone_admitting_hosted_callbacks(self):
        """The agent's and the owner's operations connections: whole hosts beside mcp.<zone>, each its own application
        (and audience) with the shared GitHub owner policy (plus the operations service token on personal-mcp-ops only),
        Managed OAuth with the same grant and hosted redirect allowlist as the private MCP."""
        source = (ROOT / "infra/access.tf").read_text()
        apps = re.search(r"^  personal_mcp_ops_apps = \{\n(.*?)^  \}\n", source, re.DOTALL | re.MULTILINE).group(1)
        rows = re.findall(
            r'^    "([^"]+)"\s*= \{ name = "[^"]+", domain = "([^"]+)", session = "([^"]+)" \}$', apps, re.MULTILINE
        )
        # The service catalog's region, from personal-mcp/app.toml's two [[access]] rules of kind "connection".
        self.assertIn("    # BEGIN service-catalog connections\n", apps)
        own = re.search(r'"personal-mcp"\s*= \{ name = "Personal MCP", domain = "mcp\.([^"]+)"', source).group(1)
        self.assertEqual(
            rows,
            [
                ("personal-mcp-ops", f"mcp-ops.{own}", "24h"),
                ("personal-mcp-ops-owner", f"mcp-owner.{own}", "24h"),
            ],
        )
        # The private MCP's zone, and each host is a Custom Domain of the Worker that the connection's vars name.
        zone = re.search(
            r'^\s*platform_zone\s*= "([^"]+)"$', (ROOT / "infra/platform-identity.tf").read_text(), re.MULTILINE
        )
        self.assertEqual(own, zone.group(1))
        config = tomllib.loads((ROOT / "personal-mcp/wrangler.toml").read_text())
        self.assertEqual(
            [route["pattern"] for route in config["routes"]], [f"mcp.{own}", f"mcp-ops.{own}", f"mcp-owner.{own}"]
        )
        self.assertEqual(
            (config["vars"]["OPS_HOST"], config["vars"]["OPS_OWNER_HOST"]), (f"mcp-ops.{own}", f"mcp-owner.{own}")
        )
        application = re.search(
            r'resource "cloudflare_zero_trust_access_application" "personal_mcp_ops" \{(.*?)^\}',
            source,
            re.DOTALL | re.MULTILINE,
        ).group(1)
        self.assertIn("for_each = local.personal_mcp_ops_apps", application)
        self.assertIn('destinations               = [{ type = "public", uri = each.value.domain }]', application)
        self.assertIn("session_duration           = each.value.session", application)
        block = application.split("oauth_configuration = {", 1)[1].split("\n  }\n", 1)[0]
        self.assert_hosted_callbacks(block)
        self.assertIn('access_token_lifetime = "2h"', block)
        # A year: the owner's scheduled reads and rounds connect through hosted OAuth, which cannot sign in again
        # unattended. The private MCP's grant is the same.
        self.assertIn('session_duration = "8760h"', block)
        private = re.search(
            r'oauth_configuration = each\.key == "personal-mcp" \? \{(.*?)\n  \} : null', source, re.DOTALL
        )
        self.assertIn('access_token_lifetime = "2h"', private.group(1))
        self.assertIn('session_duration = "8760h"', private.group(1))
        self.assertEqual(re.findall(r"policy\.(\w+)\.id", application), ["github_owner", "personal_mcp_ops"])
        self.assertIn("allowed_idps               = [local.github_idp]", application)
        self.assertIn("prevent_destroy = true", application)
