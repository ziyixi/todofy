"""The host converge agent's part of the bootstrap bundle (contracts/host-converge-v1): the trust policies, the
sequence, the arm baseline and the bundle's files. Synthetic inputs only; never touches a host."""

import hashlib
import json
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))

import binaries
import bundle_agent
import cluster
import node_address
import observer_policy
import prepare

import config

ROOT = Path(__file__).absolute().parents[3]
FIXTURES = ROOT / "contracts/host-converge-v1/fixtures"
UNITS = ROOT / "tools/vps-bootstrap/host-agent/units"
SHA = "a" * 40
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
# The fixtures' synthetic repository.
EXAMPLE = {"repository": "example-owner/example-repo", "repository_id": "123456789", "epoch": 1}


def fixture(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def repository() -> str:
    """The repository the bundle's profile names (config/cloud.toml)."""
    return tomllib.loads((ROOT / "config/cloud.toml").read_text())["repository"]


def sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


class PolicyTests(unittest.TestCase):
    def test_the_renderer_writes_the_contracts_policies(self):
        production = bundle_agent.render_policy("production", **EXAMPLE)
        self.assertEqual(bundle_agent.encode(production), fixture("policy-production-test.json"))
        drill = bundle_agent.render_policy(
            "drill",
            **EXAMPLE,
            ref="refs/heads/drill-example",
            event_names=["workflow_dispatch", "schedule", "push"],
        )
        self.assertEqual(bundle_agent.encode(drill), fixture("policy-drill-test.json"))
        for name in ("policy-production-test.json", "policy-drill-test.json"):
            self.assertEqual(bundle_agent.encode(bundle_agent.check_policy(fixture(name))), fixture(name))

    def test_the_committed_production_policy_is_rendered_from_the_repository_configuration(self):
        raw = (ROOT / bundle_agent.PRODUCTION_POLICY).read_bytes()
        value = json.loads(raw)
        self.assertEqual(value["kind"], "production")
        self.assertGreaterEqual(value["epoch"], 1)
        self.assertEqual(
            bundle_agent.production_policy(ROOT, value["repository_id"]),
            raw,
            "config/cloud.toml names another repository: write the policy for it with "
            '`python3 tools/vps-bootstrap/bundle_agent.py --repository-id "$(gh api repos/<repository> --jq .id)"` '
            "(docs/rebuild.md step 2)",
        )
        self.assertEqual(value["repository"], repository())
        self.assertEqual(
            bundle_agent.check_policy(raw),
            bundle_agent.render_policy(
                "production", repository=repository(), repository_id=value["repository_id"], epoch=value["epoch"]
            ),
        )
        # The fixtures' synthetic identity never stands in for the real one.
        self.assertNotEqual(value["repository_id"], EXAMPLE["repository_id"])

    def test_the_writer_renders_the_configured_repository_and_never_lowers_the_epoch(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "config").mkdir()
            (root / "config/cloud.toml").write_text('version = 1\nrepository = "example-owner/example-repo"\n')
            # No committed policy yet: epoch 1.
            self.assertEqual(bundle_agent.production_policy(root, "123456789"), fixture("policy-production-test.json"))
            committed = root / bundle_agent.PRODUCTION_POLICY
            committed.parent.mkdir(parents=True)
            committed.write_bytes(
                bundle_agent.encode(bundle_agent.render_policy("production", **{**EXAMPLE, "epoch": 3}))
            )
            # A move to another repository keeps the committed epoch, or raises it.
            (root / "config/cloud.toml").write_text('version = 1\nrepository = "other-owner/other-repo"\n')
            moved = json.loads(bundle_agent.production_policy(root, "987654321"))
            self.assertEqual(
                (moved["repository"], moved["repository_id"], moved["epoch"]),
                ("other-owner/other-repo", "987654321", 3),
            )
            self.assertEqual(json.loads(bundle_agent.production_policy(root, "987654321", 4))["epoch"], 4)
            refused = {"TRUST_POLICY_EPOCH_LOWER": ("987654321", 2), "TRUST_POLICY_INVALID": ("0987", None)}
            for code, (repository_id, epoch) in refused.items():
                with self.subTest(code), self.assertRaises(config.BootstrapError) as refusal:
                    bundle_agent.production_policy(root, repository_id, epoch)
                self.assertEqual(str(refusal.exception), code)
            # The script's answer, and the committed file it writes, in a copy of the checkout's layout.
            module = root / "tools/vps-bootstrap/bundle_agent.py"
            module.parent.mkdir(parents=True)
            with patch.object(bundle_agent, "__file__", str(module)), patch("sys.stdout"), patch("sys.stderr"):
                self.assertEqual(bundle_agent.main(["--repository-id", "987654321"]), 0)
                self.assertEqual(bundle_agent.main(["--repository-id", "987654321", "--epoch", "1"]), 1)
            self.assertEqual(json.loads(committed.read_bytes())["repository"], "other-owner/other-repo")

    def test_the_renderer_refuses_what_the_agent_refuses(self):
        refused = [
            ("production", {"ref": "refs/heads/release"}),
            ("production", {"event_names": ["push"]}),
            ("production", {"event_names": ["push", "schedule", "workflow_dispatch"]}),
            ("drill", {"ref": "refs/tags/drill"}),
            ("drill", {"ref": "refs/heads/a..b"}),
            ("drill", {"ref": "refs/heads/a//b"}),
            ("drill", {"ref": "refs/heads/a/.b"}),
            ("drill", {"ref": "refs/heads/drill/"}),
            ("drill", {"ref": "refs/heads/drill."}),
            ("drill", {"ref": "refs/heads/-drill"}),
            ("drill", {"ref": "refs/heads/drill", "event_names": ["pull_request"]}),
            ("drill", {"ref": "refs/heads/drill", "event_names": []}),
            ("drill", {"ref": "refs/heads/drill", "event_names": ["push", "push"]}),
            ("drill", {"ref": "refs/heads/drill", "event_names": "push"}),
            ("staging", {}),
            ("production", {"repository": "example-owner"}),
            ("production", {"repository": "-owner/repo"}),
            ("production", {"repository": "owner/.."}),
            ("production", {"repository_id": "0123"}),
            ("production", {"repository_id": "12a"}),
            ("production", {"repository_id": 123456789}),
            ("production", {"repository_id": "1" * 21}),
            ("production", {"epoch": 0}),
            ("production", {"epoch": True}),
            ("production", {"epoch": "1"}),
            ("production", {"epoch": 2**53}),
        ]
        for kind, change in refused:
            with self.subTest(kind=kind, change=change), self.assertRaises(config.BootstrapError) as refusal:
                bundle_agent.render_policy(kind, **{**EXAMPLE, **change})
            self.assertEqual(str(refusal.exception), "TRUST_POLICY_INVALID")
        self.assertEqual(
            bundle_agent.render_policy("drill", **EXAMPLE, ref="refs/heads/a/b-c_d.e", event_names=["schedule"])[
                "workflow_ref"
            ],
            "example-owner/example-repo/.github/workflows/vps-drill.yml@refs/heads/a/b-c_d.e",
        )

    def test_a_policy_file_must_be_the_canonical_rendering_of_its_own_fields(self):
        production = json.loads(fixture("policy-production-test.json"))
        variants = {
            "pretty": json.dumps(production, indent=2, sort_keys=True).encode() + b"\n",
            "unsorted": json.dumps(dict(reversed(production.items())), separators=(",", ":")).encode() + b"\n",
            "no newline": fixture("policy-production-test.json").rstrip(b"\n"),
            "extra key": bundle_agent.encode({**production, "audience": "x"}),
            "missing key": bundle_agent.encode({k: v for k, v in production.items() if k != "issuer"}),
            "other workflow": bundle_agent.encode(
                {**production, "job_workflow_ref": production["job_workflow_ref"].replace("vps-host", "ci")}
            ),
            "other repository": bundle_agent.encode({**production, "repository": "other-owner/other-repo"}),
            "short iat allowance": bundle_agent.encode({**production, "max_iat_ahead_seconds": 60}),
            "duplicate key": fixture("policy-production-test.json").replace(
                b'{"environment"', b'{"kind":"drill","environment"'
            ),
            "not json": b"policy\n",
            "a list": b"[]\n",
        }
        for name, raw in variants.items():
            with self.subTest(name), self.assertRaises(config.BootstrapError) as refusal:
                bundle_agent.check_policy(raw)
            self.assertEqual(str(refusal.exception), "TRUST_POLICY_INVALID")


class SequenceTests(unittest.TestCase):
    def test_the_sequence_file_is_the_contracts(self):
        value = json.loads(fixture("sequence.json"))
        rendered = bundle_agent.sequence_file(value["epoch"], value["sequence"], value["source_sha"])
        self.assertEqual(bundle_agent.encode(rendered), fixture("sequence.json"))
        # The sentinel of a build without a sequence.
        self.assertEqual(bundle_agent.sequence_file(1, 0, SHA)["sequence"], 0)
        for epoch, sequence, source in (
            (0, 1, SHA),
            (True, 1, SHA),
            (1, -1, SHA),
            (1, True, SHA),
            (1, 2**53, SHA),
            (1, 1, "A" * 40),
            (1, 1, "a" * 39),
        ):
            with self.subTest(epoch=epoch, sequence=sequence), self.assertRaises(config.BootstrapError):
                bundle_agent.sequence_file(epoch, sequence, source)

    def test_the_bazel_define_is_a_positive_decimal_or_nothing(self):
        accepted = {"": 0, "1": 1, "4242": 4242, str(2**53 - 1): 2**53 - 1}
        for text, sequence in accepted.items():
            self.assertEqual(bundle_agent.parse_sequence(text), sequence)
        for text in ("0", "04242", "-1", "+1", " 1", "1\n", "1.0", "1e3", "abc", "١٢", str(2**53), "1" * 17):
            with self.subTest(text=text), self.assertRaises(config.BootstrapError) as refusal:
                bundle_agent.parse_sequence(text)
            self.assertEqual(str(refusal.exception), "BUNDLE_SEQUENCE_INVALID")


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()
        self.agent = self.base / "host-agent"
        self.agent.write_bytes(b"synthetic host agent")
        self.policy = self.base / "trust-policy.json"
        self.write_policy(epoch=3)

    def write_policy(self, **change):
        value = {**EXAMPLE, "repository": repository(), **change}
        self.policy.write_bytes(bundle_agent.encode(bundle_agent.render_policy("production", **value)))

    def bundle(self, name="bundle", **inputs):
        output = self.base / name
        runtime = {"apiVersion": "v1", "kind": "List", "items": []}
        with patch.object(prepare, "render", return_value=runtime):
            prepare.prepare(ROOT, SHA, IMAGES, output, **inputs)
        return output

    def agent_bundle(self, name="bundle", **change):
        inputs = {"agent": self.agent, "agent_units": UNITS, "policy": self.policy, "sequence": 4242, **change}
        return self.bundle(name, **inputs)

    def test_the_bundle_carries_the_agent_its_units_policy_sequence_and_baseline(self):
        bundle = self.agent_bundle()
        manifest = config.load_bundle(bundle)
        for name in bundle_agent.FILES:
            self.assertIn(name, manifest["files"])
            self.assertEqual(manifest["files"][name], config.checksum(bundle / name))
        self.assertEqual((bundle / bundle_agent.AGENT).read_bytes(), b"synthetic host agent")
        self.assertEqual((bundle / bundle_agent.AGENT).stat().st_mode & 0o777, 0o755)
        for name in bundle_agent.UNITS:
            self.assertEqual((bundle / "units" / name).read_bytes(), (UNITS / name).read_bytes())
        self.assertEqual((bundle / bundle_agent.POLICY).read_bytes(), self.policy.read_bytes())
        # The policy's epoch, the commit the manifest names and the given place on main.
        self.assertEqual(
            (bundle / bundle_agent.SEQUENCE).read_bytes(),
            b'{"epoch":3,"protocol":"host-converge-v1","sequence":4242,"source_sha":"' + SHA.encode() + b'"}\n',
        )
        self.assertEqual(manifest["source_sha"], SHA)
        # Build-time modules stay out of the installer.
        installer = {path.name for path in (bundle / "installer").iterdir()}
        self.assertNotIn("prepare.py", installer)
        self.assertNotIn("bundle_agent.py", installer)
        self.assertIn("converge.py", installer)

    def test_a_build_without_a_sequence_carries_the_sentinel(self):
        bundle = self.agent_bundle(sequence=0)
        self.assertEqual(json.loads((bundle / bundle_agent.SEQUENCE).read_bytes())["sequence"], 0)

    def test_a_bundle_without_the_agent_carries_none_of_its_files(self):
        bundle = self.bundle()
        files = config.load_bundle(bundle)["files"]
        for name in bundle_agent.FILES:
            self.assertNotIn(name, files)
            self.assertFalse((bundle / name).exists())

    def test_the_agent_inputs_come_all_together(self):
        partial = [
            {"agent": self.agent},
            {"agent": self.agent, "agent_units": UNITS},
            {"agent_units": UNITS, "policy": self.policy},
            {"policy": self.policy, "sequence": 4242},
            {"sequence": 4242},
        ]
        for number, inputs in enumerate(partial):
            with self.subTest(inputs=sorted(inputs)), self.assertRaises(config.BootstrapError) as refusal:
                self.bundle(f"partial-{number}", **inputs)
            self.assertEqual(str(refusal.exception), "HOST_AGENT_INPUTS_PARTIAL")
            self.assertFalse((self.base / f"partial-{number}").exists())

    def test_the_bundle_refuses_agent_inputs_it_cannot_ship(self):
        empty = self.base / "empty-agent"
        empty.write_bytes(b"")
        large = self.base / "large-agent"
        with large.open("wb") as sparse:
            sparse.truncate(config.BUNDLE_FILE_BYTES + 1)
        two_units = self.base / "two-units"
        two_units.mkdir()
        extra_unit = self.base / "extra-unit"
        extra_unit.mkdir()
        for name in bundle_agent.UNITS:
            (extra_unit / name).write_bytes((UNITS / name).read_bytes())
            if name != "host-converge-recover.service":
                (two_units / name).write_bytes((UNITS / name).read_bytes())
        (extra_unit / "host-converge.timer").write_text("[Timer]\n")
        other = self.base / "other-policy.json"
        other.write_bytes(
            bundle_agent.encode(
                bundle_agent.render_policy("production", **{**EXAMPLE, "repository": "other-owner/other-repo"})
            )
        )
        pretty = self.base / "pretty-policy.json"
        pretty.write_text(json.dumps(json.loads(self.policy.read_bytes()), indent=2))
        # A valid drill policy of this very repository: the drill swaps its own in after the build, never before.
        drill = self.base / "drill-policy.json"
        drill.write_bytes(
            bundle_agent.encode(
                bundle_agent.render_policy(
                    "drill",
                    **{**EXAMPLE, "repository": repository()},
                    ref="refs/heads/drill",
                    event_names=["push"],
                )
            )
        )
        cases = {
            "HOST_AGENT_MISSING": {"agent": empty},
            "HOST_AGENT_TOO_LARGE": {"agent": large},
            "HOST_AGENT_UNITS_INVALID": {"agent_units": two_units},
            "TRUST_POLICY_INVALID": {"policy": pretty},
            "TRUST_POLICY_NOT_PRODUCTION": {"policy": drill},
            "TRUST_POLICY_REPOSITORY_MISMATCH": {"policy": other},
        }
        cases_with_extra = [*cases.items(), ("HOST_AGENT_UNITS_INVALID", {"agent_units": extra_unit})]
        for number, (code, change) in enumerate(cases_with_extra):
            with self.subTest(code=code), self.assertRaises(config.BootstrapError) as refusal:
                self.agent_bundle(f"refused-{number}", **change)
            self.assertEqual(str(refusal.exception), code)

    def test_the_arm_baseline_accepts_the_bundles_own_renderings(self):
        bundle = self.agent_bundle()
        raw = (bundle / bundle_agent.BASELINE).read_bytes()
        baseline = json.loads(raw)
        self.assertEqual(bundle_agent.encode(baseline), raw)
        shape = json.loads(fixture("arm-baseline.json"))
        self.assertEqual(set(baseline), set(shape))
        self.assertEqual(set(baseline["accepted"]), set(shape["accepted"]))
        self.assertNotIn("agent_binary", baseline["accepted"])
        self.assertEqual((baseline["protocol"], baseline["schema_version"]), ("host-converge-v1", 1))
        for category, digests in baseline["accepted"].items():
            self.assertEqual(digests, sorted(set(digests)), category)
            self.assertTrue(digests, category)
        versions = json.loads((ROOT / "platform/versions.json").read_text())
        accepted = baseline["accepted"]
        self.assertEqual(accepted["connector_copy"], [versions["cloudflared"]["linux_amd64_sha256"]])
        self.assertEqual(accepted["k3s_binary"], [versions["k3s"]["linux_amd64_sha256"]])
        units = bundle / "units"
        for category, name in (("k3s_config", "k3s-config.yaml"), ("k3s_unit", "k3s.service")):
            content = (units / name).read_bytes()
            legacy = node_address.legacy(name, content)
            self.assertNotEqual(legacy, content)
            self.assertEqual(accepted[category], sorted({sha256(content), sha256(legacy)}), category)
        # Units as the host gets them: the connector's path in place of the legacy unit's placeholder.
        connector = str(binaries.CONNECTOR)
        legacy_unit = cluster.unit_text(bundle, "cloudflared-platform.service", connector)
        self.assertIn(connector.encode() + b" --no-autoupdate", legacy_unit)
        self.assertEqual(accepted["legacy_unit"], [sha256(legacy_unit)])
        for category, name in (
            ("slot_unit", "cloudflared-platform@.service"),
            ("upgrade_path_unit", "cloudflared-platform-upgrade.path"),
            ("upgrade_service_unit", "cloudflared-platform-upgrade.service"),
        ):
            self.assertEqual(accepted[category], [config.checksum(units / name)], category)
        self.assertEqual(
            accepted["observer_profile"],
            sorted({observer_policy.PROFILE_SHA256, *observer_policy.SUPERSEDED_SHA256}),
        )
        self.assertIn(config.checksum(units / observer_policy.PROFILE), accepted["observer_profile"])


if __name__ == "__main__":
    unittest.main()
