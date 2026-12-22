"""Which drift the reconcile repairs unattended, and where it may run; all fixtures are synthetic."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "scripts"))
import reconcile_policy


class Classification(unittest.TestCase):
    def test_k3s_api_dns_repair_keeps_the_exact_declared_name_and_tunnel(self):
        plan = self.dns()
        record = plan["resource_changes"][0]
        record["address"] = 'cloudflare_dns_record.platform["k3s-api"]'
        for side in ("before", "after"):
            record["change"][side]["name"] = "k3s-api.example.invalid"
        self.assertEqual(reconcile_policy.manual_reasons(plan, "k3s-api.example.invalid"), [])
        self.assertTrue(reconcile_policy.manual_reasons(plan, "other.example.invalid"))
        record["change"]["after"]["content"] = "foreign.example.invalid"
        self.assertEqual(
            reconcile_policy.manual_reasons(plan, "k3s-api.example.invalid")[0]["reason"],
            "DNS_TARGET_UNSAFE",
        )

    def test_a_tunnel_route_is_never_repaired_here(self):
        """Infra auto apply converges the routes from the committed configuration; the routine repair knows only DNS."""
        for tunnel in ("platform", "platform_services"):
            plan = self.dns()
            plan["resource_changes"][0]["address"] = f"cloudflare_zero_trust_tunnel_cloudflared_config.{tunnel}"
            with self.subTest(tunnel=tunnel):
                self.assertEqual(
                    reconcile_policy.manual_reasons(plan)[0]["reason"], "SENSITIVE_OR_UNSUPPORTED_RESOURCE"
                )

    def dns(self):
        tunnel = "a" * 8 + "-" + "b" * 4 + "-" + "c" * 4 + "-" + "d" * 4 + "-" + "e" * 12
        before = {
            "id": "record",
            "zone_id": "zone",
            "name": "runtime.example.invalid",
            "type": "CNAME",
            "content": "wrong.example.invalid",
            "proxied": True,
            "ttl": 1,
        }
        after = {**before, "content": tunnel + ".cfargotunnel.com"}
        return {
            "resource_changes": [
                {
                    "address": reconcile_policy.DNS,
                    "type": "cloudflare_dns_record",
                    "mode": "managed",
                    "change": {
                        "actions": ["update"],
                        "before": before,
                        "after": after,
                        "after_unknown": {"modified_on": True},
                    },
                }
            ],
            "planned_values": {
                "root_module": {
                    "resources": [
                        {
                            "address": "cloudflare_zero_trust_tunnel_cloudflared.platform_services",
                            "values": {"id": tunnel},
                        }
                    ]
                }
            },
        }

    def test_only_owned_tunnel_dns_target_is_automatic(self):
        plan = self.dns()
        self.assertEqual(reconcile_policy.manual_reasons(plan), [])
        plan["resource_changes"][0]["change"]["after"]["content"] = "foreign.example.invalid"
        self.assertEqual(reconcile_policy.manual_reasons(plan)[0]["reason"], "DNS_TARGET_UNSAFE")

    def test_dns_identity_create_auth_and_unknown_require_review(self):
        for field, value in (("id", "new-record"), ("zone_id", "another-zone"), ("proxied", False)):
            with self.subTest(field=field):
                plan = self.dns()
                plan["resource_changes"][0]["change"]["after"][field] = value
                self.assertTrue(reconcile_policy.manual_reasons(plan))
        plan = self.dns()
        plan["resource_changes"][0]["change"]["after_unknown"]["content"] = True
        self.assertEqual(reconcile_policy.manual_reasons(plan)[0]["reason"], "UNKNOWN_OR_ADOPTION")
        plan = self.dns()
        plan["resource_changes"][0]["change"]["actions"] = ["create"]
        self.assertTrue(reconcile_policy.manual_reasons(plan))

    def test_sensitive_policy_is_never_automatic(self):
        plan = self.dns()
        plan["resource_changes"][0]["address"] = "cloudflare_zero_trust_access_policy.owner"
        self.assertEqual(reconcile_policy.manual_reasons(plan)[0]["reason"], "SENSITIVE_OR_UNSUPPORTED_RESOURCE")

    def test_nested_known_false_fields_do_not_block_safe_repair(self):
        self.assertFalse(
            reconcile_policy._unknown_required({"config": {"ingress": [{"hostname": False}]}, "version": True})
        )
        self.assertTrue(reconcile_policy._unknown_required({"config": {"ingress": [{"hostname": True}]}}))


class Context(unittest.TestCase):
    def env(self):
        return {
            "GITHUB_ACTIONS": "true",
            "GITHUB_WORKFLOW": "Personal cloud reconcile",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "workflow_dispatch",
        }

    def test_only_main_reconcile_actions_context(self):
        self.assertIsNone(reconcile_policy.context_problem(self.env()))
        for key, value in (
            ("GITHUB_WORKFLOW", "other"),
            ("GITHUB_REF", "refs/heads/other"),
            ("GITHUB_EVENT_NAME", "pull_request"),
            ("GITHUB_ACTIONS", "false"),
        ):
            self.assertIsNotNone(reconcile_policy.context_problem({**self.env(), key: value}))

    def test_workflow_run_requires_original_ci_green_same_repo_and_sha(self):
        with tempfile.TemporaryDirectory() as directory:
            event = Path(directory) / "event.json"
            run = {
                "name": "CI and deploy",
                "conclusion": "success",
                "head_branch": "main",
                "head_sha": "a" * 40,
                "head_repository": {"full_name": "owner/cloud"},
            }
            env = {
                **self.env(),
                "GITHUB_EVENT_NAME": "workflow_run",
                "GITHUB_EVENT_PATH": str(event),
                "GITHUB_SHA": "a" * 40,
                "GITHUB_REPOSITORY": "owner/cloud",
            }
            event.write_text(json.dumps({"workflow_run": run}))
            self.assertIsNone(reconcile_policy.context_problem(env))
            for key, value in (
                ("name", "CI"),
                ("conclusion", "failure"),
                ("head_sha", "b" * 40),
                ("head_repository", {"full_name": "fork/cloud"}),
            ):
                event.write_text(json.dumps({"workflow_run": {**run, key: value}}))
                self.assertEqual(reconcile_policy.context_problem(env), "RECONCILE_SOURCE_UNVERIFIED")

    def test_workflow_run_accepts_a_green_private_lane_run_on_the_same_main_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            event = Path(directory) / "event.json"
            run = {
                "name": "Private lane",
                "conclusion": "success",
                "head_branch": "main",
                "head_sha": "a" * 40,
                "head_repository": {"full_name": "owner/cloud"},
            }
            env = {
                **self.env(),
                "GITHUB_EVENT_NAME": "workflow_run",
                "GITHUB_EVENT_PATH": str(event),
                "GITHUB_SHA": "c" * 40,
                "INFRA_RECONCILE_SOURCE_SHA": "a" * 40,
                "GITHUB_REPOSITORY": "owner/cloud",
            }
            event.write_text(json.dumps({"workflow_run": run}))
            self.assertIsNone(reconcile_policy.context_problem(env))
            for key, value in (
                ("name", "Private lane shadow"),
                ("conclusion", "failure"),
                ("conclusion", "cancelled"),
                ("head_branch", "other"),
                ("head_sha", "b" * 40),
                ("head_repository", {"full_name": "fork/cloud"}),
            ):
                event.write_text(json.dumps({"workflow_run": {**run, key: value}}))
                self.assertEqual(reconcile_policy.context_problem(env), "RECONCILE_SOURCE_UNVERIFIED")


if __name__ == "__main__":
    unittest.main()
