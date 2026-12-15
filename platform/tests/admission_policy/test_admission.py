"""The platform namespace's admission policy (platform/k3s/admission) admits every platform workload and refuses the
crafted ones, as its Python mirror (platform/checks/admission.py) evaluates them. Never contacts a cluster: kubectl only
renders the kustomizations."""

import copy
import dataclasses
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import admission
import admission_cases
import admission_history
import cluster
import repair
import yaml

ROOT = Path(__file__).absolute().parents[3]

NAMESPACE = yaml.safe_load((ROOT / "platform/k3s/bootstrap/namespace.yaml").read_text())["metadata"]["name"]
IMAGE = "registry.invalid/admission-probe@sha256:" + "a" * 64
POLICY = admission.load()


class Rendered:
    """Every platform/k3s kustomization rendered once for the module."""

    items: list[dict] | None = None

    @classmethod
    def all(cls):
        if cls.items is None:
            cls.items = admission.rendered(ROOT / "platform/k3s")
        return cls.items

    @classmethod
    def workloads(cls):
        return admission.workloads(POLICY, cls.all())


def pods(items):
    return [admission.view(item) for item in items]


class PolicyShape(unittest.TestCase):
    def test_every_validation_has_a_code_a_rule_and_a_fixed_reason_in_the_policys_order(self):
        validations = POLICY.document["spec"]["validations"]
        self.assertEqual(POLICY.codes, tuple(admission.RULES))
        for validation in validations:
            self.assertEqual(validation["reason"], "Forbidden")
            self.assertEqual(set(validation), {"expression", "message", "reason"})
        # Every name a validation reads is a declared variable, and every variable is read.
        names = {item["name"] for item in POLICY.document["spec"]["variables"]}
        text = json.dumps(POLICY.document["spec"])
        for name in names:
            self.assertIn("variables." + name, text)

    def test_the_policy_fails_closed_on_every_workload_kind_and_the_binding_denies_in_one_namespace(self):
        spec = POLICY.document["spec"]
        self.assertEqual(spec["failurePolicy"], "Fail")
        written = {
            (group, resource)
            for rule in spec["matchConstraints"]["resourceRules"]
            if rule["operations"] == ["CREATE", "UPDATE"] and rule["apiVersions"] == ["v1"]
            for group in rule["apiGroups"]
            for resource in rule["resources"]
        }
        self.assertEqual(written, {*admission.RESOURCES.values(), *admission.SUBRESOURCES})
        self.assertEqual(spec["matchConstraints"].get("namespaceSelector"), None)
        binding = POLICY.binding["spec"]
        self.assertEqual(binding["policyName"], POLICY.document["metadata"]["name"])
        self.assertEqual(binding["validationActions"], ["Deny"])
        self.assertEqual(
            binding["matchResources"], {"namespaceSelector": {"matchLabels": {admission.SELECTOR: NAMESPACE}}}
        )
        self.assertEqual(POLICY.namespace, NAMESPACE)

    def test_the_mirror_reads_the_allowlists_and_volume_kinds_from_the_policy(self):
        self.assertEqual(POLICY.service_accounts, {"default", "platform-controller", "platform-observer"})
        self.assertEqual(
            POLICY.volume_types, {"persistentVolumeClaim", "emptyDir", "configMap", "projected", "hostPath"}
        )
        self.assertEqual(POLICY.apparmor_profiles, {admission_cases.PROFILE})
        # An empty list: no Localhost seccomp profile is admitted.
        self.assertEqual(POLICY.seccomp_profiles, frozenset())
        self.assertLessEqual({entry.access for entry in POLICY.host_paths}, {"ro", "rw"})
        # A host file's profile is one a container may run under, and each (path, type) is listed once.
        self.assertLessEqual({entry.profile for entry in POLICY.host_paths} - {""}, POLICY.apparmor_profiles)
        pairs = [(entry.path, entry.type) for entry in POLICY.host_paths]
        self.assertEqual(len(pairs), len(set(pairs)))
        with self.assertRaisesRegex(admission.PolicyError, "literal_not_plain"):
            admission.literal("['a\\\\b']")

    def allowed(self, name, used, allowlist):
        """An allowlist holds what a workload of this commit uses, and besides it only what admission_cases.RETIRING
        keeps for the main commit these workloads replace, never one in use."""
        retiring = admission_cases.RETIRING[name]
        self.assertEqual(used & retiring, set(), name)
        self.assertEqual(used | retiring, allowlist, name)

    def test_every_allowance_is_one_a_platform_workload_uses(self):
        """No allowance is kept for a workload that is gone, once main no longer runs it: each widens the namespace
        only as far as one needs."""
        views = pods(Rendered.workloads())
        accounts = {item.spec.get("serviceAccountName", "default") for item in views}
        self.allowed("service_accounts", accounts | {"default"}, POLICY.service_accounts)
        claims = {
            v["persistentVolumeClaim"]["claimName"]
            for item in views
            for v in item.volumes
            if "persistentVolumeClaim" in v
        }
        self.allowed("claims", claims, POLICY.claims)
        ports = {
            port["hostPort"]
            for item in views
            for container in item.containers
            for port in container.get("ports", [])
            if port.get("hostPort")
        }
        self.allowed("host_ports", ports, POLICY.host_ports)
        host = {
            (v["hostPath"]["path"], v["hostPath"]["type"]) for item in views for v in item.volumes if "hostPath" in v
        }
        self.allowed("host_paths", host, {(entry.path, entry.type) for entry in POLICY.host_paths})
        # A host file listed writable is one a workload mounts writable.
        writable = {
            (v["hostPath"]["path"], v["hostPath"]["type"])
            for item in views
            for container in item.containers
            for mount in container.get("volumeMounts", [])
            for v in item.volumes
            if v["name"] == mount["name"] and "hostPath" in v and not mount.get("readOnly", False)
        }
        self.allowed(
            "writable_host_paths",
            writable,
            {(entry.path, entry.type) for entry in POLICY.host_paths if entry.access == "rw"},
        )
        kinds = {key for item in views for volume in item.volumes for key in volume if key != "name"}
        self.assertLessEqual(kinds, POLICY.volume_types)
        profiles = {
            profile["localhostProfile"]
            for item in views
            for profile in (
                item.security.get("appArmorProfile", {}),
                *(container.get("securityContext", {}).get("appArmorProfile", {}) for container in item.containers),
            )
            if profile.get("type") == "Localhost"
        }
        self.allowed("apparmor_profiles", profiles, POLICY.apparmor_profiles)
        # Empty on both sides today: no workload runs under a Localhost seccomp profile, and the policy lists none.
        seccomp = {
            profile["localhostProfile"]
            for item in views
            for profile in (
                item.security.get("seccompProfile", {}),
                *(container.get("securityContext", {}).get("seccompProfile", {}) for container in item.containers),
            )
            if profile.get("type") == "Localhost"
        }
        self.allowed("seccomp_profiles", seccomp, POLICY.seccomp_profiles)

    def test_a_retiring_allowance_keeps_the_base_admitted_until_a_later_change_removes_it(self):
        """The two steps of a tightening: a change that drops a use keeps the allowance as retiring, so the history
        check still admits the base; only a later change removes it, from the policy and from RETIRING alike."""
        self.assertEqual(
            set(admission_cases.RETIRING),
            {
                "service_accounts",
                "claims",
                "host_ports",
                "apparmor_profiles",
                "seccomp_profiles",
                "host_paths",
                "writable_host_paths",
            },
        )
        views = pods(Rendered.workloads())
        ports = {
            port["hostPort"]
            for item in views
            for c in item.containers
            for port in c.get("ports", [])
            if port.get("hostPort")
        }
        dropped = max(ports)
        # This commit stops using the port; the policy still lists it, and RETIRING names it.
        with patch.dict(admission_cases.RETIRING, {"host_ports": frozenset({dropped})}):
            self.allowed("host_ports", ports - {dropped}, POLICY.host_ports)
            with self.assertRaises(AssertionError):
                self.allowed("host_ports", ports, POLICY.host_ports)

    def test_the_claims_are_the_bootstrap_storage_claims(self):
        storage = list(yaml.safe_load_all((ROOT / "platform/k3s/bootstrap/storage.yaml").read_text()))
        storage += list(yaml.safe_load_all((ROOT / "platform/k3s/kv-store-storage/pvc.yaml").read_text()))
        declared = {item["metadata"]["name"] for item in storage if item["kind"] == "PersistentVolumeClaim"}
        self.assertLessEqual(POLICY.claims, declared)


class Workloads(unittest.TestCase):
    def test_every_platform_namespace_workload_at_this_commit_is_admitted(self):
        workloads = Rendered.workloads()
        names = {(item["kind"], item["metadata"]["name"]) for item in workloads}
        self.assertIn(("Deployment", "newsletter"), names)
        self.assertIn(("CronJob", "platform-backup"), names)
        self.assertIn(("CronJob", "platform-observer"), names)
        self.assertEqual(admission.refused(POLICY, Rendered.all()), [])

    def test_the_install_restore_job_and_the_repair_job_are_admitted(self):
        runtime = {"items": [item for item in Rendered.all() if item.get("kind") in {"Deployment", "CronJob"}]}
        restore = cluster.restore_job(runtime, NAMESPACE)
        self.assertEqual(admission.denials(POLICY, restore), [])
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "installer").mkdir()
            (directory / "installer/repair_gate.py").write_text("print('synthetic')\n")
            public = {"source_sha": "b" * 40, "profile": {"namespace": NAMESPACE}, "images": {"newsletter": IMAGE}}
            for interrupted in (False, True):
                job = repair.maintenance_job(directory, {"source_sha": "a" * 40}, public, interrupted=interrupted)
                self.assertEqual(admission.denials(POLICY, job), [])

    def test_the_workloads_of_another_namespace_are_not_judged(self):
        (deployment,) = [item for item in Rendered.workloads() if item["metadata"]["name"] == "newsletter"]
        other = copy.deepcopy(deployment)
        other["metadata"]["namespace"] = "elsewhere"
        other["spec"]["template"]["spec"]["hostNetwork"] = True
        self.assertEqual(admission.refused(POLICY, [other]), [])
        other["metadata"]["namespace"] = NAMESPACE
        self.assertEqual(
            admission.refused(POLICY, [other]), [("Deployment", "newsletter", ["ADMISSION_HOST_NAMESPACES"])]
        )


class Cases(unittest.TestCase):
    def test_each_crafted_case_is_refused_first_by_its_code_or_admitted(self):
        for case in admission_cases.cases(NAMESPACE, IMAGE):
            with self.subTest(case=case.name):
                found = admission.denials(POLICY, case.resource)
                self.assertEqual(found[:1], [case.code] if case.code else [])

    def test_every_validation_has_a_case_it_refuses_and_names_are_unique(self):
        found = admission_cases.cases(NAMESPACE, IMAGE)
        self.assertEqual(len({case.name for case in found}), len(found))
        self.assertEqual({case.code for case in found} - {""}, set(POLICY.codes))
        self.assertLessEqual(set(admission_cases.DRILL), {case.name for case in found if case.code})
        kinds = {case.resource["kind"] for case in found}
        self.assertEqual(kinds, set(admission.RESOURCES))
        self.assertEqual(set(admission_cases.WORKLOAD_KINDS), set(admission.RESOURCES) - {"Pod"})

    def test_an_ephemeral_container_is_judged_like_the_others(self):
        pod = admission_cases.probe(NAMESPACE, IMAGE)
        pod["spec"]["ephemeralContainers"] = [admission_cases.ephemeral_container(IMAGE, root=False)]
        self.assertEqual(admission.denials(POLICY, pod), [])
        pod["spec"]["ephemeralContainers"] = [admission_cases.ephemeral_container(IMAGE, root=True)]
        self.assertEqual(admission.denials(POLICY, pod)[:2], ["ADMISSION_RUN_AS_NON_ROOT", "ADMISSION_RUN_AS_USER"])

    def test_the_system_bus_needs_the_observer_profile_and_a_non_root_uid_in_that_container(self):
        (case,) = [case for case in admission_cases.cases(NAMESPACE, IMAGE) if case.name == "observer-system-bus"]
        pod = copy.deepcopy(case.resource)
        sidecar = copy.deepcopy(pod["spec"]["containers"][0])
        sidecar["name"] = "sidecar"
        sidecar["securityContext"].pop("appArmorProfile")
        pod["spec"]["containers"].append(sidecar)
        self.assertEqual(admission.denials(POLICY, pod), ["ADMISSION_HOST_PATH_MOUNTS"])
        sidecar.pop("volumeMounts")
        self.assertEqual(admission.denials(POLICY, pod), [])
        # The profile set for the whole Pod counts for each container that sets none of its own.
        profile = pod["spec"]["containers"][0]["securityContext"].pop("appArmorProfile")
        pod["spec"]["securityContext"]["appArmorProfile"] = profile
        self.assertEqual(admission.denials(POLICY, pod), [])
        pod["spec"]["securityContext"]["appArmorProfile"] = {"type": "Localhost", "localhostProfile": "other"}
        self.assertEqual(admission.denials(POLICY, pod), ["ADMISSION_APPARMOR", "ADMISSION_HOST_PATH_MOUNTS"])
        # Under the observer's profile, uid 0 is refused that mount too (not only as a root container).
        root = copy.deepcopy(case.resource)
        root["spec"]["containers"][0]["securityContext"]["runAsUser"] = 0
        found = admission.denials(POLICY, root)
        self.assertEqual(found[0], "ADMISSION_RUN_AS_USER")
        self.assertIn("ADMISSION_HOST_PATH_MOUNTS", found)
        root["spec"]["containers"][0].pop("volumeMounts")
        self.assertNotIn("ADMISSION_HOST_PATH_MOUNTS", admission.denials(POLICY, root))

    def test_a_host_file_mount_takes_its_access_from_the_entry_of_its_own_type(self):
        """With two entries for one path, a mount of one type never borrows the other's write access."""
        policy = dataclasses.replace(
            POLICY,
            host_paths=(
                *POLICY.host_paths,
                admission.HostPath(admission_cases.LIBEXEC, "DirectoryOrCreate", "rw", ""),
            ),
        )
        (case,) = [case for case in admission_cases.cases(NAMESPACE, IMAGE) if case.name == "writable-libexec"]
        self.assertEqual(admission.denials(policy, case.resource), ["ADMISSION_HOST_PATH_MOUNTS"])
        other = copy.deepcopy(case.resource)
        other["spec"]["volumes"][0]["hostPath"]["type"] = "DirectoryOrCreate"
        self.assertEqual(admission.denials(policy, other), [])

    def test_a_listed_localhost_seccomp_profile_is_admitted_and_a_containers_profile_replaces_the_pods_whole(self):
        listed = admission_cases.OTHER_SECCOMP
        policy = dataclasses.replace(POLICY, seccomp_profiles=frozenset({listed}))
        found = {case.name: case.resource for case in admission_cases.cases(NAMESPACE, IMAGE)}
        for name in ("seccomp-unlisted-localhost", "container-seccomp-unlisted-localhost"):
            with self.subTest(case=name):
                self.assertEqual(admission.denials(POLICY, found[name]), ["ADMISSION_SECCOMP"])
                self.assertEqual(admission.denials(policy, found[name]), [])
        # A container's Localhost type never borrows the Pod's listed profile name: it names its own.
        pod = copy.deepcopy(found["seccomp-unlisted-localhost"])
        pod["spec"]["containers"][0]["securityContext"]["seccompProfile"] = {
            "type": "Localhost",
            "localhostProfile": "personal-cloud-other-v1.json",
        }
        self.assertEqual(admission.denials(policy, pod), ["ADMISSION_SECCOMP"])
        # The container's own profile replaces the Pod's for the container; the Pod's still holds for the sandbox, so
        # it must be listed too.
        pod["spec"]["containers"][0]["securityContext"]["seccompProfile"] = {"type": "RuntimeDefault"}
        self.assertEqual(admission.denials(policy, pod), [])
        self.assertEqual(admission.denials(POLICY, pod), ["ADMISSION_SECCOMP"])
        self.assertEqual(admission.denials(policy, found["pod-seccomp-unlisted-under-containers"]), [])
        self.assertEqual(
            admission.denials(policy, found["pod-seccomp-unconfined-under-containers"]), ["ADMISSION_SECCOMP"]
        )

    def test_no_probe_or_lifecycle_handler_of_any_container_names_a_host(self):
        """The kubelet runs each from the host's network namespace; a port alone reaches the Pod's own address."""
        handlers = (*admission.PROBES, *admission.LIFECYCLE_HANDLERS)
        for handler in handlers:
            for action in ("httpGet", "tcpSocket"):
                with self.subTest(handler=handler, action=action):
                    pod = admission_cases.probe(NAMESPACE, IMAGE)
                    sidecar = copy.deepcopy(pod["spec"]["containers"][0])
                    sidecar.update({"name": "sidecar", "restartPolicy": "Always"})
                    pod["spec"]["initContainers"] = [sidecar]
                    value = {action: {"host": "localhost", "port": 2001}}
                    if handler in admission.LIFECYCLE_HANDLERS:
                        sidecar["lifecycle"] = {handler: value}
                    else:
                        sidecar[handler] = value
                    self.assertEqual(admission.denials(POLICY, pod), ["ADMISSION_PROBE_HOST"])
                    value[action].pop("host")
                    self.assertEqual(admission.denials(POLICY, pod), [])

    def test_the_service_account_is_read_as_the_api_server_leaves_it(self):
        """An empty name is unset (default), and the deprecated field counts only when the name is unset."""
        pod = admission_cases.probe(NAMESPACE, IMAGE)
        for spec, codes in (
            ({"serviceAccountName": ""}, []),
            ({"serviceAccountName": "platform-observer", "serviceAccount": "other"}, []),
            ({"serviceAccount": "platform-controller"}, []),
            ({"serviceAccount": "other"}, ["ADMISSION_SERVICE_ACCOUNT"]),
            ({"serviceAccountName": "other", "serviceAccount": "default"}, ["ADMISSION_SERVICE_ACCOUNT"]),
        ):
            with self.subTest(spec=spec):
                item = copy.deepcopy(pod)
                item["spec"].update(spec)
                self.assertEqual(admission.denials(POLICY, item), codes)

    def test_an_update_is_judged_only_when_it_writes_the_pod_spec_or_template(self):
        (pod,) = [case.resource for case in admission_cases.cases(NAMESPACE, IMAGE) if case.name == "root-pod"]
        labelled = copy.deepcopy(pod)
        labelled["metadata"]["labels"] = {"touched": "yes"}
        labelled["metadata"]["finalizers"] = ["example.invalid/hold"]
        self.assertTrue(admission.judged("CREATE", pod))
        self.assertFalse(admission.judged("UPDATE", labelled, pod))
        changed = copy.deepcopy(pod)
        changed["spec"]["activeDeadlineSeconds"] = 600
        self.assertTrue(admission.judged("UPDATE", changed, pod))
        (cronjob,) = [
            case.resource for case in admission_cases.cases(NAMESPACE, IMAGE) if case.name == "root-cronjob-template"
        ]
        resumed = copy.deepcopy(cronjob)
        resumed["spec"]["suspend"] = False
        self.assertFalse(admission.judged("UPDATE", resumed, cronjob))
        resumed["spec"]["jobTemplate"]["spec"]["template"]["metadata"]["labels"]["x"] = "y"
        self.assertTrue(admission.judged("UPDATE", resumed, cronjob))
        (deployment,) = [
            case.resource for case in admission_cases.cases(NAMESPACE, IMAGE) if case.name == "root-deployment-template"
        ]
        scaled = copy.deepcopy(deployment)
        scaled["spec"]["replicas"] = 2
        self.assertFalse(admission.judged("UPDATE", scaled, deployment))
        condition = POLICY.document["spec"]["matchConditions"][0]["expression"]
        for field in ("jobTemplate.spec.template", "spec.template", ".spec != "):
            self.assertIn(field, condition)


def git(repository, *args):
    return subprocess.run(
        ["git", "-C", str(repository), "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class History(unittest.TestCase):
    """admission_history.py on a synthetic repository whose platform/k3s is this commit's, edited."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.repository = Path(temporary.name) / "repository"
        self.repository.mkdir()
        git(self.repository, "init", "-q", "-b", "main")
        (self.repository / "README.md").write_text("synthetic\n")
        git(self.repository, "add", ".")
        git(self.repository, "commit", "-qm", "before the policy")
        self.before = git(self.repository, "rev-parse", "HEAD")
        (self.repository / "platform").mkdir()
        for directory in ("admission", "newsletter"):
            source = ROOT / "platform/k3s" / directory
            target = self.repository / "platform/k3s" / directory
            target.mkdir(parents=True)
            for path in source.iterdir():
                (target / path.name).write_text(path.read_text())
        git(self.repository, "add", ".")
        git(self.repository, "commit", "-qm", "with the policy")
        self.with_policy = git(self.repository, "rev-parse", "HEAD")

    def check(self, base, ref="refs/heads/main"):
        return admission_history.check(self.repository, base, ref, POLICY, "kubectl")

    def test_a_base_that_predates_the_policy_is_skipped_and_a_compliant_one_admitted(self):
        self.assertTrue(self.check(self.before)[0].startswith("skipped: "))
        lines = self.check(self.with_policy)
        self.assertTrue(lines[0].startswith("admitted: every one of the "), lines)
        # An empty base on main is HEAD~1.
        (self.repository / "README.md").write_text("later\n")
        git(self.repository, "commit", "-qam", "later")
        self.assertTrue(self.check("")[0].startswith("admitted: "))

    def test_a_base_workload_this_policy_refuses_fails_with_its_codes(self):
        path = self.repository / "platform/k3s/newsletter/observer.yaml"
        path.write_text(re.sub(r"\n *supplementalGroupsPolicy: Strict\n", "\n", path.read_text()))
        git(self.repository, "commit", "-qam", "an older workload")
        lines = self.check(git(self.repository, "rev-parse", "HEAD"))
        self.assertTrue(lines[0].startswith("denied: this policy refuses 1 workload(s) of "), lines)
        self.assertEqual(lines[1:], ["  CronJob/platform-observer: ADMISSION_SUPPLEMENTAL_GROUPS_POLICY"])

    def test_a_missing_base_fails_where_the_check_must_run_and_skips_only_on_a_branch_without_history(self):
        with self.assertRaisesRegex(admission_history.HistoryError, "ADMISSION_HISTORY_BASE_UNAVAILABLE"):
            self.check("f" * 40)
        with self.assertRaisesRegex(admission_history.HistoryError, "ADMISSION_HISTORY_BASE_UNAVAILABLE"):
            self.check("f" * 40, "refs/heads/feature")
        git(self.repository, "checkout", "-q", "--orphan", "lonely")
        git(self.repository, "commit", "-qm", "no parent")
        with self.assertRaisesRegex(admission_history.HistoryError, "ADMISSION_HISTORY_BASE_UNAVAILABLE"):
            self.check("", "")
        self.assertTrue(self.check("", "refs/heads/feature")[0].startswith("skipped: "))

    def test_the_command_exits_non_zero_only_on_a_refusal_or_a_missing_base(self):
        environment = {"BUILD_WORKSPACE_DIRECTORY": str(self.repository), "GITHUB_REF": "refs/heads/main"}
        for base, code in ((self.with_policy, 0), (self.before, 0), ("f" * 40, 1)):
            with self.subTest(base=base), patch.dict(os.environ, environment):
                self.assertEqual(admission_history.main([base]), code)


if __name__ == "__main__":
    unittest.main()
