"""Synthetic bootstrap boundaries. Never install a service or contact a cluster."""

import contextlib
import fcntl
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import yaml
from personal_cloud.deployment.resources import Renderer
from personal_cloud.status_daemon.config import configuration
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))

import binaries
import cluster
import firewall
import host
import install
import node_address
import observer_policy
import prepare

import config

ROOT = Path(__file__).absolute().parents[3]

SHA = "a" * 40
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
PATHS = {
    "NEWSLETTER_DATA_DIR": "/var/lib/newsletter",
    "NEWSLETTER_CONTENT_CONFIG_DIR": "/var/lib/newsletter-config",
}


def newsletter_container(runtime):
    deployment = next(
        item for item in runtime["items"] if item["kind"] == "Deployment" and item["metadata"]["name"] == "newsletter"
    )
    return deployment["spec"]["template"]["spec"]["containers"][0]


class BootstrapTests(unittest.TestCase):
    def test_the_gateway_is_reported_but_not_installed_and_its_old_bearer_is_ignored(self):
        # The bundle installs no gateway: Flux releases it, and the status API reports it from the first start.
        runtime = prepare.render(ROOT, SHA, IMAGES)
        self.assertEqual(len(runtime["items"]), 12)
        self.assertNotIn("codex-gateway", {item["metadata"]["name"] for item in runtime["items"]})
        configured = next(item for item in runtime["items"] if item["metadata"]["name"] == "platform-runtime-config")
        self.assertEqual(
            {item.key for item in configuration(configured["data"]["runtime.json"]).workloads},
            {"newsletter", "platform-runtime", "codex-gateway"},
        )
        path, private = self.private()
        private["codex_gateway_env"] = {"CODEX_GATEWAY_TOKEN": "g" * 40}
        path.write_text(json.dumps(private))
        allowed = prepare.allowed_keys(ROOT)
        accepted = config.credentials(path, allowed)
        with patch.object(cluster, "apply") as apply:
            cluster.secrets(
                {"namespace": "personal-cloud", "fleet_host": "fleet.example.invalid"},
                accepted,
            )
        self.assertNotIn(
            "codex-gateway-settings",
            {item["metadata"]["name"] for item in apply.call_args.args[0]["items"]},
        )
        self.assertNotIn("codex-gateway", allowed)
        del private["codex_gateway_env"]
        path.write_text(json.dumps(private))
        self.assertEqual(config.credentials(path, allowed), private)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()

    def bundle(self, helper: Path | None = None):
        output = self.base / ("public-bundle" if helper is None else "public-bundle-with-helper")
        deployment = yaml.safe_load((ROOT / "platform/k3s/newsletter/deployment.yaml").read_text())
        for variable in deployment["spec"]["template"]["spec"]["containers"][0]["env"]:
            if variable["name"] == "NEWSLETTER_BOOTSTRAP_DRAIN_KEY":
                variable["value"] = "release-" + SHA
        runtime = {
            "apiVersion": "v1",
            "kind": "List",
            "items": [
                deployment,
                {
                    "kind": "CronJob",
                    "metadata": {"name": "newsletter-daily"},
                    "spec": {},
                },
            ],
        }
        with patch.object(prepare, "render", return_value=runtime):
            prepare.prepare(ROOT, SHA, IMAGES, output, helper=helper)
        return output

    def private(self):
        editor = "e" * 40
        send = "s" * 40
        value = {
            "schema_version": 1,
            "newsletter_env": {
                "NEWSLETTER_EDITOR_TOKEN": editor,
                "NEWSLETTER_SEND_TOKEN": send,
                "NEWSLETTER_MONITOR_TOKEN": "m" * 40,
            },
            "trigger_env": {
                "NEWSLETTER_EDITOR_TOKEN": editor,
                "NEWSLETTER_SEND_TOKEN": send,
            },
            "platform_env": {"PLATFORM_DEPLOY_TOKEN": "p" * 40},
            "fleet_key": "d" * 64,
            "connector_token": "t" * 80,
            "old_paths": {},
        }
        path = self.base / "credentials.json"
        path.write_text(json.dumps(value))
        path.chmod(0o600)
        return path, value

    def test_prepare_accepts_only_verified_images_and_keeps_initial_runtime_held(self):
        bundle = self.bundle()
        value = config.load_bundle(bundle)
        self.assertEqual(value["source_sha"], SHA)
        self.assertIn("installer/binaries.py", value["files"])
        self.assertEqual(
            value["files"]["installer/binaries.py"],
            config.checksum(bundle / "installer/binaries.py"),
        )
        runtime = config.read_json(bundle / "runtime.json")
        self.assertTrue(runtime["items"][1]["spec"]["suspend"])
        env = runtime["items"][0]["spec"]["template"]["spec"]["containers"][0]["env"]
        variables = {item["name"]: item["value"] for item in env}
        self.assertEqual(variables["NEWSLETTER_BOOTSTRAP_DRAIN_KEY"], "release-" + SHA)
        self.assertNotIn("CODEX_HOME", variables)
        k3s_unit = (bundle / "units/k3s.service").read_text()
        self.assertIn("iptables-restore --noflush", k3s_unit)
        self.assertIn("ip6tables-restore --noflush", k3s_unit)
        self.assertNotIn("cloudflared.service", k3s_unit)
        connector_unit = (bundle / "units/cloudflared-platform.service").read_text()
        self.assertIn("Type=notify\n", connector_unit)
        self.assertIn("TimeoutStartSec=15\n", connector_unit)
        self.assertIn("DynamicUser=true", connector_unit)
        self.assertIn(
            "LoadCredential=connector-token:/etc/cloudflared/platform-token",
            connector_unit,
        )
        self.assertIn("--token-file %d/connector-token", connector_unit)
        self.assertNotIn("--token ", connector_unit)
        self.assertEqual(
            connector_unit.replace("@CLOUDFLARED@", str(binaries.CONNECTOR)).split("ExecStart=", 1)[1].splitlines()[0],
            str(binaries.CONNECTOR) + " --no-autoupdate tunnel run --token-file %d/connector-token",
        )

    def test_unsupported_or_missing_connector_pin_is_refused(self):
        bundle = self.bundle()
        versions_path = bundle / "versions.json"
        manifest_path = bundle / "manifest.json"
        original = config.read_json(versions_path)
        for connector in (
            None,
            {},
            {"version": "2025.3.2", "linux_amd64_sha256": "a" * 64},
            {"version": "2026.8.2", "linux_amd64_sha256": "not-a-checksum"},
            {"version": "2026.8.2", "linux_amd64_sha256": "a" * 64, "url": "x"},
        ):
            with self.subTest(connector=connector):
                versions = {**original, "cloudflared": connector}
                versions_path.write_text(json.dumps(versions))
                manifest = config.read_json(manifest_path)
                manifest["files"]["versions.json"] = config.checksum(versions_path)
                manifest_path.write_text(json.dumps(manifest))
                with self.assertRaisesRegex(config.BootstrapError, "VERSIONS_INVALID"):
                    config.load_bundle(bundle)

    def test_k3s_runtime_metadata_preserves_older_bundle_compatibility(self):
        bundle = self.bundle()
        versions_path = bundle / "versions.json"
        manifest_path = bundle / "manifest.json"
        original = config.read_json(versions_path)
        legacy = {name: value for name, value in original["k3s"].items() if name in {"version", "linux_amd64_sha256"}}
        for pinned in (original["k3s"], legacy):
            with self.subTest(runtime_metadata=len(pinned) == 4):
                versions_path.write_text(json.dumps({**original, "k3s": pinned}))
                manifest = config.read_json(manifest_path)
                manifest["files"]["versions.json"] = config.checksum(versions_path)
                manifest_path.write_text(json.dumps(manifest))
                self.assertEqual(config.load_bundle(bundle)["source_sha"], SHA)

    def test_partial_or_invalid_k3s_runtime_metadata_is_refused(self):
        bundle = self.bundle()
        versions_path = bundle / "versions.json"
        manifest_path = bundle / "manifest.json"
        original = config.read_json(versions_path)
        current = original["k3s"]
        invalid = (
            {name: value for name, value in current.items() if name != "linux_amd64_data_sha256"},
            {**current, "linux_amd64_runtime_sha256": "not-a-checksum"},
            {**current, "linux_amd64_data_sha256": 42},
            {**current, "url": "https://example.invalid/runtime"},
        )
        for pinned in invalid:
            with self.subTest(pinned=pinned):
                versions_path.write_text(json.dumps({**original, "k3s": pinned}))
                manifest = config.read_json(manifest_path)
                manifest["files"]["versions.json"] = config.checksum(versions_path)
                manifest_path.write_text(json.dumps(manifest))
                with self.assertRaisesRegex(config.BootstrapError, "VERSIONS_INVALID"):
                    config.load_bundle(bundle)

    def test_rendered_daily_trigger_passes_the_real_client_configuration_contract(self):
        runtime = prepare.render(ROOT, SHA, IMAGES)
        daily = next(
            item
            for item in runtime["items"]
            if item["kind"] == "CronJob" and item["metadata"]["name"] == "newsletter-daily"
        )
        trigger = daily["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(trigger["command"][0], "newsletter-trigger")
        environment = {
            "NEWSLETTER_EDITOR_TOKEN": "synthetic-editor-token-32-characters",
            "NEWSLETTER_SEND_TOKEN": "synthetic-sender-token-32-characters",
            "NEWSLETTER_ISSUE_DATE": "2026-09-05",
            "PYTHONNOUSERSITE": "1",
            **{item["name"]: item["value"] for item in trigger["env"]},
        }
        # The trigger is deliberately stdlib-only. Run its actual argument parser and
        # Config.from_args in this locked Python environment, without importing an
        # application into Platform. Check-only exits before any provider or send call;
        # deny socket creation as an independent guard against accidental network use.
        script = """
import runpy
import socket
import sys
from unittest.mock import patch
trigger = runpy.run_path(sys.argv[1], run_name="newsletter_trigger_contract")
with patch.object(socket, "socket", side_effect=AssertionError("Network use is forbidden")):
    trigger["main"](sys.argv[2:])
"""
        command = [
            sys.executable,
            "-c",
            script,
            str(ROOT / "newsletter/src/newsletter/trigger.py"),
            *trigger["command"][1:],
            "--check-config",
        ]
        result = subprocess.run(
            command,
            env=environment,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"configuration": "valid", "send_enabled": True})
        for invalid in ("true", "0"):
            with self.subTest(internal_http=invalid):
                result = subprocess.run(
                    command,
                    env={**environment, "NEWSLETTER_ALLOW_INTERNAL_HTTP": invalid},
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("NEWSLETTER_SERVICE_URL must be a fixed HTTPS origin", result.stderr)

    def test_bootstrap_and_daemon_keep_canonical_paths_under_another_host_state_root(
        self,
    ):
        root = self.base / "profile"
        (root / "config").mkdir(parents=True)
        profile = (
            (ROOT / "config/cloud.toml")
            .read_text()
            .replace('state_root = "/srv/todofy"', 'state_root = "/srv/alternate"')
            .replace('repository = "ziyixi/todofy"', 'repository = "example/project"')
        )
        (root / "config/cloud.toml").write_text(profile)
        for directory in ("platform", "newsletter"):
            (root / directory).symlink_to(ROOT / directory, target_is_directory=True)
        images = {
            name: value.replace("ghcr.io/ziyixi/todofy-", "ghcr.io/example/project-") for name, value in IMAGES.items()
        }
        normal = prepare.render(root, SHA, images)
        bundle = self.base / "full-bundle"
        prepare.prepare(root, SHA, images, bundle)
        initial = config.read_json(bundle / "runtime.json")
        runtime_config = next(
            item["data"]["runtime.json"]
            for item in normal["items"]
            if item["metadata"]["name"] == "platform-runtime-config"
        )
        targets = tuple(
            pb.ReleaseTarget(
                workload_key="platform-runtime" if service == "platform" else service,
                source_sha=SHA,
                image_digest=images[service].split("@", 1)[1],
                request_id=item["data"]["request_id"],
            )
            for service in ("newsletter", "platform")
            for item in normal["items"]
            if item["kind"] == "ConfigMap" and item["metadata"]["name"] == service + "-release"
        )
        applied = {
            "items": Renderer(configuration(runtime_config), asset=normal).render(targets, targets[0].request_id)
        }
        for stage, runtime in (
            ("normal", normal),
            ("bootstrap", initial),
            ("first_daemon_apply", applied),
        ):
            with self.subTest(stage=stage):
                container = newsletter_container(runtime)
                env = {item["name"]: item.get("value") for item in container["env"]}
                self.assertEqual({key: env.get(key) for key in PATHS}, PATHS)
                mounts = {item["name"]: item["mountPath"] for item in container["volumeMounts"]}
                self.assertEqual(
                    mounts,
                    {
                        "data": PATHS["NEWSLETTER_DATA_DIR"],
                        "config": PATHS["NEWSLETTER_CONTENT_CONFIG_DIR"],
                    },
                )
                sync = next(item for item in runtime["items"] if item["metadata"]["name"] == "newsletter-config-sync")[
                    "spec"
                ]["template"]["spec"]
                initializer = sync["initContainers"][0]
                self.assertEqual(initializer["image"], images["newsletter"])
                self.assertEqual(sync["containers"][0]["image"], initializer["image"])
                self.assertEqual(
                    initializer["command"],
                    ["python", "-m", "newsletter.config_sync", "initialize"],
                )
                self.assertEqual(
                    {item["name"]: item["value"] for item in initializer["env"]},
                    {
                        "NEWSLETTER_CONFIG_REPOSITORY": "example/project",
                        "NEWSLETTER_CONTENT_CONFIG_DIR": PATHS["NEWSLETTER_CONTENT_CONFIG_DIR"],
                    },
                )
                self.assertEqual(initializer["volumeMounts"], sync["containers"][0]["volumeMounts"])
                observer = next(item for item in runtime["items"] if item["metadata"]["name"] == "platform-observer")[
                    "spec"
                ]["jobTemplate"]["spec"]["template"]["spec"]
                self.assertEqual(
                    [
                        item["image"]
                        for item in (
                            *observer["initContainers"],
                            *observer["containers"],
                        )
                    ],
                    [images["platform"], images["platform"]],
                )
                self.assertEqual(observer["initContainers"][0]["securityContext"]["runAsUser"], 65534)
                self.assertEqual(
                    observer["initContainers"][0]["env"],
                    [
                        {
                            "name": "FLEET_EXPECTED_DAEMONS",
                            "value": json.dumps(
                                list(configuration(runtime_config).expected_daemons),
                                separators=(",", ":"),
                            ),
                        }
                    ],
                )
                self.assertFalse(observer["automountServiceAccountToken"])
        foundation = config.read_json(bundle / "foundation.json")
        for item in foundation["items"]:
            if item["kind"] == "PersistentVolume":
                self.assertTrue(item["spec"]["hostPath"]["path"].startswith("/srv/alternate/"))

    def test_unverified_image_is_refused_before_any_output_is_created(self):
        output = self.base / "rejected"
        images = {**IMAGES, "platform": "ghcr.io/ziyixi/todofy-platform:latest"}
        with self.assertRaises(ValueError):
            prepare.prepare(ROOT, SHA, images, output)
        self.assertFalse(output.exists())

    def test_bundle_tampering_is_refused(self):
        bundle = self.bundle()
        (bundle / "runtime.json").write_text("{}")
        with self.assertRaisesRegex(config.BootstrapError, "BUNDLE_HASH_MISMATCH"):
            config.load_bundle(bundle)

    def test_foundation_substitutes_every_namespace_and_persistent_path(self):
        profile = {"vps": {"namespace": "fresh-cloud", "state_root": "/srv/fresh"}}
        resources = prepare.foundation(ROOT, profile)["items"]
        for resource in resources:
            if resource["kind"] == "Namespace":
                self.assertEqual(resource["metadata"]["name"], "fresh-cloud")
            if "namespace" in resource["metadata"]:
                self.assertEqual(resource["metadata"]["namespace"], "fresh-cloud")
            for subject in resource.get("subjects", []):
                self.assertEqual(subject["namespace"], "fresh-cloud")
            if resource["kind"] == "PersistentVolume":
                self.assertEqual(resource["spec"]["claimRef"]["namespace"], "fresh-cloud")
                self.assertTrue(resource["spec"]["hostPath"]["path"].startswith("/srv/fresh/"))
        (binding,) = [item for item in resources if item["kind"] == "ValidatingAdmissionPolicyBinding"]
        self.assertEqual(
            binding["spec"]["matchResources"]["namespaceSelector"],
            {"matchLabels": {"kubernetes.io/metadata.name": "fresh-cloud"}},
        )

    def test_foundation_carries_the_admission_policy_bound_to_the_namespace(self):
        directory = ROOT / "platform/k3s/admission"
        self.assertEqual(
            yaml.safe_load((directory / "kustomization.yaml").read_text())["resources"],
            ["policy.yaml", "binding.yaml"],
        )
        bootstrap = yaml.safe_load((ROOT / "platform/k3s/bootstrap/kustomization.yaml").read_text())
        self.assertIn("../admission", bootstrap["resources"])
        (policy,) = yaml.safe_load_all((directory / "policy.yaml").read_text())
        (binding,) = yaml.safe_load_all((directory / "binding.yaml").read_text())
        items = config.read_json(self.bundle() / "foundation.json")["items"]
        kinds = [item["kind"] for item in items]
        # After the namespace and its accounts: nothing in the namespace runs before the policy does.
        self.assertEqual(kinds[-2:], ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"])
        self.assertEqual(items[-2], policy)
        self.assertEqual(items[-1], binding)
        self.assertEqual(policy["spec"]["failurePolicy"], "Fail")
        self.assertEqual(binding["spec"]["validationActions"], ["Deny"])
        self.assertEqual(binding["spec"]["policyName"], policy["metadata"]["name"])
        self.assertNotIn("Pod", kinds)
        self.assertNotIn("Job", kinds)
        # A selector the rewrite does not know could select more than the one namespace: refused, not kept.
        with (
            patch.object(yaml, "safe_load_all", self.widened_binding()),
            self.assertRaisesRegex(config.BootstrapError, "ADMISSION_BINDING_INVALID"),
        ):
            prepare.foundation(ROOT, {"vps": {"namespace": "fresh-cloud", "state_root": "/srv/fresh"}})

    def test_the_install_applies_the_delivered_policy_under_the_release_identitys_field_manager(self):
        """A later release delivers the admission policy and its binding with server-side apply under its own field
        manager: the install creates both under that manager, so the first change it delivers meets no conflict."""
        foundation = config.read_json(self.bundle() / "foundation.json")
        with patch.object(cluster, "kubectl") as kubectl:
            cluster.foundation(foundation)
        self.assertEqual(kubectl.call_count, 2)
        (own_args, own), (delivered_args, delivered) = (
            (call.args[0], json.loads(call.kwargs["data"])) for call in kubectl.call_args_list
        )
        self.assertEqual(own_args, ["apply", "--server-side", "--field-manager=personal-cloud", "-f", "-"])
        self.assertEqual(
            delivered_args, ["apply", "--server-side", "--field-manager=personal-cloud-actions", "-f", "-"]
        )
        self.assertEqual(cluster.DELIVERY_MANAGER, "personal-cloud-actions")
        self.assertNotIn("--force-conflicts", own_args + delivered_args)
        self.assertEqual(own["items"] + delivered["items"], foundation["items"])
        self.assertEqual(
            [item["kind"] for item in delivered["items"]],
            ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"],
        )
        self.assertEqual({own["kind"], delivered["kind"]}, {"List"})

    @staticmethod
    def widened_binding():
        load = yaml.safe_load_all

        def documents(text):
            for item in load(text):
                if item["kind"] == "ValidatingAdmissionPolicyBinding":
                    item["spec"]["matchResources"]["namespaceSelector"]["matchLabels"]["other"] = "label"
                yield item

        return documents

    def test_bundle_includes_canonical_list_only_observer_discovery_grants(self):
        directory = ROOT / "platform/k3s/observer-discovery"
        canonical = list(yaml.safe_load_all((directory / "rbac.yaml").read_text()))
        self.assertEqual(
            yaml.safe_load((directory / "kustomization.yaml").read_text())["resources"],
            ["rbac.yaml"],
        )
        bootstrap = yaml.safe_load((ROOT / "platform/k3s/bootstrap/kustomization.yaml").read_text())
        self.assertIn("../observer-discovery", bootstrap["resources"])
        bundled = config.read_json(self.bundle() / "foundation.json")["items"]
        identities = [(item["kind"], item["metadata"]["name"]) for item in bundled]
        self.assertEqual(len(identities), len(set(identities)))
        names = {(item["kind"], item["metadata"]["name"]) for item in canonical}
        grants = [item for item in bundled if (item["kind"], item["metadata"]["name"]) in names]
        self.assertEqual(grants, canonical)
        role, binding = canonical
        self.assertEqual(role["kind"], "ClusterRole")
        self.assertEqual(
            role["rules"],
            [
                {
                    "apiGroups": ["apps"],
                    "resources": ["deployments"],
                    "verbs": ["list"],
                },
                {
                    "apiGroups": ["batch"],
                    "resources": ["cronjobs"],
                    "verbs": ["list"],
                },
                {"apiGroups": [""], "resources": ["pods"], "verbs": ["list"]},
                {
                    "apiGroups": ["metrics.k8s.io"],
                    "resources": ["pods"],
                    "verbs": ["list"],
                },
            ],
        )
        self.assertEqual(binding["kind"], "ClusterRoleBinding")
        self.assertEqual(
            binding["roleRef"],
            {
                "apiGroup": "rbac.authorization.k8s.io",
                "kind": "ClusterRole",
                "name": role["metadata"]["name"],
            },
        )
        self.assertEqual(
            binding["subjects"],
            [
                {
                    "kind": "ServiceAccount",
                    "name": "platform-observer",
                    "namespace": "personal-cloud",
                }
            ],
        )
        runtime = prepare.render(ROOT, SHA, IMAGES)["items"]
        self.assertFalse(any(item["kind"] in {"ClusterRole", "ClusterRoleBinding"} for item in runtime))

    def test_credentials_are_owner_only_and_precisely_scoped(self):
        path, value = self.private()
        allowed = prepare.allowed_keys(ROOT)
        self.assertEqual(config.credentials(path, allowed), value)
        path.chmod(0o644)
        with self.assertRaisesRegex(config.BootstrapError, "CREDENTIAL_FILE_NOT_PRIVATE"):
            config.credentials(path, allowed)
        path.chmod(0o600)
        for key in ("HOME", "OPENAI_API_KEY", "NEWSLETTER_DATA_DIR"):
            changed = json.loads(json.dumps(value))
            changed["newsletter_env"][key] = "private-value"
            path.write_text(json.dumps(changed))
            with self.assertRaisesRegex(config.BootstrapError, "CREDENTIAL_ENV_INVALID"):
                config.credentials(path, allowed)

    def test_monitor_has_a_distinct_identity_and_shared_trigger_auth_is_preserved(self):
        path, value = self.private()
        value["newsletter_env"]["NEWSLETTER_MONITOR_TOKEN"] = value["platform_env"]["PLATFORM_DEPLOY_TOKEN"]
        path.write_text(json.dumps(value))
        with self.assertRaisesRegex(config.BootstrapError, "MONITOR_IDENTITY_NOT_DISTINCT"):
            config.credentials(path, prepare.allowed_keys(ROOT))

    def test_runtime_rejected_machine_credentials_fail_bootstrap_preflight(self):
        cases = (
            ("missing_editor", None, "NEWSLETTER_EDITOR_CREDENTIAL_INVALID"),
            ("short_editor", "e" * 23, "NEWSLETTER_EDITOR_CREDENTIAL_INVALID"),
            ("long_editor", "e" * 513, "NEWSLETTER_EDITOR_CREDENTIAL_INVALID"),
            (
                "editor_whitespace",
                "e" * 24 + " ",
                "NEWSLETTER_EDITOR_CREDENTIAL_INVALID",
            ),
            ("editor_equals_send", "s" * 40, "NEWSLETTER_EDITOR_IDENTITY_NOT_DISTINCT"),
            ("platform_equals_send", "s" * 40, "PLATFORM_IDENTITY_NOT_DISTINCT"),
        )
        for case, invalid, code in cases:
            with self.subTest(case=case):
                path, value = self.private()
                if case == "platform_equals_send":
                    value["platform_env"]["PLATFORM_DEPLOY_TOKEN"] = invalid
                elif invalid is None:
                    value["newsletter_env"].pop("NEWSLETTER_EDITOR_TOKEN")
                    value["trigger_env"].pop("NEWSLETTER_EDITOR_TOKEN")
                else:
                    value["newsletter_env"]["NEWSLETTER_EDITOR_TOKEN"] = invalid
                    value["trigger_env"]["NEWSLETTER_EDITOR_TOKEN"] = invalid
                path.write_text(json.dumps(value))
                with self.assertRaisesRegex(config.BootstrapError, code):
                    config.credentials(path, prepare.allowed_keys(ROOT))

    def operations(self):
        """A private input carrying the optional operations channel's settings."""
        path, value = self.private()
        value["newsletter_env"]["NEWSLETTER_OPS_TOKEN"] = "n" * 40
        value["platform_env"]["PLATFORM_OPS_TOKEN"] = "o" * 40
        # Synthetic: the unpadded base64url form of 32 zero bytes, not a real key.
        value["platform_env"]["PLATFORM_OPS_PUBLIC_KEYS"] = json.dumps({"home_1": "A" * 43})
        path.write_text(json.dumps(value))
        return path, value

    def test_operations_settings_are_carried_to_their_application_secrets(self):
        path, value = self.operations()
        allowed = prepare.allowed_keys(ROOT)
        self.assertIn("NEWSLETTER_OPS_TOKEN", allowed["newsletter"])
        self.assertLessEqual({"PLATFORM_OPS_TOKEN", "PLATFORM_OPS_PUBLIC_KEYS"}, set(allowed["platform"]))
        accepted = config.credentials(path, allowed)
        self.assertEqual(accepted, value)
        with patch.object(cluster, "apply") as apply:
            cluster.secrets(
                {"namespace": "personal-cloud", "fleet_host": "fleet.example.invalid"},
                accepted,
            )
        secrets = {item["metadata"]["name"]: set(item["data"]) for item in apply.call_args.args[0]["items"]}
        self.assertIn("NEWSLETTER_OPS_TOKEN", secrets["newsletter-settings"])
        self.assertLessEqual(
            {"PLATFORM_OPS_TOKEN", "PLATFORM_OPS_PUBLIC_KEYS"},
            secrets["platform-settings"],
        )
        self.assertFalse(
            {"NEWSLETTER_OPS_TOKEN", "PLATFORM_OPS_TOKEN"}
            & (secrets["newsletter-trigger"] | secrets["fleet-observer-settings"])
        )
        # The channel stays optional: an input without it is accepted as before.
        path, plain = self.private()
        self.assertEqual(config.credentials(path, allowed), plain)

    def test_runtime_rejected_operations_settings_fail_bootstrap_preflight(self):
        keys = "PLATFORM_OPS_PUBLIC_KEYS"
        cases = (
            (
                "platform_without_newsletter",
                "NEWSLETTER_OPS_TOKEN",
                None,
                "PLATFORM_OPERATIONS_CREDENTIAL_INVALID",
            ),
            (
                "short_platform",
                "PLATFORM_OPS_TOKEN",
                "o" * 23,
                "PLATFORM_OPERATIONS_CREDENTIAL_INVALID",
            ),
            (
                "newsletter_whitespace",
                "NEWSLETTER_OPS_TOKEN",
                "n" * 24 + " ",
                "NEWSLETTER_OPERATIONS_CREDENTIAL_INVALID",
            ),
            (
                "newsletter_equals_monitor",
                "NEWSLETTER_OPS_TOKEN",
                "m" * 40,
                "OPERATIONS_IDENTITY_NOT_DISTINCT",
            ),
            (
                "platform_equals_deploy",
                "PLATFORM_OPS_TOKEN",
                "p" * 40,
                "OPERATIONS_IDENTITY_NOT_DISTINCT",
            ),
            (
                "platform_equals_newsletter",
                "PLATFORM_OPS_TOKEN",
                "n" * 40,
                "OPERATIONS_IDENTITY_NOT_DISTINCT",
            ),
            ("missing_keys", keys, None, "PLATFORM_OPERATIONS_KEYS_INVALID"),
            ("keys_not_json", keys, "home_1", "PLATFORM_OPERATIONS_KEYS_INVALID"),
            ("no_keys", keys, "{}", "PLATFORM_OPERATIONS_KEYS_INVALID"),
            (
                "five_keys",
                keys,
                json.dumps({f"home_{i}": "A" * 43 for i in range(5)}),
                "PLATFORM_OPERATIONS_KEYS_INVALID",
            ),
            (
                "key_id",
                keys,
                json.dumps({"Home": "A" * 43}),
                "PLATFORM_OPERATIONS_KEYS_INVALID",
            ),
            (
                "padded_key",
                keys,
                json.dumps({"home_1": "A" * 43 + "="}),
                "PLATFORM_OPERATIONS_KEYS_INVALID",
            ),
            (
                "non_canonical_key",
                keys,
                json.dumps({"home_1": "A" * 42 + "B"}),
                "PLATFORM_OPERATIONS_KEYS_INVALID",
            ),
        )
        for case, name, invalid, code in cases:
            with self.subTest(case=case):
                path, value = self.operations()
                field = "newsletter_env" if name.startswith("NEWSLETTER") else "platform_env"
                if invalid is None:
                    value[field].pop(name)
                else:
                    value[field][name] = invalid
                path.write_text(json.dumps(value))
                with self.assertRaisesRegex(config.BootstrapError, code):
                    config.credentials(path, prepare.allowed_keys(ROOT))
        # Newsletter's operations routes may be configured before the daemon's channel.
        path, value = self.operations()
        for name in ("PLATFORM_OPS_TOKEN", keys):
            value["platform_env"].pop(name)
        path.write_text(json.dumps(value))
        self.assertEqual(config.credentials(path, prepare.allowed_keys(ROOT)), value)

    def test_migration_copies_opaque_state_without_deleting_source(self):
        source = self.base / "original"
        source.mkdir()
        (source / "opaque.db").write_bytes(b"synthetic private bytes")
        destination = self.base / "state"
        with (
            patch.object(host, "stopped_sources"),
            patch.object(os, "chown"),
            patch.object(os, "fchown"),
        ):
            host.migrate(destination, {"data": source}, SHA)
            host.migrate(destination, {"data": source}, SHA)
        self.assertEqual((source / "opaque.db").read_bytes(), b"synthetic private bytes")
        self.assertEqual(
            (destination / "newsletter/data/opaque.db").read_bytes(),
            b"synthetic private bytes",
        )
        self.assertEqual((destination / "platform").stat().st_mode & 0o777, 0o700)
        self.assertEqual((destination / "observer").stat().st_mode & 0o777, 0o700)
        self.assertEqual((destination / ".bootstrap-state.json").stat().st_mode & 0o777, 0o600)

    def test_migration_refuses_unknown_destination_and_symlinked_sources(self):
        destination = self.base / "state/newsletter/data"
        destination.mkdir(parents=True)
        sentinel = destination / "existing"
        sentinel.write_text("preserve")
        with (
            patch.object(os, "chown"),
            self.assertRaisesRegex(config.BootstrapError, "DESTINATION_STATE_CONFLICT"),
        ):
            host.migrate(self.base / "state", {}, SHA)
        self.assertEqual(sentinel.read_text(), "preserve")
        source = self.base / "linked"
        source.symlink_to(destination, target_is_directory=True)
        with self.assertRaisesRegex(config.BootstrapError, "HOST_SYMLINK_REFUSED"):
            host.migrate(self.base / "other-state", {"data": source}, SHA)

    def test_running_container_check_reads_only_mount_metadata(self):
        source = self.base / "source"
        responses = [
            CompletedProcess([], 0, b"abcdef\n", b""),
            CompletedProcess([], 0, json.dumps([{"Source": str(source)}]).encode(), b""),
        ]
        with (
            patch.object(shutil, "which", return_value="/usr/bin/docker"),
            patch.object(host, "command", side_effect=responses) as command,
            self.assertRaisesRegex(config.BootstrapError, "LEGACY_CONTAINER_STILL_RUNNING"),
        ):
            host.stopped_sources([source])
        self.assertEqual(command.call_args_list[1].args[0][2:4], ["--format", "{{json .Mounts}}"])

    def test_firewall_owns_one_chain_and_never_changes_ssh_or_existing_chains(self):
        for ipv6 in (False, True):
            rules = firewall.rules(ipv6, include_jump=True).decode()
            self.assertIn("-F PCLOUD-K3S", rules)
            self.assertNotIn("-F INPUT", rules)
            self.assertNotIn("--dport 22", rules)
            self.assertIn("6443,10250", rules)
            self.assertIn("--dport 8472", rules)
            self.assertEqual("10.42.0.0/16" in rules, not ipv6)
        result = CompletedProcess([], 0, b"-A PCLOUD-K3S -j ACCEPT\n", b"")
        with (
            patch.object(firewall, "command", return_value=result),
            self.assertRaisesRegex(config.BootstrapError, "FOREIGN_FIREWALL_CHAIN"),
        ):
            firewall.install()

    def test_secrets_use_private_stdin_and_same_ssa_manager_as_normal_releases(self):
        _, private = self.private()
        with patch.object(cluster, "kubectl") as kubectl:
            cluster.secrets(
                {"namespace": "personal-cloud", "fleet_host": "fleet.example.com"},
                private,
            )
        args = kubectl.call_args.args[0]
        self.assertEqual(
            args,
            ["apply", "--server-side", "--field-manager=personal-cloud", "-f", "-"],
        )
        self.assertNotIn(private["fleet_key"], " ".join(args))
        payload = json.loads(kubectl.call_args.kwargs["data"])
        self.assertEqual(len(payload["items"]), 4)
        self.assertTrue(all(resource["kind"] == "Secret" for resource in payload["items"]))

    def test_restore_job_is_the_backup_pod_running_restore_for_newsletter_only(self):
        runtime = prepare.render(ROOT, SHA, IMAGES)
        backup = next(
            item
            for item in runtime["items"]
            if item["kind"] == "CronJob" and item["metadata"]["name"] == "platform-backup"
        )
        job = cluster.restore_job(runtime, "personal-cloud")
        self.assertEqual(
            (job["kind"], job["metadata"]["name"], job["metadata"]["namespace"]),
            ("Job", "platform-restore", "personal-cloud"),
        )
        self.assertEqual(job["spec"]["backoffLimit"], 0)
        pod = job["spec"]["template"]["spec"]
        source = backup["spec"]["jobTemplate"]["spec"]["template"]["spec"]
        (container,) = pod["containers"]
        self.assertEqual(container["args"], ["restore"])
        self.assertEqual(container["image"], source["containers"][0]["image"])
        self.assertTrue(container["image"].endswith("@sha256:" + "c" * 64))
        variables = {item["name"]: item for item in container["env"]}
        self.assertEqual(variables["RESTORE_DATABASES"]["value"], "newsletter")
        self.assertEqual(
            variables["FLEET_REPORT_HMAC_KEY"]["valueFrom"],
            {
                "secretKeyRef": {
                    "name": "fleet-observer-settings",
                    "key": "FLEET_REPORT_HMAC_KEY",
                }
            },
        )
        self.assertIn("newsletter=/var/lib/newsletter/", variables["BACKUP_DATABASES"]["value"])
        self.assertEqual(pod["volumes"], source["volumes"])
        self.assertEqual(job["spec"]["template"]["metadata"]["labels"], {"app": "platform-restore"})
        # The rendered CronJob itself is unchanged.
        self.assertEqual(
            backup["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["args"],
            ["backup"],
        )
        with self.assertRaisesRegex(config.BootstrapError, "RESTORE_TEMPLATE_MISSING"):
            cluster.restore_job({"items": []}, "personal-cloud")

    def restore_run(self, statuses, log):
        bundle = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, bundle)
        (bundle / "runtime.json").write_text(json.dumps(prepare.render(ROOT, SHA, IMAGES)))
        calls = []

        def kubectl(args, *, data=None, timeout=60, check=True):
            calls.append((args, data))
            if args[2:4] == ["get", "job"]:
                return CompletedProcess(args, 0, json.dumps({"status": statuses.pop(0)}).encode(), b"")
            if args[2] == "logs":
                return CompletedProcess(args, 0, log.encode(), b"")
            return CompletedProcess(args, 0, b"", b"")

        with patch.object(cluster, "kubectl", side_effect=kubectl):
            try:
                return cluster.restore_state(bundle, "personal-cloud", sleep=lambda _: None), calls
            except config.BootstrapError as error:
                return str(error), calls

    def test_restore_state_waits_for_the_job_and_answers_its_outcome(self):
        line = json.dumps({"event": "vps_restore", "ok": True, "outcome": "restored", "rows": 3})
        outcome, calls = self.restore_run([{}, {"active": 1}, {"succeeded": 1}], "starting\n" + line + "\n")
        self.assertEqual(outcome, "restored")
        self.assertEqual(calls[0][0][2:5], ["delete", "job", "platform-restore"])
        self.assertEqual(calls[1][0], ["create", "-f", "-"])
        self.assertEqual(json.loads(calls[1][1])["metadata"]["name"], "platform-restore")
        self.assertEqual(sum(1 for args, _ in calls if args[2:4] == ["get", "job"]), 3)

    def test_a_failed_or_silent_restore_stops_the_install(self):
        failed = json.dumps({"event": "vps_restore", "ok": False, "code": "list_refused"})
        silent = "no line\n"
        unknown = json.dumps({"event": "vps_restore", "ok": True, "outcome": "guessed"})
        for statuses, log in (
            ([{"failed": 1}], failed),
            ([{"succeeded": 1}], silent),
            ([{"succeeded": 1}], unknown),
        ):
            with self.subTest(log=log):
                self.assertEqual(self.restore_run(statuses, log)[0], "STATE_RESTORE_FAILED")

    INSTALL_STEPS = (
        (install, "preflight", str(binaries.CONNECTOR)),
        (host, "ensure_host_lock", None),
        (host, "host_lock", contextlib.nullcontext()),
        (binaries, "install_connector", None),
        (host, "migrate", None),
        (host, "retire_legacy_runtime", None),
        (observer_policy, "install", None),
        (firewall, "install", None),
        (node_address, "install", None),
        (cluster, "start", None),
        (node_address, "wait_cluster", None),
        (node_address, "upstream_dns", False),
        (cluster, "foundation", None),
        (cluster, "secrets", None),
        (cluster, "restore_state", "nothing_recorded"),
        (cluster, "held_runtime", None),
        (node_address, "in_cluster_read", None),
        (node_address, "public_lookup", None),
        (cluster, "services", None),
        (host, "complete_bootstrap", None),
    )

    def patch_install_steps(self, stack, *, skip=(), record_order=None, forbid=False):
        steps = (
            ((install, "credentials", None), *self.INSTALL_STEPS)
            if forbid
            else ((host, "bootstrap_completed", False), *self.INSTALL_STEPS)
        )
        for module, name, result in steps:
            if name in skip:
                continue
            if forbid:
                stack.enter_context(patch.object(module, name, side_effect=AssertionError(name)))
            elif record_order is not None:

                def invoke(*args, _name=name, _result=result, **kwargs):
                    record_order.append(_name)
                    return _result

                stack.enter_context(patch.object(module, name, side_effect=invoke))
            else:
                stack.enter_context(patch.object(module, name, return_value=result))
        return [name for _, name, _ in steps if name not in skip]

    def test_orchestration_verifies_inputs_before_writes_and_finishes_held(self):
        bundle = self.bundle()
        private_path, _ = self.private()
        order = []
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(os, "geteuid", return_value=0))
            expected_order = self.patch_install_steps(stack, record_order=order)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                install.install(bundle, private_path)
        self.assertEqual(order, expected_order)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(events[-1]["status"], "complete_held")
        self.assertTrue(all(set(event) == {"event", "phase", "status"} for event in events))

    def test_the_install_holds_the_host_lock_and_a_busy_host_changes_nothing(self):
        bundle = self.bundle()
        private_path, _ = self.private()
        lock = self.base / "lib/personal-cloud/host.lock"
        held: list[bool] = []

        def takable() -> bool:
            descriptor = os.open(lock, os.O_RDONLY)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            finally:
                os.close(descriptor)
            return True

        order: list[str] = []
        with contextlib.ExitStack() as stack:
            for target, name, value in (
                (os, "geteuid", lambda: 0),
                (os, "chown", lambda *args: None),
                (os, "fchown", lambda *args: None),
                (host, "HOST_LOCK", lock),
                (host, "LOCK_UID", os.getuid()),
            ):
                stack.enter_context(patch.object(target, name, value))
            # The real lock, and the first change inside it notes whether another party could take it then.
            steps = self.patch_install_steps(
                stack, skip=("ensure_host_lock", "host_lock", "install_connector"), record_order=order
            )
            stack.enter_context(
                patch.object(binaries, "install_connector", side_effect=lambda versions: held.append(takable()))
            )
            with contextlib.redirect_stdout(io.StringIO()):
                install.install(bundle, private_path)
            # Made (root's empty 0644 file), held from the first change to the completion marker, let go after.
            self.assertEqual((lock.read_bytes(), lock.stat().st_mode & 0o777), (b"", 0o644))
            self.assertEqual((held, order), ([False], steps))
            self.assertTrue(takable())
            # Held elsewhere (a converge, recovery or the upgrade helper): refused once the inputs are verified, before
            # the first change.
            descriptor = os.open(lock, os.O_RDONLY)
            self.addCleanup(os.close, descriptor)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            order.clear()
            with (
                contextlib.redirect_stdout(io.StringIO()),
                self.assertRaisesRegex(config.BootstrapError, "BOOTSTRAP_HOST_BUSY"),
            ):
                install.install(bundle, private_path)
            self.assertEqual((held, order), ([False], ["bootstrap_completed", "preflight"]))

    def test_completed_bootstrap_is_a_noop_after_release_activation(self):
        bundle = self.bundle()
        output = io.StringIO()
        with (
            contextlib.ExitStack() as stack,
            patch.object(os, "geteuid", return_value=0),
            patch.object(host, "bootstrap_completed", return_value=True) as completed,
            contextlib.redirect_stdout(output),
        ):
            self.patch_install_steps(stack, forbid=True)
            install.install(bundle, self.base / "removed-credentials.json")
        completed.assert_called_once_with(config.checksum(bundle / "manifest.json"))
        self.assertEqual(
            json.loads(output.getvalue()),
            {
                "event": "vps_bootstrap",
                "phase": "bootstrap",
                "status": "already_initialized",
            },
        )

    def test_services_failure_does_not_mark_success_and_same_bundle_can_retry(self):
        bundle = self.bundle()
        private_path, _ = self.private()
        with (
            contextlib.ExitStack() as stack,
            patch.object(os, "geteuid", return_value=0),
            patch.object(host, "complete_bootstrap") as complete,
            patch.object(
                cluster,
                "services",
                side_effect=[config.BootstrapError("SYNTHETIC_FAILURE"), None],
            ) as services,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.patch_install_steps(stack, skip={"services", "complete_bootstrap"})
            with self.assertRaisesRegex(config.BootstrapError, "SYNTHETIC_FAILURE"):
                install.install(bundle, private_path)
            complete.assert_not_called()
            install.install(bundle, private_path)
        self.assertEqual(services.call_count, 2)
        complete.assert_called_once_with(config.checksum(bundle / "manifest.json"))

    def test_connector_ready_failure_prevents_marker_until_retry_succeeds(self):
        bundle = self.bundle()
        private_path, _ = self.private()
        connector_directory = self.base / "cloudflared"
        connector_directory.mkdir()

        def path(value):
            if value == "/etc/cloudflared":
                return connector_directory
            return Path(value)

        with (
            contextlib.ExitStack() as stack,
            patch.object(os, "geteuid", return_value=0),
            patch.object(host, "complete_bootstrap") as complete,
            patch.object(cluster, "Path", side_effect=path),
            patch.object(cluster, "directory"),
            patch.object(cluster, "write_file"),
            patch.object(
                cluster,
                "command",
                side_effect=[
                    None,
                    config.BootstrapError("SYSTEM_COMMAND_FAILED"),
                    None,
                    None,
                ],
            ) as command,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.patch_install_steps(stack, skip={"services", "complete_bootstrap"})
            with self.assertRaisesRegex(config.BootstrapError, "SYSTEM_COMMAND_FAILED"):
                install.install(bundle, private_path)
            complete.assert_not_called()
            startup = command.call_args_list[-1]
            self.assertEqual(
                startup.args[0],
                [
                    "systemctl",
                    "enable",
                    "--now",
                    "cloudflared-platform@a.service",
                    "cloudflared-platform-upgrade.path",
                ],
            )
            self.assertGreater(startup.kwargs["timeout"], 15)
            install.install(bundle, private_path)
        complete.assert_called_once_with(config.checksum(bundle / "manifest.json"))

    def test_fresh_install_writes_only_the_slot_connector_units(self):
        bundle = self.bundle()
        _, private = self.private()
        connector_directory = self.base / "cloudflared"
        connector_directory.mkdir()

        def path(value):
            return connector_directory if value == "/etc/cloudflared" else Path(value)

        with (
            patch.object(cluster, "Path", side_effect=path),
            patch.object(cluster, "directory"),
            patch.object(cluster, "write_file") as write_file,
            patch.object(cluster, "command") as command,
        ):
            cluster.services(bundle, private, "/usr/local/libexec/personal-cloud/cloudflared")
        units = [
            Path(entry.args[0]).name
            for entry in write_file.call_args_list
            if Path(entry.args[0]).parent == Path("/etc/systemd/system")
        ]
        # The bundle keeps the legacy single unit for hosts installed before the slots; a fresh host never gets it.
        self.assertTrue((bundle / "units/cloudflared-platform.service").is_file())
        self.assertEqual(
            units,
            [
                "cloudflared-platform@.service",
                "cloudflared-platform-upgrade.path",
                "cloudflared-platform-upgrade.service",
            ],
        )
        self.assertEqual(
            [entry.args[0] for entry in command.call_args_list],
            [
                ["systemctl", "daemon-reload"],
                [
                    "systemctl",
                    "enable",
                    "--now",
                    "cloudflared-platform@a.service",
                    "cloudflared-platform-upgrade.path",
                ],
            ],
        )
        # A bundle without the upgrade helper lays down no bridge.
        self.assertFalse(any(Path(entry.args[0]).name == "protocol" for entry in write_file.call_args_list))

    def test_the_bundle_cli_refuses_to_render_without_the_upgrade_helper_or_the_host_agent(self):
        output = self.base / "cli-bundle"
        argv = ["prepare.py", "--sha", SHA, "--newsletter-image", IMAGES["newsletter"]]
        argv += ["--platform-image", IMAGES["platform"], "--output", str(output)]
        helper, agent, units, policy = (
            self.base / name for name in ("connector-upgrade", "host-agent", "units", "trust-policy.json")
        )
        inputs = {
            "--connector-upgrade": str(helper),
            "--host-agent": str(agent),
            "--host-agent-units": str(units),
            "--trust-policy": str(policy),
            "--sequence": "4242",
        }
        for missing in inputs:
            given = [part for flag, value in inputs.items() if flag != missing for part in (flag, value)]
            with (
                patch.object(sys, "argv", [*argv, *given]),
                patch.object(prepare, "prepare") as render,
                contextlib.redirect_stderr(io.StringIO()) as errors,
                self.assertRaises(SystemExit) as stopped,
            ):
                prepare.main()
            self.assertEqual(stopped.exception.code, 2)
            self.assertIn(missing, errors.getvalue())
            render.assert_not_called()
        self.assertFalse(output.exists())
        given = [part for item in inputs.items() for part in item]
        with (
            patch.object(sys, "argv", [*argv, *given]),
            patch.object(prepare, "prepare") as render,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(prepare.main(), 0)
        self.assertEqual(
            render.call_args.kwargs,
            {"helper": helper, "agent": agent, "agent_units": units, "policy": policy, "sequence": 4242},
        )
        # A sequence that is not the define's form is refused before anything renders.
        with (
            patch.object(sys, "argv", [*argv, *given[:-1], "04242"]),
            patch.object(prepare, "prepare") as render,
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            self.assertEqual(prepare.main(), 1)
        render.assert_not_called()
        self.assertEqual(json.loads(printed.getvalue()), {"event": "bootstrap_prepare", "status": "failed"})

    def test_fresh_install_lays_down_the_upgrade_bridge_once_its_watch_runs(self):
        helper = self.base / "connector-upgrade"
        helper.write_bytes(b"synthetic connector-upgrade helper")
        bundle = self.bundle(helper)
        self.assertEqual((bundle / "installer/connector-upgrade").stat().st_mode & 0o777, 0o755)
        self.assertEqual(
            config.read_json(bundle / "manifest.json")["files"]["installer/connector-upgrade"],
            config.checksum(helper),
        )
        _, private = self.private()
        connector_directory = self.base / "cloudflared"
        connector_directory.mkdir()
        steps = []

        def path(value):
            return connector_directory if value == "/etc/cloudflared" else Path(value)

        def write_file(target, content, **options):
            steps.append(("write", str(target), options.get("mode"), content))

        def directory(target, **options):
            steps.append(("directory", str(target), options.get("uid", 0), options.get("gid", 0), options["mode"]))

        with (
            patch.object(cluster, "Path", side_effect=path),
            patch.object(cluster, "directory", side_effect=directory),
            patch.object(cluster, "write_file", side_effect=write_file),
            patch.object(cluster, "command", side_effect=lambda argv, **options: steps.append(("run", *argv[1:3]))),
        ):
            cluster.services(bundle, private, "/usr/local/libexec/personal-cloud/cloudflared")
        written = {step[1]: step for step in steps if step[0] == "write"}
        helper_path = "/usr/local/libexec/personal-cloud/connector-upgrade"
        self.assertEqual(written[helper_path][2:], (0o755, b"synthetic connector-upgrade helper"))
        control = "/var/lib/personal-cloud/connector-upgrade"
        self.assertIn(("directory", control + "/request", 10001, 10001, 0o700), steps)
        self.assertIn(("directory", control + "/status", 0, 10001, 0o750), steps)
        self.assertIn(("directory", control + "/state", 0, 0, 0o700), steps)
        # The history and then the marker, only once the slot and its watch run.
        enabled = steps.index(("run", "enable", "--now"))
        self.assertEqual(
            [step[1] for step in steps[enabled + 1 :]],
            [control + "/state/committed.json", control + "/status/protocol"],
        )
        pinned = config.read_json(bundle / "versions.json")["cloudflared"]
        self.assertEqual(
            json.loads(written[control + "/state/committed.json"][3]),
            {
                "committed": [{"sha256": pinned["linux_amd64_sha256"], "version": pinned["version"]}],
                "protocol": "connector-upgrade-v1",
            },
        )
        self.assertEqual(written[control + "/status/protocol"][2:], (0o644, b"connector-upgrade-v1\n"))

    def test_upgrade_units_run_the_static_helper_sandboxed_and_bounded(self):
        bundle = self.bundle()
        watch = (bundle / "units/cloudflared-platform-upgrade.path").read_text()
        service = (bundle / "units/cloudflared-platform-upgrade.service").read_text()
        self.assertIn("PathChanged=/var/lib/personal-cloud/connector-upgrade/request/request.json\n", watch)
        for line in (
            "ExecStart=/usr/local/libexec/personal-cloud/connector-upgrade\n",
            "TimeoutStartSec=480\n",
            "StartLimitIntervalSec=600\n",
            "StartLimitBurst=6\n",
            "ProtectSystem=strict\n",
            "NoNewPrivileges=true\n",
            "ReadWritePaths=/usr/local/libexec/personal-cloud\n",
            "ReadWritePaths="
            + " ".join(f"/var/lib/personal-cloud/connector-upgrade/{d}" for d in ("status", "state"))
            + "\n",
        ):
            self.assertIn(line, service)
        # StartLimit belongs to [Unit]; the request directory is the daemon's and the helper only reads it.
        self.assertLess(service.index("StartLimitBurst"), service.index("[Service]"))
        self.assertNotIn("python3", service)
        self.assertNotIn("connector-upgrade/request\n", service)
        # A fixed PATH (its children are systemctl by absolute path), and the host lock left readable: no unit line
        # hides /var/lib from the helper, which opens the lock read-only.
        self.assertEqual(
            [line for line in service.splitlines() if line.startswith("Environment=")],
            ["Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
        )
        for setting in ("InaccessiblePaths", "TemporaryFileSystem", "ProtectSystem=full", "StateDirectory"):
            self.assertNotIn(setting, service)
        self.assertEqual(host.HOST_LOCK, Path("/var/lib/personal-cloud/host.lock"))

    def test_the_host_lock_is_created_once_and_held_read_only_without_waiting(self):
        lock = self.base / "lib/personal-cloud/host.lock"
        with (
            patch.object(host, "HOST_LOCK", lock),
            patch.object(host, "LOCK_UID", os.getuid()),
            patch.object(os, "chown"),
            patch.object(os, "fchown") as fchown,
        ):
            host.ensure_host_lock()
            self.assertEqual((lock.read_bytes(), lock.stat().st_mode & 0o777), (b"", 0o644))
            self.assertEqual(lock.parent.stat().st_mode & 0o777, 0o755)
            self.assertEqual(fchown.call_args.args[1:], (os.getuid(), os.getuid()))
            # One already there is left alone.
            lock.chmod(0o600)
            host.ensure_host_lock()
            self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
            with host.host_lock("SYNTHETIC_BUSY") as descriptor:
                # Read-only and close-on-exec: no child a run starts holds it.
                self.assertEqual(os.get_inheritable(descriptor), False)
                self.assertEqual(fcntl.fcntl(descriptor, fcntl.F_GETFL) & os.O_ACCMODE, os.O_RDONLY)
                # Another holder (here this process's own second open, a separate lock) is refused at once.
                with self.assertRaisesRegex(config.BootstrapError, "SYNTHETIC_BUSY"), host.host_lock("SYNTHETIC_BUSY"):
                    pass
                # A child process cannot take it either.
                probe = "import fcntl as f, os, sys; f.flock(os.open(sys.argv[1], os.O_RDONLY), f.LOCK_EX | f.LOCK_NB)"
                self.assertNotEqual(
                    subprocess.run(
                        [sys.executable, "-c", probe, str(lock)], capture_output=True, check=False
                    ).returncode,
                    0,
                )
            with host.host_lock("SYNTHETIC_BUSY"):
                pass
        # Missing, a symlink, a directory, a FIFO or another owner's file: never waited on, never followed.
        other = self.base / "other"
        other.write_bytes(b"")
        cases = {
            "missing": lambda: None,
            "symlink": lambda: lock.symlink_to(other),
            "directory": lambda: lock.mkdir(),
            "fifo": lambda: os.mkfifo(lock),
        }
        for name, spoil in cases.items():
            with self.subTest(name):
                if lock.is_dir() and not lock.is_symlink():
                    lock.rmdir()
                elif lock.exists() or lock.is_symlink():
                    lock.unlink()
                spoil()
                with (
                    patch.object(host, "HOST_LOCK", lock),
                    patch.object(host, "LOCK_UID", os.getuid()),
                    self.assertRaises(config.BootstrapError) as raised,
                    host.host_lock("SYNTHETIC_BUSY"),
                ):
                    pass
                self.assertIn(str(raised.exception), {"HOST_LOCK_INVALID", "HOST_SYMLINK_REFUSED"})
        other.chmod(0o644)
        with (
            patch.object(host, "HOST_LOCK", other),
            patch.object(host, "LOCK_UID", os.getuid() + 1),
            self.assertRaisesRegex(config.BootstrapError, "HOST_LOCK_INVALID"),
            host.host_lock("SYNTHETIC_BUSY"),
        ):
            pass

    def test_cluster_start_and_held_runtime_verify_kubeconfig_and_rollouts(self):
        bundle = self.bundle()
        kubeconfig = self.base / "k3s.yaml"
        kubeconfig.write_text("apiVersion: v1\n")
        kubeconfig.chmod(0o600)

        with (
            patch.object(cluster, "KUBECONFIG", str(kubeconfig)),
            patch.object(cluster, "pinned_binary") as pinned,
            patch.object(cluster, "directory") as mkdir,
            patch.object(cluster, "write_file") as write_file,
            patch.object(cluster, "command") as cmd,
            patch.object(cluster.time, "sleep"),
            patch.object(
                cluster,
                "kubectl",
                side_effect=[
                    CompletedProcess([], 1, b"", b""),
                    CompletedProcess([], 0, b"ok", b""),
                ],
            ) as kubectl_mock,
        ):
            cluster.start(bundle)
            pinned.assert_called_once()
            mkdir.assert_called_once_with("/etc/rancher/k3s", mode=0o700)
            self.assertEqual(write_file.call_count, 4)
            self.assertEqual(cmd.call_count, 2)
            self.assertEqual(kubectl_mock.call_count, 2)

        kubeconfig.chmod(0o644)
        with (
            patch.object(cluster, "KUBECONFIG", str(kubeconfig)),
            patch.object(cluster, "pinned_binary"),
            patch.object(cluster, "directory"),
            patch.object(cluster, "write_file"),
            patch.object(cluster, "command"),
            patch.object(cluster, "kubectl", return_value=CompletedProcess([], 0, b"ok", b"")),
            self.assertRaisesRegex(config.BootstrapError, "KUBECONFIG_NOT_PRIVATE"),
        ):
            cluster.start(bundle)

        with (
            patch.object(cluster, "pinned_binary"),
            patch.object(cluster, "directory"),
            patch.object(cluster, "write_file"),
            patch.object(cluster, "command"),
            patch.object(cluster.time, "monotonic", side_effect=[100.0, 101.0, 300.0]),
            patch.object(cluster.time, "sleep"),
            patch.object(cluster, "kubectl", return_value=CompletedProcess([], 1, b"", b"")),
            self.assertRaisesRegex(config.BootstrapError, "K3S_READY_TIMEOUT"),
        ):
            cluster.start(bundle)

        with (
            patch.object(cluster, "apply") as apply_mock,
            patch.object(cluster, "kubectl") as rollout_mock,
        ):
            cluster.held_runtime(bundle, "personal-cloud")
            apply_mock.assert_called_once()
            rollout_mock.assert_called_once_with(
                [
                    "-n",
                    "personal-cloud",
                    "rollout",
                    "status",
                    "deployment/newsletter",
                    "--timeout=300s",
                ],
                timeout=330,
            )

    def test_completion_marker_is_atomic_root_owned_and_rejects_other_bundles(self):
        marker = self.base / "completion.json"
        original_stat = Path.stat
        marker_owner = 0

        def stat(path, *, follow_symlinks=True):
            attributes = original_stat(path, follow_symlinks=follow_symlinks)
            if path == marker:
                values = list(attributes)
                values[4] = marker_owner
                return os.stat_result(values)
            return attributes

        with (
            patch.object(host, "COMPLETION_MARKER", marker),
            patch.object(os, "fchown") as ownership,
        ):
            self.assertFalse(host.bootstrap_completed("a" * 64))
            host.complete_bootstrap("a" * 64)
            ownership.assert_called_once()
            self.assertEqual(ownership.call_args.args[1:], (0, 0))
            self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
            self.assertFalse(list(self.base.glob(".personal-cloud-*")))
            with patch.object(Path, "stat", stat):
                self.assertTrue(host.bootstrap_completed("a" * 64))
                with self.assertRaisesRegex(
                    config.BootstrapError,
                    "BOOTSTRAP_ALREADY_INITIALIZED_DIFFERENT_BUNDLE",
                ):
                    host.bootstrap_completed("b" * 64)
                marker_owner = 10001
                with self.assertRaisesRegex(config.BootstrapError, "BOOTSTRAP_COMPLETION_MARKER_INVALID"):
                    host.bootstrap_completed("a" * 64)
                marker_owner = 0
                marker.chmod(0o644)
                with self.assertRaisesRegex(config.BootstrapError, "BOOTSTRAP_COMPLETION_MARKER_INVALID"):
                    host.bootstrap_completed("a" * 64)

    def test_optional_services_connector_token_writes_tunnel_secret_and_scales_runtime_deployment(self):
        runtime = prepare.render(ROOT, SHA, IMAGES)
        tunnels = [
            item
            for item in runtime["items"]
            if item["kind"] == "Deployment" and item["metadata"]["name"] == "platform-services-tunnel"
        ]
        self.assertEqual(len(tunnels), 1)
        deployment = tunnels[0]
        self.assertEqual(deployment["metadata"]["namespace"], "personal-cloud")
        self.assertEqual(deployment["spec"]["replicas"], 2)
        self.assertEqual(deployment["spec"]["strategy"]["rollingUpdate"]["maxUnavailable"], 0)
        container = deployment["spec"]["template"]["spec"]["containers"][0]
        self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])
        self.assertEqual(
            container["env"][0]["valueFrom"]["secretKeyRef"],
            {"name": "platform-services-tunnel", "key": "token", "optional": False},
        )

        allowed = prepare.allowed_keys(ROOT)
        path, private = self.private()
        accepted_without = config.credentials(path, allowed)
        self.assertNotIn("services_connector_token", accepted_without)
        with patch.object(cluster, "apply") as apply_mock:
            cluster.secrets(
                {"namespace": "personal-cloud", "fleet_host": "fleet.example.invalid"},
                accepted_without,
            )
        self.assertNotIn(
            "platform-services-tunnel",
            {item["metadata"]["name"] for item in apply_mock.call_args.args[0]["items"]},
        )

        bundle = self.base / "tunnel-bundle"
        with patch.object(prepare, "render", return_value=runtime):
            prepare.prepare(ROOT, SHA, IMAGES, bundle)

        with (
            patch.object(cluster, "apply") as apply_mock,
            patch.object(cluster, "kubectl") as rollout_mock,
        ):
            cluster.held_runtime(bundle, "personal-cloud", services_tunnel_enabled=False)
            applied_tunnel = next(
                item
                for item in apply_mock.call_args.args[0]["items"]
                if item["kind"] == "Deployment" and item["metadata"]["name"] == "platform-services-tunnel"
            )
            self.assertEqual(applied_tunnel["spec"]["replicas"], 0)
            self.assertFalse(
                any("deployment/platform-services-tunnel" in call.args[0] for call in rollout_mock.call_args_list)
            )

        private["services_connector_token"] = "s" * 80
        path.write_text(json.dumps(private))
        accepted_with = config.credentials(path, allowed)
        self.assertEqual(accepted_with["services_connector_token"], "s" * 80)
        with patch.object(cluster, "apply") as apply_mock:
            cluster.secrets(
                {"namespace": "personal-cloud", "fleet_host": "fleet.example.invalid"},
                accepted_with,
            )
        tunnel_secrets = [
            item
            for item in apply_mock.call_args.args[0]["items"]
            if item["metadata"]["name"] == "platform-services-tunnel"
        ]
        import base64

        self.assertEqual(len(tunnel_secrets), 1)
        self.assertEqual(
            tunnel_secrets[0]["data"],
            {"token": base64.b64encode(("s" * 80).encode()).decode()},
        )

        with (
            patch.object(cluster, "apply") as apply_mock,
            patch.object(cluster, "kubectl") as rollout_mock,
        ):
            cluster.held_runtime(bundle, "personal-cloud", services_tunnel_enabled=True)
            applied_tunnel = next(
                item
                for item in apply_mock.call_args.args[0]["items"]
                if item["kind"] == "Deployment" and item["metadata"]["name"] == "platform-services-tunnel"
            )
            self.assertEqual(applied_tunnel["spec"]["replicas"], 2)
            self.assertTrue(
                any("deployment/platform-services-tunnel" in call.args[0] for call in rollout_mock.call_args_list)
            )

        private["services_connector_token"] = "bad\ntoken"
        path.write_text(json.dumps(private))
        with self.assertRaisesRegex(config.BootstrapError, "SERVICES_CONNECTOR_CREDENTIAL_INVALID"):
            config.credentials(path, allowed)

    def test_legacy_units_are_disabled_after_preservation_without_removing_state(self):
        responses = [
            CompletedProcess([], 0, b"loaded\n", b""),
            CompletedProcess([], 1, b"not-found\n", b""),
            CompletedProcess([], 0, b"", b""),
        ]
        with patch.object(host, "command", side_effect=responses) as command:
            host.retire_legacy_runtime()
        self.assertEqual(
            command.call_args_list[-1].args[0],
            ["systemctl", "disable", "--now", "docker.socket"],
        )
        self.assertTrue(all("rm" not in call.args[0] for call in command.call_args_list))


if __name__ == "__main__":
    unittest.main()
