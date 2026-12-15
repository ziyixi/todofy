"""The clean-host drill (README.md): a fresh Ubuntu 24.04 machine stands in for a new VPS.

The real bootstrap bundle's installer runs on it as root, exactly as on a new server, with three stand-ins: images
come from a local read-only registry (registry.py, a mirror of the images' registry), Storage is a local fake over
the synthetic backups (fake_storage.py), and the connector unit runs a placeholder (a synthetic token opens no
tunnel). Then:

1. the install must restore Newsletter's database from the newest complete backup (`restored`), and finish held;
2. the restored file must hold exactly the expected backup's drill rows, and Newsletter must have opened it;
3. a backup Job made from the `platform-backup` CronJob must write a new complete backup whose drill rows match;
4. installing again must change nothing (`already_initialized`);
5. the owner converge (converge.py) must move a host installed before the A/B connector slots to them, roll back
   attempts that fail before and after the single unit stopped (one of them cut off and finished by `--rollback`) and
   then change nothing (pre_ab_host.py);
6. the connector's A/B upgrade must switch slots on a good build and roll back a failing one.

After the backup round trip, the admission phase (admission_drill.py) checks that the platform namespace's admission
policy, which the install applied with the foundation and bound with Deny, admitted every workload above and refuses
the crafted cases.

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

  sudo python3 -E -s clean_host.py --work DIR --bundle DIR

DIR is prepare_drill.py's output. One JSON line ends the run: {"event": "clean_host_drill", "status": "ok", ...}, or
"failed" with a fixed code, after diagnostics (cluster state and logs; every value in them is synthetic).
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
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import NoReturn

sys.path.insert(0, str(Path(__file__).resolve().parent))

import admission_drill
import fake_router
import fake_storage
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
UPGRADE_DROP_IN = Path("/etc/systemd/system/cloudflared-platform-upgrade.service.d/clean-host-drill.conf")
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


def _mock_connector_script(*, ready_status: int, ha_connections: int) -> bytes:
    return (
        "#!/usr/bin/python3\n"
        "import os\n"
        "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
        'host, port = os.environ["METRICS_ADDR"].rsplit(":", 1)\n'
        "class H(BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        '        if self.path == "/ready":\n'
        f"            self.send_response({ready_status})\n"
        "            self.end_headers()\n"
        '            self.wfile.write(b"ok" if ' + str(ready_status) + ' == 200 else b"not ready")\n'
        '        elif self.path == "/metrics":\n'
        "            self.send_response(200)\n"
        "            self.end_headers()\n"
        f'            self.wfile.write(b"cloudflared_tunnel_ha_connections {ha_connections}\\n")\n'
        "        else:\n"
        "            self.send_response(404)\n"
        "            self.end_headers()\n"
        "    def log_message(self, *args):\n"
        "        pass\n"
        "HTTPServer((host, int(port)), H).serve_forever()\n"
    ).encode("utf-8")


def _wait_upgrade_status(status_file: Path, expected_sha: str, *, timeout: float = 30.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if status_file.is_file():
            try:
                doc = json.loads(status_file.read_text(encoding="utf-8"))
            except ValueError:
                doc = {}
            if isinstance(doc, dict) and doc.get("sha256") == expected_sha:
                return doc
        time.sleep(0.5)
    fail("CONNECTOR_UPGRADE_STATUS_TIMEOUT")


def _unit_active(unit: str) -> bool:
    result = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True, timeout=15, check=False)
    return result.returncode == 0 and result.stdout.strip() == "active"


def _wait_upgrade_idle(*, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = subprocess.run(
            ["systemctl", "is-active", "cloudflared-platform-upgrade.service"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if result.stdout.strip() not in {"active", "activating", "deactivating"}:
            return
        time.sleep(0.2)
    fail("CONNECTOR_UPGRADE_SERVICE_STUCK")


def converge_drill(bundle: Path) -> dict:
    """The owner converge from a host installed before the slots (pre_ab_host.py); slot `a` then runs the install's
    placeholder again, as the A/B upgrade drill expects."""
    result = pre_ab_host.converge_drill(bundle, DROP_IN)
    DROP_IN.write_text(DROP_IN_TEXT)
    subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
    subprocess.run(["systemctl", "restart", CONNECTOR_UNIT], check=True, timeout=60)
    require(_unit_active(CONNECTOR_UNIT), "CONNECTOR_SLOT_A_NOT_ACTIVE")
    return result


def connector_ab_upgrade_drill() -> dict:
    """Exercise host connector A/B upgrade via systemd .path: good rollout (a->b) and bad-binary rollback (b->a)."""
    good_bin = _mock_connector_script(ready_status=200, ha_connections=4)
    bad_bin = _mock_connector_script(ready_status=503, ha_connections=0)
    good_sha = hashlib.sha256(good_bin).hexdigest()
    bad_sha = hashlib.sha256(bad_bin).hexdigest()
    payloads = {
        "/cloudflared/2026.9.1/cloudflared-linux-amd64": good_bin,
        "/cloudflared/2026.9.2/cloudflared-linux-amd64": bad_bin,
    }

    class ReleaseHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            body = payloads.get(self.path)
            if body is None:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), ReleaseHandler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    base_dir = Path("/usr/local/libexec/personal-cloud")
    control_dir = Path("/var/lib/personal-cloud/connector-upgrade")
    request_file = control_dir / "request.json"
    status_file = control_dir / "status.json"
    try:
        UPGRADE_DROP_IN.parent.mkdir(parents=True, exist_ok=True)
        UPGRADE_DROP_IN.write_text(
            "[Service]\n"
            + f"Environment=CONNECTOR_UPGRADE_SOURCE_ORIGIN=http://127.0.0.1:{port}\n"
            + "Environment=CONNECTOR_UPGRADE_READY_TIMEOUT=8\n"
            + "Environment=CONNECTOR_UPGRADE_POLL_INTERVAL=0.5\n"
        )
        subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
        require(_unit_active("cloudflared-platform@a.service"), "CONNECTOR_SLOT_A_NOT_ACTIVE")
        require(_unit_active("cloudflared-platform-upgrade.path"), "CONNECTOR_UPGRADE_PATH_NOT_ACTIVE")
        require(
            not LEGACY_CONNECTOR.exists() and not _unit_active(LEGACY_CONNECTOR.name), "CONNECTOR_LEGACY_UNIT_PRESENT"
        )

        # 1. Good upgrade: a -> b via .path trigger.
        request_file.write_text(json.dumps({"version": "2026.9.1", "sha256": good_sha}) + "\n", encoding="utf-8")
        good_status = _wait_upgrade_status(status_file, good_sha)
        require(
            good_status.get("outcome") == "switched" and good_status.get("active_slot") == "b",
            "CONNECTOR_GOOD_UPGRADE_FAILED",
        )
        require(_unit_active("cloudflared-platform@b.service"), "CONNECTOR_SLOT_B_NOT_ACTIVE")
        require(not _unit_active("cloudflared-platform@a.service"), "CONNECTOR_SLOT_A_STILL_ACTIVE")
        require((base_dir / "active-slot").read_text(encoding="utf-8").strip() == "b", "CONNECTOR_ACTIVE_SLOT_MISMATCH")
        require(
            hashlib.sha256((base_dir / "cloudflared").read_bytes()).hexdigest() == good_sha, "CONNECTOR_COMPAT_STALE"
        )

        # 2. Bad binary rollback: wait for upgrade unit to settle, remove slot a placeholder, then trigger bad rollout.
        _wait_upgrade_idle()
        DROP_IN.unlink(missing_ok=True)
        subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
        request_file.write_text(json.dumps({"version": "2026.9.2", "sha256": bad_sha}) + "\n", encoding="utf-8")
        bad_status = _wait_upgrade_status(status_file, bad_sha)
        require(
            bad_status.get("outcome") == "rolled_back"
            and bad_status.get("active_slot") == "b"
            and bad_status.get("failed_slot") == "a",
            "CONNECTOR_BAD_UPGRADE_NOT_ROLLED_BACK",
        )
        require(_unit_active("cloudflared-platform@b.service"), "CONNECTOR_SLOT_B_LOST_ON_ROLLBACK")
        require(not _unit_active("cloudflared-platform@a.service"), "CONNECTOR_FAILED_SLOT_A_STILL_ACTIVE")
        require(
            (base_dir / "active-slot").read_text(encoding="utf-8").strip() == "b", "CONNECTOR_ROLLBACK_SLOT_MISMATCH"
        )
        require(not (base_dir / "slots/a/cloudflared").exists(), "CONNECTOR_BAD_BINARY_NOT_REMOVED")
        require(
            hashlib.sha256((base_dir / "cloudflared").read_bytes()).hexdigest() == good_sha,
            "CONNECTOR_COMPAT_CORRUPTED",
        )
        return {"switched_to": "b", "rolled_back_from": "a"}
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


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
        ],
        ["journalctl", "-u", "cloudflared-platform-upgrade.service", "--no-pager", "-n", "60"],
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


def run_kubectl(*args: str, stdin: bytes | None = None) -> subprocess.CompletedProcess:
    """kubectl for the admission phase: its answer whatever it is (a refusal is an answer there)."""
    return subprocess.run([*KUBECTL, *args], input=stdin, capture_output=True, timeout=120, check=False)


class Phases:
    """Each phase's seconds since the previous one, for the phase lines and the final line's summary."""

    def __init__(self) -> None:
        self.started = self.last = time.monotonic()
        self.seconds: dict[str, int] = {}

    def log(self, name: str, value: dict) -> None:
        now = time.monotonic()
        self.seconds[name] = round(now - self.last)
        self.last = now
        log({"phase": name, **value, "seconds": self.seconds[name]})


def drill(work: Path, source_bundle: Path) -> dict:
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    phases = Phases()
    expected = json.loads((work / "expected.json").read_text())
    images = json.loads((work / "images.json").read_text())
    settings = json.loads((work / "credentials.json").read_text())["newsletter_env"]
    address, _port = router_origin(settings["NEWSLETTER_MODEL_ROUTER_URL"])
    # One CA for the run: the Router's and the fake Storage's certificates for the node address.
    paths = fake_router.certificates(work / "router", address)
    bundle = work / "bundle"
    manifest = patch_bundle(source_bundle, bundle, "https://" + address, paths["ca"].read_text())
    references = {service: item["reference"] for service, item in images.items()}
    require(
        {service: manifest["images"].get(service) for service in references} == references,
        "BUNDLE_IMAGES_NOT_THE_LAYOUTS",
    )
    credentials = work / "credentials.root.json"
    shutil.copyfile(work / "credentials.json", credentials)
    credentials.chmod(0o600)
    prepare_host(list(references.values()))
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
        code, events = install(bundle, credentials)
        require(code == 0 and phase(events, "bootstrap") == "complete_held", "INSTALL_FAILED")
        require(phase(events, "state_restore") == "restored", "STATE_NOT_RESTORED")
        require(router.counts["lists"] >= 1, "NEWSLETTER_DID_NOT_ASK_ITS_ROUTER")
        phases.log(
            "installed",
            {"restore": "restored", "pulls": pulls, "storage": dict(storage.counts), "router": dict(router.counts)},
        )
        restored_rows(Path(manifest["profile"]["state_root"]), expected)
        phases.log("restored_rows", {"rows": expected["rows"]})
        phases.log("backup_round_trip", backup_round_trip(storage, namespace, expected))
        image = manifest["images"]["platform"]
        phases.log("admission", admission_drill.run(run_kubectl, bundle, namespace, image, runtime["items"]))
        code, events = install(bundle, credentials)
        require(code == 0 and phase(events, "bootstrap") == "already_initialized", "REINSTALL_NOT_IDEMPOTENT")
        phases.log("reinstall", {"bootstrap": "already_initialized"})
        phases.log("pre_ab_converge", converge_drill(bundle))
        phases.log("connector_ab_upgrade", connector_ab_upgrade_drill())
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
    args = parser.parse_args()
    try:
        log(drill(args.work, args.bundle))
    except (DrillError, pre_ab_host.ConvergeDrillError, admission_drill.AdmissionDrillError) as error:
        log({"status": "failed", "code": str(error)})
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        log({"status": "failed", "code": "DRILL_INPUT_OR_HOST_INVALID"})
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
