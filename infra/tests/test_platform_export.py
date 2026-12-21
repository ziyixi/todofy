"""Only authenticated HPKE ciphertext and a fixed, managed tunnel query leave the runner."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "scripts"))
import platform_export


def _hpke_bin() -> str:
    binary = os.environ.get("HPKE_TOOL_BIN", "")
    if not binary:
        raise AssertionError("HPKE_TOOL_BIN must be set by Bazel test target")
    return binary


class EncryptedBootstrap(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.root.chmod(0o700)
        self.hpke = _hpke_bin()
        self.key, self.pub = self.root / "owner.priv.pem", self.root / "owner.pub.pem"
        result = subprocess.run(
            [self.hpke, "keygen", "--pub", str(self.pub), "--priv", str(self.key)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.fingerprint = result.stdout.strip().removeprefix("fingerprint=")
        self.assertEqual(len(self.fingerprint), 64)
        self.value = {
            "client_id": "synthetic-id-" + "a" * 32,
            "client_secret": "synthetic-secret-" + "b" * 32,
            "tunnel_id": "00000000-0000-4000-8000-000000000000",
        }
        self.connector = "syntheticconnector" + "c" * 64
        self.session = SimpleNamespace(
            work=self.root, values={"account_id": "account"}, tofu=SimpleNamespace(binary="tofu", env={})
        )
        self.env = {
            "VPS_BOOTSTRAP_CERT": self.pub.read_text(),
            "VPS_BOOTSTRAP_CERT_SHA256": self.fingerprint,
            "RUNNER_TEMP": str(self.root),
            "HPKE_TOOL_BIN": self.hpke,
        }

    def export(self, output_name="platform_bootstrap"):
        run = platform_export.subprocess.run

        def execute(args, **kwargs):
            if args[0] == "tofu":
                return subprocess.CompletedProcess(args, 0, json.dumps(self.value).encode(), b"")
            return run(args, **kwargs)

        self.paths = []

        def fetch(path):
            self.paths.append(path)
            return self.connector

        with patch.object(platform_export.subprocess, "run", execute):
            platform_export.encrypted_export(self.session, self.env, fetch, self.root, output_name=output_name)

    def decrypt(self, target: Path) -> dict:
        decrypted = subprocess.run(
            [self.hpke, "decrypt", "--priv", str(self.key), "--in", str(target)],
            capture_output=True,
            check=False,
        )
        self.assertEqual(decrypted.returncode, 0, decrypted.stderr)
        return json.loads(decrypted.stdout)

    def test_a_recipient_with_another_fingerprint_is_refused_before_anything_is_read(self):
        cli_fp = subprocess.run(
            [self.hpke, "fingerprint", "--pub", str(self.pub)],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        self.assertEqual(cli_fp, self.fingerprint)
        coloned = ":".join(cli_fp[i : i + 2].upper() for i in range(0, len(cli_fp), 2))
        self.assertIsNone(platform_export.recipient_problem(self.env))
        for expected in (cli_fp, coloned):
            with self.subTest(expected=expected):
                self.assertIsNone(
                    platform_export.recipient_problem({**self.env, "VPS_BOOTSTRAP_CERT_SHA256": expected})
                )
        self.env["VPS_BOOTSTRAP_CERT_SHA256"] = "0" * 64
        self.assertEqual(platform_export.recipient_problem(self.env), "PLATFORM_EXPORT_RECIPIENT_MISMATCH")
        with (
            patch.object(platform_export.subprocess, "run") as run,
            self.assertRaisesRegex(platform_export.ExportFailed, "^PLATFORM_EXPORT_RECIPIENT_MISMATCH$"),
        ):
            platform_export.encrypted_export(
                self.session, self.env, lambda _: self.fail("unexpected request"), self.root
            )
        run.assert_not_called()
        self.assertEqual(list(self.root.glob("*.hpke")), [])

    def test_an_export_without_an_expected_fingerprint_is_refused_before_anything_is_read(self):
        for expected in ("", "   ", None):
            with self.subTest(expected=expected):
                env = {**self.env, "VPS_BOOTSTRAP_CERT_SHA256": expected or ""}
                if expected is None:
                    del env["VPS_BOOTSTRAP_CERT_SHA256"]
                self.assertEqual(platform_export.recipient_problem(env), "PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED")
                with (
                    patch.object(platform_export.subprocess, "run") as run,
                    self.assertRaisesRegex(platform_export.ExportFailed, "^PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED$"),
                ):
                    platform_export.encrypted_export(
                        self.session, env, lambda _: self.fail("unexpected request"), self.root
                    )
                run.assert_not_called()
        self.assertEqual(list(self.root.glob("*.hpke")), [])
        # No export requested (no flag, or the flag "false", and no recipient): nothing to check.
        for flag in (None, "", "false"):
            with self.subTest(flag=flag):
                env = {} if flag is None else {"INFRA_EXPORT_HANDOFF": flag}
                self.assertIsNone(platform_export.recipient_problem(env))
                self.assertIsNone(
                    platform_export.recipient_problem({**env, "VPS_BOOTSTRAP_CERT_SHA256": self.fingerprint})
                )

    def test_an_export_asked_for_without_a_recipient_key_is_refused(self):
        """export_handoff while the production variable is empty (as after a fresh rebuild) is refused, not skipped;
        any flag but empty or "false" asks for an export."""
        for flag in ("true", "True", "yes"):
            for recipient in (None, "", "  \n"):
                with self.subTest(flag=flag, recipient=recipient):
                    env = {"INFRA_EXPORT_HANDOFF": flag}
                    if recipient is not None:
                        env["VPS_BOOTSTRAP_CERT"] = recipient
                    self.assertEqual(
                        platform_export.recipient_problem(env), "PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED"
                    )
                    env["VPS_BOOTSTRAP_CERT_SHA256"] = self.fingerprint
                    self.assertEqual(platform_export.recipient_problem(env), "PLATFORM_EXPORT_RECIPIENT_MISSING")
        # The flag with the expected key and fingerprint passes, as the workflow sends them.
        self.assertIsNone(platform_export.recipient_problem({**self.env, "INFRA_EXPORT_HANDOFF": "true"}))

    def test_a_key_made_only_in_pipes_receives_and_opens_the_export(self):
        """The owner's flow: keygen --priv - and public --priv - keep the private key off disk; decrypt reads it on
        stdin. The fingerprint public prints is the one the export checks."""
        keygen = subprocess.run([self.hpke, "keygen", "--priv", "-"], capture_output=True, check=False)
        self.assertEqual(keygen.returncode, 0, keygen.stderr)
        private_pem = keygen.stdout
        self.assertIn(b"PRIVATE KEY", private_pem)
        public = subprocess.run(
            [self.hpke, "public", "--priv", "-"], input=private_pem, capture_output=True, check=False
        )
        self.assertEqual(public.returncode, 0, public.stderr)
        self.assertNotIn(b"PRIVATE KEY", public.stdout + public.stderr)
        self.assertEqual(public.stderr, keygen.stderr)
        fingerprint = public.stderr.decode().strip().removeprefix("fingerprint=")
        self.assertEqual(platform_export.recipient_fingerprint(public.stdout.decode()), fingerprint)
        self.env.update({"VPS_BOOTSTRAP_CERT": public.stdout.decode(), "VPS_BOOTSTRAP_CERT_SHA256": fingerprint})
        self.export()
        decrypted = subprocess.run(
            [self.hpke, "decrypt", "--priv", "/dev/stdin", "--in", str(self.root / "platform-bootstrap.hpke")],
            input=private_pem,
            capture_output=True,
            check=False,
        )
        self.assertEqual(decrypted.returncode, 0, decrypted.stderr)
        self.assertEqual(json.loads(decrypted.stdout), {**self.value, "connector_token": self.connector, "version": 1})

    def test_legacy_rsa_certificate_is_refused_fail_closed(self):
        legacy = {
            **self.env,
            "VPS_BOOTSTRAP_CERT": "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
        }
        with (
            patch.object(platform_export.subprocess, "run") as run,
            self.assertRaisesRegex(platform_export.ExportFailed, "^Invalid bootstrap recipient$"),
        ):
            platform_export.encrypted_export(self.session, legacy, lambda _: self.fail("unexpected"), self.root)
        run.assert_not_called()

    def test_machine_identity_handoff_has_only_its_token_and_app_identity(self):
        """Each machine identity's handoff carries only its token and the Access application that admits it."""
        for output_name, artifact in (
            ("codex_gateway_bootstrap", "codex-gateway-bootstrap.hpke"),
            ("k3s_api_bootstrap", "k3s-api-bootstrap.hpke"),
            ("kv_store_bootstrap", "kv-store-bootstrap.hpke"),
            ("personal_mcp_automation_bootstrap", "personal-mcp-automation-bootstrap.hpke"),
            ("personal_mcp_ops_bootstrap", "personal-mcp-ops-bootstrap.hpke"),
            ("platform_ops_bootstrap", "platform-ops-bootstrap.hpke"),
            ("tasks_mac_bootstrap", "tasks-mac-bootstrap.hpke"),
        ):
            with self.subTest(output=output_name):
                self.value = {
                    "client_id": "synthetic-id-" + "d" * 32,
                    "client_secret": "synthetic-secret-" + "e" * 32,
                    "app_id": "00000000-0000-4000-8000-000000000000",
                    "audience": "f" * 64,
                }
                self.export(output_name)
                self.assertEqual(self.paths, [])
                target = self.root / artifact
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                raw = target.read_bytes()
                self.assertTrue(raw.startswith(platform_export.ENVELOPE_MAGIC))
                self.assertNotIn(self.value["client_secret"].encode(), raw)
                self.assertEqual(self.decrypt(target), {**self.value, "version": 1})

    def test_machine_identity_handoff_requires_its_audience(self):
        self.value = {
            "client_id": "synthetic-id-" + "d" * 32,
            "client_secret": "synthetic-secret-" + "e" * 32,
            "app_id": "00000000-0000-4000-8000-000000000000",
            "audience": "not-an-audience",
        }
        for output_name, artifact in (
            ("k3s_api_bootstrap", "k3s-api-bootstrap.hpke"),
            ("personal_mcp_automation_bootstrap", "personal-mcp-automation-bootstrap.hpke"),
            ("personal_mcp_ops_bootstrap", "personal-mcp-ops-bootstrap.hpke"),
            ("platform_ops_bootstrap", "platform-ops-bootstrap.hpke"),
            ("tasks_mac_bootstrap", "tasks-mac-bootstrap.hpke"),
        ):
            with self.subTest(output=output_name):
                with self.assertRaisesRegex(platform_export.ExportFailed, "^Invalid bootstrap output$"):
                    self.export(output_name)
                self.assertFalse((self.root / artifact).exists())

    def test_unknown_output_is_refused_before_any_read(self):
        with (
            patch.object(platform_export.subprocess, "run") as run,
            self.assertRaisesRegex(platform_export.ExportFailed, "^Invalid bootstrap output selection$"),
        ):
            platform_export.encrypted_export(
                self.session, self.env, lambda _: self.fail("unexpected request"), self.root, output_name="access_aud"
            )
        run.assert_not_called()

    def test_real_envelope_decrypts_only_with_the_owner_key(self):
        self.export()
        target = self.root / "platform-bootstrap.hpke"
        ciphertext = target.read_bytes()
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(self.value["client_secret"].encode(), ciphertext)
        self.assertNotIn(self.connector.encode(), ciphertext)
        self.assertEqual(self.paths, ["/accounts/account/cfd_tunnel/" + self.value["tunnel_id"] + "/token"])
        self.assertEqual(self.decrypt(target), {**self.value, "connector_token": self.connector, "version": 1})
        other_priv, other_pub = self.root / "other.priv.pem", self.root / "other.pub.pem"
        subprocess.run([self.hpke, "keygen", "--pub", str(other_pub), "--priv", str(other_priv)], check=True)
        wrong = subprocess.run(
            [self.hpke, "decrypt", "--priv", str(other_priv), "--in", str(target)],
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(wrong.returncode, 0)

    def test_disabled_export_performs_no_credential_query(self):
        with patch.object(platform_export.subprocess, "run") as run:
            platform_export.encrypted_export(self.session, {}, lambda _: self.fail("unexpected request"), self.root)
        run.assert_not_called()

    def test_invalid_provider_credentials_never_create_an_artifact(self):
        self.value["client_secret"] = "invalid\nsecret"
        with self.assertRaisesRegex(platform_export.ExportFailed, "^Invalid bootstrap output$"):
            self.export()
        self.assertFalse((self.root / "platform-bootstrap.hpke").exists())
        self.assertEqual(self.paths, [])

    def test_platform_services_handoff_exports_only_tunnel_id_and_connector_token(self):
        self.value = {"tunnel_id": "00000000-0000-4000-8000-000000000001"}
        self.export("platform_services_bootstrap")
        target = self.root / "platform-services-bootstrap.hpke"
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        raw = target.read_bytes()
        self.assertTrue(raw.startswith(platform_export.ENVELOPE_MAGIC))
        self.assertNotIn(self.connector.encode(), raw)
        self.assertEqual(self.paths, ["/accounts/account/cfd_tunnel/" + self.value["tunnel_id"] + "/token"])
        self.assertEqual(
            self.decrypt(target),
            {"tunnel_id": self.value["tunnel_id"], "connector_token": self.connector, "version": 1},
        )

    def test_export_does_not_overwrite_an_existing_handoff(self):
        self.export()
        first = (self.root / "platform-bootstrap.hpke").read_bytes()
        with self.assertRaises(FileExistsError):
            self.export()
        self.assertEqual((self.root / "platform-bootstrap.hpke").read_bytes(), first)
