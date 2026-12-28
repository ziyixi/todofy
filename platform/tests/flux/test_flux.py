"""Flux's manifests (platform/flux) hold the access and the trust their README states. kubectl only renders them."""

import json
import os
import re
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path
from shutil import copytree

import yaml

ROOT = Path(__file__).absolute().parents[2]
SYSTEM = "flux-system"
CONTROLLERS = {"source-controller", "kustomize-controller"}
PLATFORM_IMAGE = "ghcr.io/ziyixi/todofy-platform"


def rendered(name: str, *, bundle: str | None = None) -> list[dict]:
    # kustomize refuses a file that a symlink (Bazel's runfiles) places outside its root.
    with tempfile.TemporaryDirectory() as directory:
        tree = copytree(ROOT / "flux" / name, Path(directory) / name)
        if bundle is not None:
            (tree / "bundle.json").write_text(bundle, encoding="utf-8")
        result = subprocess.run(["kubectl", "kustomize", str(tree)], capture_output=True, text=True, check=True)
    return [item for item in yaml.safe_load_all(result.stdout) if item]


def containers(value: object) -> list[dict]:
    """Every container a manifest starts, init containers too."""
    if isinstance(value, list):
        return [found for item in value for found in containers(item)]
    if not isinstance(value, dict):
        return []
    own = [*value.get("initContainers", []), *value.get("containers", [])]
    return [item for item in own if "image" in item] + [found for item in value.values() for found in containers(item)]


class Flux(unittest.TestCase):
    controllers: list[dict]
    releases: list[dict]

    @classmethod
    def setUpClass(cls) -> None:
        cls.controllers, cls.releases = rendered("controllers"), rendered("releases")

    def of(self, kind: str) -> list[dict]:
        return [item for item in [*self.controllers, *self.releases] if item["kind"] == kind]

    def test_the_observers_list_of_workloads_is_the_only_cluster_wide_grant(self):
        (grant,), (binding,) = self.of("ClusterRole"), self.of("ClusterRoleBinding")
        self.assertEqual(
            {
                (group, resource, *rule["verbs"])
                for rule in grant["rules"]
                for group in rule["apiGroups"]
                for resource in rule["resources"]
            },
            {
                ("apps", "deployments", "list"),
                ("batch", "cronjobs", "list"),
                ("", "pods", "list"),
                ("metrics.k8s.io", "pods", "list"),
            },
        )
        self.assertFalse(any({"nonResourceURLs", "resourceNames"} & set(rule) for rule in grant["rules"]))
        self.assertEqual(
            (binding["roleRef"]["kind"], binding["roleRef"]["name"]), ("ClusterRole", grant["metadata"]["name"])
        )
        self.assertEqual(
            binding["subjects"],
            [{"kind": "ServiceAccount", "name": "platform-observer", "namespace": "personal-cloud"}],
        )

    def test_the_controllers_and_the_releases_hold_only_what_they_need_in_the_namespaces_they_act_in(self):
        roles = {(item["metadata"]["namespace"], item["metadata"]["name"]): item for item in self.of("Role")}
        held: dict[str, set[tuple[str, str]]] = {}
        for binding in self.of("RoleBinding"):
            self.assertEqual(binding["roleRef"]["kind"], "Role")
            if binding["metadata"]["name"] == "flux-observer":
                continue  # test_fleet_shows_whether_each_release_arrived
            for subject in binding["subjects"]:
                self.assertEqual((subject["kind"], subject["namespace"]), ("ServiceAccount", SYSTEM))
                held.setdefault(subject["name"], set()).add(
                    (binding["metadata"]["namespace"], binding["roleRef"]["name"])
                )
        # The controllers' own grants stay in their namespace; a release's stay in the one it is applied to.
        for name in CONTROLLERS:
            self.assertEqual({namespace for namespace, _ in held[name]}, {SYSTEM})
        appliers = {item["spec"]["serviceAccountName"] for item in self.of("Kustomization")}
        self.assertEqual(set(held) - CONTROLLERS, appliers)
        for name in appliers:
            self.assertNotIn(SYSTEM, {namespace for namespace, _ in held[name]})
            for key in held[name]:
                for rule in roles[key]["rules"]:
                    self.assertNotIn("*", [*rule["apiGroups"], *rule["resources"], *rule["verbs"]])
                    self.assertFalse(
                        {"secrets", "serviceaccounts", "roles", "rolebindings", "pods/exec"} & set(rule["resources"])
                    )
        impersonated = [
            rule for role in roles.values() for rule in role["rules"] if {"impersonate", "*"} & set(rule["verbs"])
        ]
        for rule in impersonated:
            if rule["apiGroups"] == [""]:
                self.assertEqual((rule["resources"], rule["verbs"]), (["serviceaccounts"], ["impersonate"]))
                self.assertEqual(set(rule["resourceNames"]), appliers)
            else:
                self.assertTrue(all(group.endswith(".fluxcd.io") for group in rule["apiGroups"]))

    def test_both_settings_revisions_render_to_the_single_bootstrapped_map(self):
        name = "settings-newsletter"
        (seed,) = (cm for cm in self.of("ConfigMap") if cm["metadata"]["name"] == name)
        self.assertNotIn("data", seed)
        self.assertNotIn("binaryData", seed)
        (account,) = (sa for sa in self.of("ServiceAccount") if sa["metadata"]["name"] == name)
        self.assertFalse(account["automountServiceAccountToken"])
        self.assertEqual(account["metadata"]["namespace"], SYSTEM)
        (role,) = (role for role in self.of("Role") if role["metadata"]["name"] == "flux-newsletter-settings")
        self.assertEqual(role["metadata"]["namespace"], "personal-cloud")
        self.assertEqual(
            role["rules"],
            [{"apiGroups": [""], "resources": ["configmaps"], "resourceNames": [name], "verbs": ["get", "patch"]}],
        )
        for revision in ["a", "b"]:
            bundle = json.dumps(
                {"revision": revision * 40, "files": {"sample": "合成 " + revision}}, ensure_ascii=False
            )
            (target,) = rendered(name, bundle=bundle)
            self.assertEqual(target["kind"], "ConfigMap")
            self.assertEqual(target["metadata"], {"name": name, "namespace": "personal-cloud"})
            self.assertEqual(seed["metadata"]["namespace"], target["metadata"]["namespace"])
            self.assertEqual(target["data"], {"bundle.json": bundle})

    def test_the_controllers_are_pinned_confined_and_shown_in_fleet(self):
        deployments = {item["metadata"]["name"]: item for item in self.of("Deployment")}
        self.assertEqual(set(deployments), CONTROLLERS)
        for name, item in deployments.items():
            pod = item["spec"]["template"]
            (container,) = pod["spec"]["containers"]
            self.assertRegex(container["image"], rf"^ghcr\.io/fluxcd/{name}:v[0-9.]+@sha256:[0-9a-f]{{64}}$")
            self.assertIn("--watch-all-namespaces=false", container["args"])
            alias = item["metadata"]["labels"]["fleet.ziyixi.science/workload"]
            self.assertEqual(pod["metadata"]["labels"]["fleet.ziyixi.science/workload"], alias)
            self.assertEqual(item["metadata"]["labels"]["app.kubernetes.io/part-of"], "platform")
        (container,) = deployments["kustomize-controller"]["spec"]["template"]["spec"]["containers"]
        for flag in ("--no-cross-namespace-refs=true", "--no-remote-bases=true", "--default-service-account=default"):
            self.assertIn(flag, container["args"])

    def test_every_release_file_is_applied(self):
        # catalog.py writes one for each app with a `[deployment]`, and its line in the kustomization; only
        # releases.yaml and settings-newsletter.yaml are written by hand.
        directory = ROOT / "flux/releases"
        listed = yaml.safe_load((directory / "kustomization.yaml").read_text())["resources"]
        self.assertEqual(listed, sorted(item.name for item in directory.glob("*.yaml") if item.stem != "kustomization"))

    def test_what_an_apply_deletes_is_gone_from_the_releases(self):
        # The private code that applies the directory refuses such an entry too, but only once it is on main.
        path = ROOT / "flux/releases/removed.toml"
        entries = tomllib.loads(path.read_text()) if path.exists() else {}
        # Nor may it be a claim or a volume that the bootstrap still declares: a wrong name would take a live one.
        storage = yaml.safe_load_all((ROOT / "k3s/bootstrap/storage.yaml").read_text())
        held = {f"{item['kind']}/{item['metadata']['name']}" for item in [*self.releases, *storage]}
        for entry, reason in entries.items():
            with self.subTest(entry=entry):
                self.assertRegex(
                    entry, r"^(Kustomization|OCIRepository|PersistentVolumeClaim|PersistentVolume)/[a-z0-9][-a-z0-9]*$"
                )
                self.assertNotIn(entry, held)
                self.assertTrue(reason.strip())

    def test_fleet_shows_whether_each_release_arrived(self):
        for item in self.of("Kustomization"):
            labels, name = item["metadata"]["labels"], item["metadata"]["name"]
            self.assertEqual(labels["fleet.ziyixi.science/workload"], f"{name}-delivery")
            owner = {"k3s": "platform", "settings-newsletter": "newsletter"}.get(name, name)
            self.assertEqual(labels["app.kubernetes.io/part-of"], owner)
        (binding,) = (item for item in self.of("RoleBinding") if item["metadata"]["name"] == "flux-observer")
        observer = {"kind": "ServiceAccount", "name": "platform-observer", "namespace": "personal-cloud"}
        self.assertEqual((binding["metadata"]["namespace"], binding["subjects"]), (SYSTEM, [observer]))
        (role,) = (item for item in self.of("Role") if item["metadata"]["name"] == binding["roleRef"]["name"])
        self.assertEqual({verb for rule in role["rules"] for verb in rule["verbs"]}, {"list"})

    def test_every_release_requires_its_own_main_workflow_identity(self):
        sources = {item["metadata"]["name"]: item["spec"] for item in self.of("OCIRepository")}
        kustomizations = {item["metadata"]["name"]: item["spec"] for item in self.of("Kustomization")}
        # K3s's version travels with the platform's release, applied by the one identity that may write its Job.
        self.assertEqual(set(kustomizations), {*sources, "k3s"})
        k3s = kustomizations["k3s"]
        self.assertEqual(k3s["sourceRef"], {"kind": "OCIRepository", "name": "platform"})
        self.assertEqual((k3s["path"], k3s["targetNamespace"]), ("./host-upgrade", "host-upgrade"))
        self.assertEqual(
            {name for name, spec in kustomizations.items() if spec["serviceAccountName"] == "host-upgrade"}, {"k3s"}
        )
        self.assertIn("settings-newsletter", sources)
        for name, source in sources.items():
            with self.subTest(release=name):
                self.assertNotIn("insecure", source)
                settings = name == "settings-newsletter"
                self.assertEqual(source["ref"], {"tag": name if settings else "release-" + name})
                self.assertEqual(source["verify"]["provider"], "cosign")
                (identity,) = source["verify"]["matchOIDCIdentity"]
                self.assertTrue(re.search(identity["issuer"], "https://token.actions.githubusercontent.com"))
                workflow = "https://github.com/ziyixi/todofy/.github/workflows/"
                expected = "settings.yml" if settings else "deploy.yml"
                self.assertTrue(re.search(identity["subject"], workflow + expected + "@refs/heads/main"))
                for other in {"ci.yml", "deploy.yml", "settings.yml"} - {expected}:
                    self.assertIsNone(re.search(identity["subject"], workflow + other + "@refs/heads/main"))
                for ref in ("refs/heads/main2", "refs/pull/1/merge"):
                    self.assertIsNone(re.search(identity["subject"], workflow + expected + "@" + ref))
                self.assertIsNone(
                    re.search(identity["subject"], "https://evil.example/" + workflow + expected + "@refs/heads/main")
                )
                spec = kustomizations[name]
                self.assertEqual(spec["sourceRef"], {"kind": "OCIRepository", "name": name})
                self.assertEqual(
                    (spec["prune"], spec["deletionPolicy"], spec["wait"]), (not settings, "Orphan", not settings)
                )
                if settings:
                    self.assertEqual(source["url"], "oci://" + PLATFORM_IMAGE)
                    self.assertEqual(spec["serviceAccountName"], name)
                    self.assertEqual((spec["targetNamespace"], spec["path"]), ("personal-cloud", "./"))

    def test_only_the_settings_applier_gets_the_named_role(self):
        name = "settings-newsletter"
        bindings = [
            b
            for b in self.of("RoleBinding")
            if b["roleRef"]["name"] == "flux-newsletter-settings"
            or any(subject["name"] == name for subject in b["subjects"])
        ]
        (binding,) = bindings
        self.assertEqual(binding["metadata"]["namespace"], "personal-cloud")
        self.assertEqual(binding["roleRef"]["name"], "flux-newsletter-settings")
        self.assertEqual(binding["subjects"], [{"kind": "ServiceAccount", "name": name, "namespace": SYSTEM}])

    def test_the_manifests_name_the_profile_s_repository_and_hosts(self):
        # tools/cloud-config/generate.py does not write them, so a move (docs/rebuild.md) is told each file it left.
        profile = tomllib.loads((ROOT.parent / "config/cloud.toml").read_text())
        owned = {
            r"ghcr\.io/([^/\s]+/[^/\s]+?)-(?:codex-gateway|newsletter|platform)\b": profile["repository"],
            r"github\\\.com/([^/\s]+/[^/\s]+)/": profile["repository"],
            r'"repository": "([^"]+)"': profile["repository"],
            r"https://storage\.(\S+)": profile["zone"],
        }
        found: dict[str, set[str]] = {pattern: set() for pattern in owned}
        for directory in ("flux/releases", "k3s"):
            for path in sorted((ROOT / directory).rglob("*")):
                if path.suffix not in {".json", ".properties", ".yaml"}:
                    continue
                for pattern, expected in owned.items():
                    names = set(re.findall(pattern, path.read_text()))
                    self.assertLessEqual(names, {expected}, path.relative_to(ROOT))
                    found[pattern] |= names
        self.assertEqual(found, {pattern: {expected} for pattern, expected in owned.items()})

    def test_the_upgrade_job_runs_the_pinned_k3s_version(self):
        job = yaml.safe_load((ROOT / "k3s/platform/host-upgrade/k3s.yaml").read_text())
        (container,) = job["spec"]["template"]["spec"]["containers"]
        version = json.loads((ROOT / "versions.json").read_text())["k3s"]["version"]
        self.assertRegex(
            container["image"],
            rf"^docker\.io/rancher/k3s-upgrade:{re.escape(version.replace('+', '-'))}@sha256:[0-9a-f]{{64}}$",
        )
        # Its Pod reaches the host, so its namespace admits nothing but that image's own command (host-upgrade.yaml).
        (policy,) = self.of("ValidatingAdmissionPolicy")
        self.assertEqual(policy["spec"]["failurePolicy"], "Fail")
        self.assertEqual(len(policy["spec"]["validations"]), 3)

    def test_every_workload_of_the_platforms_image_names_a_command_the_program_has(self):
        program = ROOT.parent / os.environ["PLATFORM_PROGRAM"]
        answer = subprocess.run([str(program)], capture_output=True, text=True, check=False).stderr
        commands = set(answer.removeprefix("name one command: ").strip().split(", "))
        started = {}
        for path in sorted((ROOT / "k3s/platform").glob("*.yaml")):
            for item in filter(None, yaml.safe_load_all(path.read_text())):
                for container in containers(item):
                    if container["image"].partition(":")[0] in {"platform-release", PLATFORM_IMAGE}:
                        started[item["metadata"]["name"]] = (container.get("args") or [None])[0]
        self.assertEqual(
            started,
            {
                "platform-backup": "job",
                "platform-observer": "observer",
                "platform-runtime": "status-daemon",
            },
        )
        self.assertLessEqual(set(started.values()), commands)

    def test_the_tools_a_private_operation_fetches_stay_pinned(self):
        """The private repository's operations read these two entries by name; no public code does."""
        versions = json.loads((ROOT / "versions.json").read_text())
        for tool in ("kubectl", "cloudflared"):
            with self.subTest(tool=tool):
                self.assertEqual(set(versions[tool]), {"version", "linux_amd64_sha256"})
                self.assertRegex(versions[tool]["linux_amd64_sha256"], r"^[0-9a-f]{64}$")

    def test_the_vendored_install_is_the_two_controllers_alone(self):
        text = (ROOT / "flux/controllers/gotk-components.yaml").read_text()
        self.assertRegex(text, r"(?m)^# Flux Version: v\d+\.\d+\.\d+$")
        self.assertIn("\n# Components: source-controller,kustomize-controller\n", text)


if __name__ == "__main__":
    unittest.main()
