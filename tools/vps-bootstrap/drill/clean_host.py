"""The clean-host drill (README.md): a fresh Ubuntu 24.04 machine stands in for a new VPS.

The real bootstrap bundle's installer runs on it as root, exactly as on a new server, with three stand-ins: images
come from a local read-only registry (registry.py, a mirror of the images' registry), Storage is a local fake over
the synthetic backups (fake_storage.py), and the connector unit runs a placeholder (a synthetic token opens no
tunnel). Then:

1. the install must restore Newsletter's database from the newest complete backup (`restored`), and finish held;
2. the restored file must hold exactly the expected backup's drill rows, and Newsletter must have opened it;
3. a backup Job made from the `platform-backup` CronJob must write a new complete backup whose drill rows match;
4. the platform namespace's admission policy, which the install applied with the foundation and bound with Deny, must
   have admitted every workload above (the release daemon's upgrade bridge mounts among them), refuse the crafted
   cases and take a later policy as a release delivers it, under the release identity's field manager
   (admission_drill.py);
5. installing again must change nothing (`already_initialized`), and the release daemon, whose pod started before
   any converge, must find only the host-converge parent kubelet created for it and answer unarmed (daemon_host.py);
6. the host converge (converge.py) must move a host installed before the A/B connector slots to them, roll back
   attempts that fail before and after the single unit stopped (one of them cut off and finished by `--rollback`) and
   then change nothing (pre_ab_host.py), taking the parent kubelet created as its own;
7. root's host agent (host_agent_drill.py), installed by that converge with the drill's trust policy and nothing
   enabled, must arm the host, converge a bundle one sequence later once the drill, standing in for the release daemon,
   echoed its nonces before and after the change, replay a repeated request, refuse a bundle below its floor and answer
   HOST_BUSY while the shared host lock is held; each request is signed by this job's own GitHub OIDC token for the
   drill's trust policy (agent_inputs.py and the workflow's token step); then the release daemon must read the armed
   host through its read-only mount, refuse a start by its releases without writing a request, and keep the layout
   across a restart of its pod (daemon_host.py);
8. the upgrade bridge (connector_bridge.py): root's helper must switch slots on a good build only once the drill,
   standing in for the release daemon, echoes root's nonce, roll back an unconfirmed build and one failing the health
   gate (keeping each slot's earlier binary), stop retrying a failing build after its attempts, refuse downgrades,
   conflicting builds and unsafe request files, answer HOST_BUSY (changing nothing) while the shared host lock is held
   or a converge is in progress, and the bundle's converge must be refused while the drill holds that lock and refuse
   its own connector pin once the helper committed later builds.

Newsletter starts only after its Router lists both of its models (its startup preflight), so a fourth stand-in answers
that one route (fake_router.py) over HTTPS on the node address the synthetic settings name. The fake Storage answers
over HTTPS there too, on port 443 (the backup code accepts an https origin without a port), with a certificate from
the same CA made for the run.

The drill's copy of the bundle differs in runtime.json and foundation.json only: every CronJob suspended (nothing
backs up or reports on a schedule), the observer's report URL a reserved `.invalid` name instead of the Fleet host
(the admission phase starts one observer Job), the backup pod's Storage origin the fake on the node address, and
Newsletter's and the backup pod trusting the run's own CA file (SSL_CERT_FILE, from a ConfigMap the foundation adds)
instead of the public roots. Every pod keeps the security settings the admission policy requires. Run it only on a
disposable machine: it installs K3s, a firewall chain, a dummy interface and an AppArmor profile, and stops Docker, as
the installer does on a new VPS.

  sudo python3 -E -s clean_host.py --work DIR --bundle DIR --agent-inputs DIR

--work is prepare_drill.py's output, --agent-inputs agent_inputs.py's with the workflow's two tokens beside it, and
--bundle that directory's bundle/ (the bundle Bazel rendered, with the drill's trust policy). One JSON line ends the
run: {"event": "clean_host_drill", "status": "ok", ...}, or "failed" with a fixed code, after diagnostics (cluster
state and logs; every value in them is synthetic). An error no check names (a missing input, a host command that
failed, a stand-in that broke) is DRILL_<STEP>_FAILED with the error's type and innermost frames, the step being the
part of the run it broke (STEPS).
"""

import argparse
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.parse
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import NoReturn

sys.path.insert(0, str(Path(__file__).resolve().parent))

import admission_drill
import connector_bridge
import daemon_host
import fake_router
import fake_storage
import host_agent_drill
import pre_ab_host
import registry
import rows

REGISTRY_PORT = 5055
# The fake Storage's HTTPS port on the node address: the backup code accepts an https origin only without a port.
STORAGE_PORT = 443
# Newsletter's and the backup pod read the run's CA from this ConfigMap (in the drill's foundation), at CA_MOUNT.
CA_CONFIG_MAP = "clean-host-drill-ca"
CA_MOUNT = "/etc/clean-host-drill"
CA_VOLUME = "clean-host-drill-ca"
# Where the observer reports in the drill: a reserved name that never resolves, never the profile's Fleet host (the
# admission phase starts one observer Job, whose report must reach nothing).
FLEET_REPORT_URL = "https://fleet.invalid/api/internal/fleet/v1/receipt"
K3S = Path("/etc/rancher/k3s")
KUBECTL = ["/usr/local/bin/k3s", "kubectl", "--kubeconfig", str(K3S / "k3s.yaml")]
CONNECTOR_UNIT = "cloudflared-platform@a.service"
# The single unit of hosts installed before the A/B slots; a fresh install never writes it.
LEGACY_CONNECTOR = Path("/etc/systemd/system/cloudflared-platform.service")
DROP_IN = Path("/etc/systemd/system") / (CONNECTOR_UNIT + ".d") / "clean-host-drill.conf"
TEMPLATE_DROP_IN = Path("/etc/systemd/system/cloudflared-platform@.service.d/clean-host-drill.conf")
DROP_IN_TEXT = """# Clean-host drill only: a synthetic connector token opens no tunnel, so the unit runs a placeholder.
[Service]
Type=simple
ExecStart=
ExecStart=/usr/bin/sleep infinity
"""
TEMPLATE_DROP_IN_TEXT = """# Clean-host drill only: mock connector binaries do not send sd_notify.
[Service]
Type=simple
"""
BACKUP_JOB = "clean-host-drill-backup"
# The parts of the run, in order: an error no check names is DRILL_<STEP>_FAILED for the one it broke.
STEPS = (
    "inputs",
    "certificates",
    "bundle",
    "host",
    "stand_ins",
    "install",
    "restored_rows",
    "backup_round_trip",
    "admission",
    "reinstall",
    "daemon_host_unarmed",
    "pre_ab_converge",
    "host_agent",
    "daemon_host_armed",
    "connector_upgrade_bridge",
)
INSTALL_TIMEOUT = 75 * 60
BACKUP_TIMEOUT = 15 * 60


class DrillError(Exception):
    """A fixed code."""


def fail(code: str) -> NoReturn:
    raise DrillError(code)


def require(condition: object, code: str) -> None:
    """`fail` unless `condition`; where the type checker must learn from the check, `if not ...: fail(...)`."""
    if not condition:
        fail(code)


def log(value: dict) -> None:
    print(json.dumps({"event": "clean_host_drill", **value}, separators=(",", ":")), flush=True)


def patch_bundle(source: Path, target: Path, storage_origin: str, ca: str) -> dict:
    """The drill's copy of the bundle: runtime.json and foundation.json changed as the module says, their checksums
    updated in the manifest. `ca` is the run's CA certificate (PEM)."""
    shutil.copytree(source, target)
    for path in (target, *target.rglob("*")):
        path.chmod(0o755 if path.is_dir() else 0o644)
    manifest = json.loads((target / "manifest.json").read_text())
    require({"runtime.json", "foundation.json"} <= set(manifest["files"]), "BUNDLE_FILES_CHANGED")
    runtime = json.loads((target / "runtime.json").read_text())
    cronjobs = {item["metadata"]["name"]: item for item in runtime["items"] if item["kind"] == "CronJob"}
    require({"platform-backup", "newsletter-daily", "platform-observer"} <= set(cronjobs), "BUNDLE_CRONJOBS_CHANGED")
    require(cronjobs["newsletter-daily"]["spec"].get("suspend") is True, "BUNDLE_DAILY_NOT_SUSPENDED")
    for item in cronjobs.values():
        item["spec"]["suspend"] = True
    for item in runtime["items"]:
        if item.get("kind") == "Deployment" and item.get("metadata", {}).get("name") == "platform-services-tunnel":
            # The offline clean-host drill never connects out to Cloudflare edge.
            item["spec"]["replicas"] = 0
    pod = cronjobs["platform-backup"]["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    require(len(pod["containers"]) == 1, "BUNDLE_BACKUP_POD_CHANGED")
    origins = [item for item in pod["containers"][0]["env"] if item["name"] == "STORAGE_ORIGIN"]
    require(len(origins) == 1 and "value" in origins[0], "BUNDLE_BACKUP_POD_CHANGED")
    origins[0]["value"] = storage_origin
    trust_drill_ca(pod, "BUNDLE_BACKUP_POD_CHANGED")
    report_nowhere(cronjobs["platform-observer"])
    trust_drill_ca(newsletter_pod(runtime), "BUNDLE_NEWSLETTER_CHANGED")
    foundation = json.loads((target / "foundation.json").read_text())
    namespace = manifest["profile"]["namespace"]
    foundation["items"].append(
        {
            "apiVersion": "v1",
            "kind": "ConfigMap",
            "metadata": {"name": CA_CONFIG_MAP, "namespace": namespace},
            "data": {"ca.pem": ca},
        }
    )
    for name, value in (("runtime.json", runtime), ("foundation.json", foundation)):
        text = json.dumps(value, indent=2, sort_keys=True) + "\n"
        (target / name).write_text(text)
        manifest["files"][name] = hashlib.sha256(text.encode()).hexdigest()
    (target / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    return manifest


def report_nowhere(cronjob: dict) -> None:
    """The observer's report URL, read from the Fleet settings Secret in production, set to FLEET_REPORT_URL."""
    pod = cronjob["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    variables = [item for container in pod["containers"] for item in container.get("env", [])]
    urls = [item for item in variables if item["name"] == "FLEET_REPORT_URL"]
    require(len(urls) == 1, "BUNDLE_OBSERVER_CHANGED")
    urls[0].pop("valueFrom", None)
    urls[0]["value"] = FLEET_REPORT_URL


def newsletter_pod(runtime: dict) -> dict:
    deployments = [
        item for item in runtime["items"] if item["kind"] == "Deployment" and item["metadata"]["name"] == "newsletter"
    ]
    require(len(deployments) == 1, "BUNDLE_NEWSLETTER_CHANGED")
    pod = deployments[0]["spec"]["template"]["spec"]
    require([item["name"] for item in pod["containers"]] == ["newsletter"], "BUNDLE_NEWSLETTER_CHANGED")
    return pod


def trust_drill_ca(pod: dict, code: str) -> None:
    """The pod's one container trusts the run's CA file only (its HTTPS clients read SSL_CERT_FILE), from the CA
    ConfigMap mounted read-only: a volume kind the admission policy allows."""
    require(len(pod["containers"]) == 1, code)
    container = pod["containers"][0]
    require(all(item["name"] != "SSL_CERT_FILE" for item in container.get("env", [])), code)
    require(all(item["name"] != CA_VOLUME for item in pod.get("volumes", [])), code)
    container.setdefault("env", []).append({"name": "SSL_CERT_FILE", "value": CA_MOUNT + "/ca.pem"})
    container.setdefault("volumeMounts", []).append({"name": CA_VOLUME, "mountPath": CA_MOUNT, "readOnly": True})
    pod.setdefault("volumes", []).append({"name": CA_VOLUME, "configMap": {"name": CA_CONFIG_MAP}})


def router_models(runtime: dict) -> list[str]:
    """The two models Newsletter's preflight requires, from its Deployment's environment."""
    environment = {item["name"]: item.get("value") for item in newsletter_pod(runtime)["containers"][0].get("env", [])}
    models = [environment.get("NEWSLETTER_MODEL"), environment.get("NEWSLETTER_WRITING_MODEL")]
    named = [model for model in models if isinstance(model, str) and model]
    require(len(named) == len(models), "BUNDLE_NEWSLETTER_MODELS_MISSING")
    return named


def router_origin(url: str) -> tuple[str, int]:
    """The synthetic settings' Router: https on an address and port of this host."""
    parts = urllib.parse.urlsplit(url)
    if not (parts.scheme == "https" and parts.hostname and parts.port and parts.path in ("", "/")):
        fail("ROUTER_URL_INVALID")
    return parts.hostname, parts.port


def start_router(
    paths: dict[str, Path], runtime: dict, settings: dict
) -> tuple[fake_router.Router, ThreadingHTTPServer]:
    """The Router on every address with the run's certificate (`paths`, fake_router.certificates)."""
    _address, port = router_origin(settings["NEWSLETTER_MODEL_ROUTER_URL"])
    router = fake_router.Router(settings["NEWSLETTER_MODEL_ROUTER_TOKEN"], router_models(runtime))
    # Newsletter's pod reaches the node address, which the installer creates; listening on every address covers it.
    return router, fake_router.serve(router, "0.0.0.0", port, paths["certificate"], paths["key"])


def mirrors(references: list[str], port: int) -> str:
    """registries.yaml (JSON is YAML): each image's registry mirrored by the local registry."""
    hosts = sorted({reference.split("/", 1)[0] for reference in references})
    endpoint = "http://127.0.0.1:" + str(port)
    return json.dumps({"mirrors": {host: {"endpoint": [endpoint]} for host in hosts}}, indent=2) + "\n"


def prepare_host(references: list[str]) -> None:
    K3S.mkdir(parents=True, exist_ok=True)
    K3S.chmod(0o700)
    (K3S / "registries.yaml").write_text(mirrors(references, REGISTRY_PORT))
    DROP_IN.parent.mkdir(parents=True, exist_ok=True)
    DROP_IN.write_text(DROP_IN_TEXT)
    TEMPLATE_DROP_IN.parent.mkdir(parents=True, exist_ok=True)
    TEMPLATE_DROP_IN.write_text(TEMPLATE_DROP_IN_TEXT)


def kubectl(*args: str, timeout: int = 120, check: bool = True) -> subprocess.CompletedProcess:
    result = subprocess.run([*KUBECTL, *args], capture_output=True, timeout=timeout, check=False)
    require(not check or result.returncode == 0, "KUBECTL_FAILED")
    return result


def install(bundle: Path, credentials: Path) -> tuple[int, list[dict]]:
    """Runs the bundle's own installer as the README says, echoing its lines (phases and codes only)."""
    process = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-E",
            "-s",
            str(bundle / "installer/install.py"),
            "--bundle",
            str(bundle),
            "--credentials",
            str(credentials),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    events = []
    deadline = time.monotonic() + INSTALL_TIMEOUT
    assert process.stdout is not None
    for line in process.stdout:
        print(line.rstrip(), flush=True)
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            events.append(value)
        if time.monotonic() > deadline:
            process.kill()
            raise DrillError("INSTALL_TIMEOUT")
    return process.wait(timeout=60), events


def phase(events: list[dict], name: str) -> str | None:
    found = [
        item.get("status") for item in events if item.get("event") == "vps_bootstrap" and item.get("phase") == name
    ]
    return found[-1] if found else None


def restored_rows(state_root: Path, expected: dict) -> None:
    """The restored database holds the expected drill rows, and Newsletter opened it (its own tables are there)."""
    source = state_root / "newsletter/data/newsletter.sqlite3"
    require(source.is_file(), "RESTORED_DATABASE_MISSING")
    with tempfile.TemporaryDirectory() as scratch:
        # A copy with its WAL (Newsletter is idle): reading the live file as root could leave root-owned companions.
        copy = Path(scratch) / source.name
        for suffix in ("", "-wal"):
            if source.with_name(source.name + suffix).exists():
                shutil.copyfile(source.with_name(source.name + suffix), copy.with_name(copy.name + suffix))
        found = rows.database_rows(copy)
        names = rows.tables(copy)
    require(len(found) == expected["rows"] and rows.digest(found) == expected["digest"], "RESTORED_ROWS_MISMATCH")
    require("packets" in names, "NEWSLETTER_DID_NOT_OPEN_RESTORED_DATABASE")


def manifests(storage: fake_storage.Storage) -> set[str]:
    return {key for key in storage.object_keys() if key.endswith("/manifest.json")}


def backup_round_trip(storage: fake_storage.Storage, namespace: str, expected: dict) -> dict:
    """A backup Job from the CronJob writes one new complete backup whose drill rows are the restored ones."""
    before = manifests(storage)
    kubectl("-n", namespace, "create", "job", BACKUP_JOB, "--from=cronjob/platform-backup")
    deadline = time.monotonic() + BACKUP_TIMEOUT
    while True:
        status = json.loads(kubectl("-n", namespace, "get", "job", BACKUP_JOB, "-o", "json").stdout).get("status", {})
        if status.get("succeeded") or status.get("failed"):
            break
        require(time.monotonic() < deadline, "BACKUP_TIMEOUT")
        time.sleep(5)
    logs = kubectl("-n", namespace, "logs", "job/" + BACKUP_JOB, "--tail=20", check=False).stdout.decode(
        errors="replace"
    )
    outcome = None
    for line in logs.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        # The job kit's last line (packages/py-jobkit `run`): `done` with counts, or `failed` with a code.
        if (
            isinstance(value, dict)
            and value.get("job") == "platform-backup"
            and value.get("event") in {"done", "failed"}
        ):
            outcome = value
    if not (status.get("succeeded") and outcome is not None and outcome.get("event") == "done"):
        fail("BACKUP_FAILED")
    added = sorted(manifests(storage) - before)
    require(len(added) == 1, "BACKUP_NOT_WRITTEN")
    manifest = json.loads(storage.read(added[0]) or b"{}")
    tables = {table["name"]: table for table in manifest.get("tables", [])}
    require("newsletter/packets" in tables, "BACKUP_WITHOUT_NEWSLETTER_TABLES")
    table = tables.get("newsletter/" + rows.TABLE)
    if table is None:
        fail("BACKUP_WITHOUT_DRILL_TABLE")
    found: list[list] = []
    for part in table["parts"]:
        data = storage.read(part["key"]) or b""
        require(hashlib.sha256(data).hexdigest() == part["sha256"], "BACKUP_PART_MISMATCH")
        found.extend(json.loads(line) for line in gzip.decompress(data).splitlines())
    require(len(found) == expected["rows"] and rows.digest(found) == expected["digest"], "BACKUP_ROWS_MISMATCH")
    return {"tables": len(tables), "objects": outcome.get("objects")}


def _unit_active(unit: str) -> bool:
    result = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True, timeout=15, check=False)
    return result.returncode == 0 and result.stdout.strip() == "active"


def converge_drill(bundle: Path) -> dict:
    """The host converge from a host installed before the slots (pre_ab_host.py). Slot `a` keeps its healthy mock: the
    host agent's converge checks the slot as every converge does."""
    return pre_ab_host.converge_drill(bundle, DROP_IN)


def slot_a_placeholder() -> None:
    """Slot `a` runs the install's placeholder again, as the upgrade bridge's drill expects."""
    DROP_IN.write_text(DROP_IN_TEXT)
    subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
    subprocess.run(["systemctl", "restart", CONNECTOR_UNIT], check=True, timeout=60)
    require(_unit_active(CONNECTOR_UNIT), "CONNECTOR_SLOT_A_NOT_ACTIVE")


def diagnostics(namespace: str) -> None:
    """Cluster state and logs after a failure; every value in them is synthetic."""
    commands = [
        [*KUBECTL, "get", "nodes", "-o", "wide"],
        [*KUBECTL, "get", "validatingadmissionpolicies,validatingadmissionpolicybindings", "-o", "yaml"],
        [*KUBECTL, "get", "pods", "-A", "-o", "wide"],
        [*KUBECTL, "-n", namespace, "get", "events", "--sort-by=.lastTimestamp"],
        [*KUBECTL, "-n", namespace, "describe", "pods"],
        [*KUBECTL, "-n", namespace, "logs", "job/platform-restore", "--tail=40"],
        [*KUBECTL, "-n", namespace, "logs", "job/" + BACKUP_JOB, "--tail=40"],
        [*KUBECTL, "-n", namespace, "logs", "deployment/newsletter", "--all-containers", "--tail=60"],
        [*KUBECTL, "-n", namespace, "logs", "deployment/platform-runtime", "--tail=40"],
        [*KUBECTL, "-n", namespace, "logs", "deployment/newsletter-config-sync", "--all-containers", "--tail=40"],
        ["journalctl", "-u", "k3s", "--no-pager", "-n", "80"],
        [
            "systemctl",
            "status",
            "--no-pager",
            "cloudflared-platform.service",
            "cloudflared-platform@a.service",
            "cloudflared-platform@b.service",
            "cloudflared-platform-upgrade.path",
            "cloudflared-platform-upgrade.service",
            "k3s.service",
            "personal-cloud-node-address.service",
            "host-converge.path",
            "host-converge.service",
        ],
        ["journalctl", "-u", "cloudflared-platform-upgrade.service", "--no-pager", "-n", "60"],
        # The agent and converge print codes and progress only, never file content.
        ["journalctl", "-u", "host-converge.service", "--no-pager", "-n", "120"],
    ]
    for argv in commands:
        print("::group::" + " ".join(argv[len(KUBECTL) :] if argv[: len(KUBECTL)] == KUBECTL else argv), flush=True)
        try:
            result = subprocess.run(argv, capture_output=True, timeout=60, check=False)
            text = (result.stdout + result.stderr).decode(errors="replace").splitlines()
            print("\n".join(text[-300:]), flush=True)
        except (OSError, subprocess.SubprocessError):
            print("unavailable", flush=True)
        print("::endgroup::", flush=True)


def restart_kubectl(*args: str) -> subprocess.CompletedProcess:
    """kubectl for the daemon's restart: its answer, with time for the rollout's own wait."""
    return kubectl(*args, timeout=daemon_host.RESTART_TIMEOUT + 60, check=False)


def run_kubectl(*args: str, stdin: bytes | None = None) -> subprocess.CompletedProcess:
    """kubectl for the admission phase: its answer whatever it is (a refusal is an answer there)."""
    return subprocess.run([*KUBECTL, *args], input=stdin, capture_output=True, timeout=120, check=False)


class Phases:
    """Each phase's seconds since the previous one, for the phase lines and the final line's summary, and the step the
    run is in, which the code of an error no check names carries (unexpected_code)."""

    def __init__(self) -> None:
        self.started = self.last = time.monotonic()
        self.seconds: dict[str, int] = {}
        self.step = STEPS[0]

    def enter(self, step: str) -> None:
        require(step in STEPS, "DRILL_STEP_UNKNOWN")
        self.step = step

    def log(self, name: str, value: dict) -> None:
        now = time.monotonic()
        self.seconds[name] = round(now - self.last)
        self.last = now
        log({"phase": name, **value, "seconds": self.seconds[name]})


def unexpected_code(step: str) -> str:
    """The code of an error no check names, raised in `step`: DRILL_<STEP>_FAILED."""
    return f"DRILL_{step.upper()}_FAILED"


def drill(work: Path, source_bundle: Path, agent_inputs: Path, phases: Phases) -> dict:
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    phases.enter("inputs")
    expected = json.loads((work / "expected.json").read_text())
    images = json.loads((work / "images.json").read_text())
    settings = json.loads((work / "credentials.json").read_text())["newsletter_env"]
    address, _port = router_origin(settings["NEWSLETTER_MODEL_ROUTER_URL"])
    # One CA for the run: the Router's and the fake Storage's certificates for the node address.
    phases.enter("certificates")
    paths = fake_router.certificates(work / "router", address)
    phases.enter("bundle")
    bundle = work / "bundle"
    manifest = patch_bundle(source_bundle, bundle, "https://" + address, paths["ca"].read_text())
    references = {service: item["reference"] for service, item in images.items()}
    require(
        {service: manifest["images"].get(service) for service in references} == references,
        "BUNDLE_IMAGES_NOT_THE_LAYOUTS",
    )
    phases.enter("host")
    credentials = work / "credentials.root.json"
    shutil.copyfile(work / "credentials.json", credentials)
    credentials.chmod(0o600)
    prepare_host(list(references.values()))
    phases.enter("stand_ins")
    storage = fake_storage.Storage(work / "storage", (work / "storage.key").read_text().strip())
    pulls: dict[str, int] = {}
    layouts = registry.Layouts({item["repository"].split("/", 1)[1]: Path(item["layout"]) for item in images.values()})
    runtime = json.loads((bundle / "runtime.json").read_text())
    router, router_server = start_router(paths, runtime, settings)
    servers = [
        registry.serve(layouts, REGISTRY_PORT, pulls),
        fake_storage.serve(storage, STORAGE_PORT, (paths["certificate"], paths["key"])),
        router_server,
    ]
    namespace = manifest["profile"]["namespace"]
    try:
        phases.enter("install")
        code, events = install(bundle, credentials)
        require(code == 0 and phase(events, "bootstrap") == "complete_held", "INSTALL_FAILED")
        require(phase(events, "state_restore") == "restored", "STATE_NOT_RESTORED")
        require(router.counts["lists"] >= 1, "NEWSLETTER_DID_NOT_ASK_ITS_ROUTER")
        phases.log(
            "installed",
            {"restore": "restored", "pulls": pulls, "storage": dict(storage.counts), "router": dict(router.counts)},
        )
        phases.enter("restored_rows")
        restored_rows(Path(manifest["profile"]["state_root"]), expected)
        phases.log("restored_rows", {"rows": expected["rows"]})
        phases.enter("backup_round_trip")
        phases.log("backup_round_trip", backup_round_trip(storage, namespace, expected))
        phases.enter("admission")
        image = manifest["images"]["platform"]
        phases.log("admission", admission_drill.run(run_kubectl, bundle, namespace, image, runtime["items"]))
        phases.enter("reinstall")
        code, events = install(bundle, credentials)
        require(code == 0 and phase(events, "bootstrap") == "already_initialized", "REINSTALL_NOT_IDEMPOTENT")
        phases.log("reinstall", {"bootstrap": "already_initialized"})
        # The release daemon started first: kubelet made the host-converge parent the converge below must take.
        phases.enter("daemon_host_unarmed")
        release_token = json.loads(credentials.read_text())["platform_env"]["PLATFORM_DEPLOY_TOKEN"]
        phases.log("daemon_host_unarmed", daemon_host.unarmed(release_token))
        phases.enter("pre_ab_converge")
        phases.log("pre_ab_converge", converge_drill(bundle))
        # Before the bridge's case: its builds rise above the bundle's connector pin, which the agent's converge, like
        # any converge, then refuses.
        phases.enter("host_agent")
        phases.log("host_agent", host_agent_drill.drill(agent_inputs))
        phases.enter("daemon_host_armed")
        phases.log("daemon_host_armed", daemon_host.armed(release_token, restart_kubectl, namespace))
        slot_a_placeholder()
        phases.enter("connector_upgrade_bridge")
        phases.log("connector_upgrade_bridge", connector_bridge.drill(bundle, DROP_IN))
    except BaseException:
        diagnostics(namespace)
        raise
    finally:
        for server in servers:
            server.shutdown()
    return {
        "status": "ok",
        "backup": expected["backup"],
        "rows": expected["rows"],
        "pulls": pulls,
        "storage": dict(storage.counts),
        "router": dict(router.counts),
        "phases": phases.seconds,
        "seconds": round(time.monotonic() - phases.started),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--agent-inputs", type=Path, required=True)
    args = parser.parse_args()
    phases = Phases()
    try:
        log(drill(args.work, args.bundle, args.agent_inputs, phases))
    except (
        DrillError,
        pre_ab_host.ConvergeDrillError,
        host_agent_drill.HostAgentDrillError,
        daemon_host.DaemonHostDrillError,
        admission_drill.AdmissionDrillError,
        connector_bridge.BridgeDrillError,
    ) as error:
        log({"status": "failed", "code": str(error)})
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # The step it broke, the error's type and innermost frames; never its message, which may carry paths and values.
        log({"status": "failed", "code": unexpected_code(phases.step), **where(error)})
        return 1
    return 0


def where(error: BaseException) -> dict:
    """The exception's class and its innermost frames (file, line, function), never its message or values."""
    frames = traceback.extract_tb(error.__traceback__)[-4:]
    return {"error": type(error).__name__, "at": [f"{Path(f.filename).name}:{f.lineno}:{f.name}" for f in frames]}


if __name__ == "__main__":
    raise SystemExit(main())
