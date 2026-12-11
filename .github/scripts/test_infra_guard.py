"""Tests for infra_guard.py on synthetic configurations: python3 -m unittest discover -s .github/scripts

Each case is a way to slip something past a line-regex guard (bare block labels, a .tofu file, a nested
data source, a borrowed prevent_destroy, an unencrypted backend, a plan file under an unusual name). The
guard must report every one. No OpenTofu, no network, any python3 (3.9+).
"""

import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

import infra_guard

BASE = {
    "versions.tf": """
        terraform {
          required_providers {
            cloudflare = { source = "cloudflare/cloudflare", version = "5.25.0" }
          }
        }
    """,
    "storage.tf": """
        # A comment with resource "terraform_data" "x" { provisioner "local-exec" {} } in it is fine.
        resource "cloudflare_r2_bucket" "app" {
          name = "x-${var.y}-\\"quoted\\" {"
          lifecycle {
            prevent_destroy = true
          }
        }
        resource cloudflare_d1_database app {
          name = <<-EOT
            resource "terraform_data" "in_a_heredoc" {}
          EOT
          lifecycle { prevent_destroy = true }
        }
    """,
}
TERRAFORM_DATA = """
    resource terraform_data run {
      provisioner local-exec {
        command = "echo hi"
      }
      lifecycle { prevent_destroy = true }
    }
"""
OUTSIDE_RECORD = """
    resource "cloudflare_dns_record" "outside" {
      name = "outside"
    }
"""


def run(extra=None, drop=()):
    files = {name: text for name, text in BASE.items() if name not in drop}
    files.update(extra or {})
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for name, text in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(textwrap.dedent(text))
        return infra_guard.check(root)


class Guard(unittest.TestCase):
    def assert_flags(self, extra, needle, drop=()):
        problems = run(extra, drop)
        self.assertTrue(any(needle in problem for problem in problems), problems)

    def test_the_base_fixture_passes(self):
        self.assertEqual(run(), [])

    def test_bazel_metadata_is_not_an_opentofu_input(self):
        for name in ("BUILD.bazel", "scripts/BUILD.bazel", "tests/BUILD.bazel", "scripts/support/BUILD.bazel"):
            with self.subTest(name=name):
                self.assertEqual(run({name: 'filegroup(name = "config", srcs = ["versions.tf"])\n'}), [])
        for name in ("values.bazel", "scripts/values.bazel", "tests/BUILD.bazel.bak"):
            with self.subTest(name=name):
                self.assert_flags({name: "sensitive values\n"}, "not a file kind")

    def test_bare_labels_are_read_like_quoted_ones(self):
        self.assert_flags({"extra.tf": TERRAFORM_DATA}, "resource type outside the monorepo boundary")
        self.assert_flags({"extra.tf": TERRAFORM_DATA}, "nested provisioner block")
        self.assert_flags({"extra.tf": TERRAFORM_DATA.replace("run {", '"run" {')}, "nested provisioner block")

    def test_an_out_of_scope_resource_without_prevent_destroy(self):
        self.assert_flags({"extra.tf": OUTSIDE_RECORD}, "resource type outside the monorepo boundary")
        self.assert_flags(
            {"extra.tf": OUTSIDE_RECORD.replace('"cloudflare_dns_record" "outside"', "cloudflare_dns_record outside")},
            "without its own lifecycle",
        )

    def test_prevent_destroy_cannot_be_borrowed(self):
        borrowed = """
            resource "cloudflare_r2_bucket" "two" {
              name        = "two"
              description = "prevent_destroy = true"
              lifecycle {
                prevent_destroy = false
              }
            }
        """
        self.assert_flags({"extra.tf": borrowed}, "without its own lifecycle")

    def test_other_config_file_kinds(self):
        for name in ("extra.tofu", "extra.tf.json", "extra.tofu.json"):
            with self.subTest(name=name):
                self.assert_flags({name: TERRAFORM_DATA}, "OpenTofu would load this file")

    def test_data_sources_modules_and_checks(self):
        cases = {
            'data "http" "x" { url = "https://example.invalid" }': "top-level block data",
            "data external x { program = [] }": "top-level block data",
            'module "m" { source = "./m" }': "top-level block module",
            'check "c" {\n  data "http" "x" { url = "u" }\n}': "nested data block",
            'ephemeral "x" "y" {}': "top-level block ephemeral",
            "removed {\n  from = a.b\n}": "top-level block removed",
            'provider "null" {}': "only the cloudflare provider",
        }
        for text, needle in cases.items():
            with self.subTest(text=text.split("{")[0]):
                self.assert_flags({"extra.tf": text + "\n"}, needle)

    def test_outputs_never_read_a_variable(self):
        """A personal value (the policies' emails) must never become an output, plainly or inside a template."""
        for value in (
            "var.access_owner_emails",
            '"${var.account_id}/x"',
            'join(",", var.access_owner_emails)',
            "<<-EOT\n    ${var.account_id}\n  EOT",
        ):
            with self.subTest(value=value.split("\n")[0]):
                self.assert_flags(
                    {"outputs.tf": f'output "x" {{\n  value = {value}\n}}\n'}, "an output reads a variable"
                )
        self.assertEqual(run({"outputs.tf": 'output "x" {\n  value = cloudflare_r2_bucket.app.name\n}\n'}), [])

    def test_a_moved_block_never_renames_a_frozen_address(self):
        """A rename plus an attribute change would write to the frozen backup app under another address."""
        frozen = "cloudflare_zero_trust_access_application.mail_hero_backup"
        for text in (
            f"moved {{\n  from = {frozen}\n  to   = cloudflare_zero_trust_access_application.backup\n}}\n",
            f'moved {{\n  from = cloudflare_zero_trust_access_application.x\n  to   = {frozen}["k"]\n}}\n',
        ):
            with self.subTest(text=text.split("\n")[1]):
                self.assert_flags({"moved.tf": text}, "a moved block names a FROZEN address")
        ordinary = "moved {\n  from = cloudflare_r2_bucket.old\n  to   = cloudflare_r2_bucket.app\n}\n"
        self.assertEqual(run({"moved.tf": ordinary}), [])
        counted = f"moved {{\n  from = {frozen}\n  to = {frozen}[0]\n}}\n"
        self.assertEqual(run({"moved.tf": counted}), [])
        self.assert_flags({"moved.tf": counted.replace("[0]", "[1]")}, "a moved block names a FROZEN address")

    def test_a_move_out_of_prevent_destroy_is_only_a_listed_retirement(self):
        """A moved block to an address no resource declares deletes the object at the next apply, past its
        prevent_destroy: only the exact RETIRED pairs may do that; a move to a declared resource stays ordinary."""
        source, target = 'cloudflare_d1_database.app["old"]', "cloudflare_d1_database.retired_old"
        listed = f"moved {{\n  from = {source}\n  to   = {target}\n}}\n"
        self.assert_flags({"retired.tf": listed}, "a moved block's target is not declared")
        with mock.patch.dict(infra_guard.RETIRED, {source: target}):
            self.assertEqual(run({"retired.tf": listed}), [])
        for text in (
            'moved {\n  from = cloudflare_r2_bucket.app["old"]\n  to   = cloudflare_r2_bucket.gone\n}\n',
            f"moved {{\n  from = {source}\n  to   = {target}_2\n}}\n",
            f"moved {{\n  from = {target}\n  to   = cloudflare_r2_bucket.gone\n}}\n",
        ):
            with self.subTest(text=text):
                self.assert_flags({"retired.tf": text}, "a moved block's target is not declared")
        ordinary = 'moved {\n  from = cloudflare_r2_bucket.app["old"]\n  to   = cloudflare_d1_database.app\n}\n'
        self.assertEqual(run({"moved.tf": ordinary}), [])

    def test_a_retired_access_policy_keeps_its_address(self):
        """An application's state records its dependency on its policies under their addresses, and a move does not
        rewrite it: a policy moved out of the configuration could be deleted before or alongside the application that
        still uses it, which Cloudflare refuses, leaving "Infra apply" half done. So no RETIRED pair moves a policy, and
        the guard refuses such a move even when it is listed; a rename to a declared policy stays ordinary."""
        self.assertEqual(
            [source for source in infra_guard.RETIRED if source.startswith(f"{infra_guard.ACCESS_POLICY}.")], []
        )
        source = 'cloudflare_zero_trust_access_policy.old["old"]'
        target = "cloudflare_zero_trust_access_policy.retired_old"
        moved = f"moved {{\n  from = {source}\n  to   = {target}\n}}\n"
        with mock.patch.dict(infra_guard.RETIRED, {source: target}):
            self.assert_flags({"retired.tf": moved}, "a retired Access policy is moved")
        declared = (
            'resource "cloudflare_zero_trust_access_policy" "owner" {\n  lifecycle { prevent_destroy = true }\n}\n'
        )
        renamed = (
            "moved {\n  from = cloudflare_zero_trust_access_policy.old\n"
            "  to   = cloudflare_zero_trust_access_policy.owner\n}\n"
        )
        self.assertEqual(run({"access.tf": declared, "moved.tf": renamed}), [])
        self.assert_flags({"moved.tf": renamed}, "a retired Access policy is moved")

    def test_dynamic_provisioner(self):
        dynamic = """
            resource "cloudflare_r2_bucket" "d" {
              dynamic "provisioner" {
                for_each = []
                content {}
              }
              lifecycle { prevent_destroy = true }
            }
        """
        self.assert_flags({"extra.tf": dynamic}, "nested provisioner block")

    def test_unreadable_text_fails_closed(self):
        self.assert_flags({"extra.tf": 'resource "cloudflare_r2_bucket" "x" {\n  name = "x"\n'}, "cannot be read")
        self.assert_flags({"extra.tf": 'resource "cloudflare_r2_bucket" "x" {\n  name = "x\n}\n'}, "cannot be read")

    def test_state_plans_and_logs_of_any_name(self):
        for name in (
            "tfplan",
            "plan.out",
            "plan",
            "plan.log",
            "terraform.tfstate",
            "x.tfplan",
            "local.tfvars",
            "override.tofu",
            "notes.txt",
        ):
            with self.subTest(name=name):
                self.assert_flags({name: "x\n"}, f"{name}: not a file kind")

    def test_a_backend_needs_enforced_state_and_plan_encryption(self):
        backend = 'terraform {\n  backend "s3" {\n    bucket = "infra-state"\n  }\n}\n'
        variable = 'variable "state_passphrase" {\n  type      = string\n  sensitive = true\n}\n'
        encryption = textwrap.dedent("""
            terraform {
              encryption {
                key_provider "pbkdf2" "state" {
                  passphrase = var.state_passphrase
                }
                method "aes_gcm" "state" {
                  keys = key_provider.pbkdf2.state
                }
                state {
                  method   = method.aes_gcm.state
                  enforced = true
                }
                plan {
                  method   = method.aes_gcm.state
                  enforced = PLAN
                }
              }
            }
        """)
        # A backend in any file, without encryption.
        self.assert_flags({"backend.tf": backend}, "without one encryption block")
        self.assert_flags({"backend.tf": backend}, "sensitive state_passphrase")
        self.assert_flags({"backend.tf": backend.replace('backend "s3" {', "cloud {")}, "without one encryption block")
        # Plan encryption not enforced.
        self.assert_flags(
            {"backend.tf": backend, "enc.tf": encryption.replace("PLAN", "false"), "var.tf": variable},
            "without one encryption block",
        )
        # A passphrase variable that is not sensitive.
        self.assert_flags(
            {
                "backend.tf": backend,
                "enc.tf": encryption.replace("PLAN", "true"),
                "var.tf": variable.replace("true", "false"),
            },
            "sensitive state_passphrase",
        )
        # The complete pair passes.
        complete = encryption.replace("PLAN", "true")
        self.assertEqual(run({"backend.tf": backend, "enc.tf": complete, "var.tf": variable}), [])
        # A fallback (reads or migrates unencrypted state), the unencrypted method, a literal or other passphrase.
        fallback = complete.replace(
            "  state {\n", "  state {\n    fallback {\n      method = method.unencrypted.off\n    }\n", 1
        )
        unencrypted = complete.replace(
            'method "aes_gcm" "state" {', 'method "unencrypted" "off" {}\n    method "aes_gcm" "state" {'
        )
        bare = complete.replace(
            'method "aes_gcm" "state" {', 'method unencrypted off {}\n    method "aes_gcm" "state" {'
        )
        literal = complete.replace("passphrase = var.state_passphrase", 'passphrase = "a-committed-passphrase"')
        other = complete.replace("passphrase = var.state_passphrase", "passphrase = var.other")
        cases = {
            "fallback": (fallback, "has a fallback"),
            "unencrypted method": (unencrypted, "unencrypted method"),
            "bare-label unencrypted method": (bare, "unencrypted method"),
            "literal passphrase": (literal, "not exactly var.state_passphrase"),
            "another variable": (other, "not exactly var.state_passphrase"),
        }
        for name, (text, needle) in cases.items():
            with self.subTest(case=name):
                self.assertNotEqual(text, complete)
                self.assert_flags({"backend.tf": backend, "enc.tf": text, "var.tf": variable}, needle)


class TheRealConfiguration(unittest.TestCase):
    def test_infra_is_within_the_boundary(self):
        self.assertEqual(infra_guard.check(Path(__file__).absolute().parents[2] / "infra"), [])


if __name__ == "__main__":
    unittest.main()
