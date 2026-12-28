"""A disposable K3s node. No host mounts, forwarded ports, external cluster or application credentials."""

from __future__ import annotations

import hashlib
import io
import json
import subprocess
import tarfile
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import registry
import yaml

PLATFORM = Path(__file__).absolute().parents[3] / "platform"
CONTROLLERS = PLATFORM / "flux/controllers"
K3S = "docker.io/rancher/k3s:v1.37.4-k3s1@sha256:df13d70f3ae9f8b4fc60516ef6c78d6f7da7367e41016611ed9a7f2e9b804f9a"
PAUSE = "rancher/mirrored-pause:3.6@sha256:74c4244427b7312c5b901fe0f67cbc53683d06f4f24c6faee65d4182bf0fa893"
PYTHON = "python:3.14-alpine@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193"
PREFIX = "local.invalid/drill:"
FLUX = "flux-system"
Json = dict[str, Any]


def archive(files: dict[str, bytes]) -> bytes:
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as tar:
        for name, body in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
    return output.getvalue()


def artifact(files: dict[str, bytes]) -> tuple[str, dict[str, bytes]]:
    """An immutable OCI layer for the real source controller, served by digest inside the isolated network."""
    blobs = {}

    def add(content: bytes, media: str) -> Json:
        digest = hashlib.sha256(content).hexdigest()
        blobs["blobs/sha256/" + digest] = content
        return {"mediaType": media, "size": len(content), "digest": "sha256:" + digest}

    manifest_type = "application/vnd.oci.image.manifest.v1+json"
    manifest = {
        "schemaVersion": 2,
        "mediaType": manifest_type,
        "config": add(b"{}", "application/vnd.cncf.flux.config.v1+json"),
        "layers": [add(archive(files), "application/vnd.cncf.flux.content.v1.tar+gzip")],
    }
    return add(json.dumps(manifest).encode(), manifest_type)["digest"], blobs


def docker(*args: str, data: bytes | None = None, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    result = subprocess.run(["docker", *args], input=data, capture_output=True, timeout=180, check=False)
    if check and result.returncode:
        raise RuntimeError("DRILL_DOCKER_" + args[0].upper())
    return result


def wait(check: Callable[[], bool], reason: str, timeout: float = 100) -> None:
    end = time.monotonic() + timeout
    while not check():
        if time.monotonic() >= end:
            raise RuntimeError(reason)
        time.sleep(1)


class Node:
    def __init__(self, name: str):
        self.name = name

    def kube(self, *args: str, data: str | None = None, check: bool = True) -> subprocess.CompletedProcess[bytes]:
        result = docker(
            "exec",
            "-i",
            self.name,
            "kubectl",
            "--request-timeout=75s",
            *args,
            data=data.encode() if data is not None else None,
            check=False,
        )
        if check and result.returncode:
            raise RuntimeError("DRILL_KUBE_" + args[0].upper())
        return result

    def get(self, ref: str, namespace: str = FLUX) -> Json:
        return json.loads(self.kube("get", ref, "-n", namespace, "-o", "json").stdout)

    def apply(self, *objects: Json) -> None:
        self.kube("apply", "--server-side", "-f", "-", data=yaml.safe_dump_all(objects))

    def ready(self) -> bool:
        result = self.kube("get", "node", "-o", "json", check=False)
        if result.returncode or not (rows := json.loads(result.stdout)["items"]):
            return False
        return (
            not rows[0]["spec"].get("taints")
            and any(c["type"] == "Ready" and c["status"] == "True" for c in rows[0]["status"]["conditions"])
            and self.kube("get", "sa", "default", check=False).returncode == 0
        )

    def load(self, alias: str, image: str) -> str:
        """Stream the pinned image into this node's containerd, without a host directory or registry login."""
        tag = PREFIX + alias
        if docker("image", "inspect", image, check=False).returncode:
            docker("pull", "--quiet", image)
        arch = json.loads(self.kube("get", "node", "-o", "json").stdout)["items"][0]["status"]["nodeInfo"][
            "architecture"
        ]
        with subprocess.Popen(
            ["docker", "image", "save", "--platform", "linux/" + arch, image],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as save:
            result = subprocess.run(
                [
                    "docker",
                    "exec",
                    "-i",
                    self.name,
                    "ctr",
                    "-n",
                    "k8s.io",
                    "images",
                    "import",
                    "--index-name",
                    tag,
                    "--no-unpack",
                    "-",
                ],
                stdin=save.stdout,
                capture_output=True,
                timeout=180,
                check=False,
            )
            if save.stdout:
                save.stdout.close()
            if save.wait(timeout=15) or result.returncode:
                raise RuntimeError("DRILL_IMAGE_IMPORT")
        return tag

    def storage(self) -> None:
        """Preload the two images used by the embedded local-path provisioner on this isolated node."""
        images = {
            "local-path-provisioner:v0.0.38": "fda898fc822433e0e6372c66eca1959c135d666a1677123782b6ce5364a2769c",
            "mirrored-library-busybox:1.38.0": "fd7dc98638c8e305f4dc34e979f1c0fdfdcaeb0fbf8fcff77ae834b6da3d7e6e",
        }
        for name, digest in images.items():
            ref = "docker.io/rancher/" + name
            tag = self.load(name.split(":")[0], ref + "@sha256:" + digest)
            docker("exec", self.name, "ctr", "-n", "k8s.io", "images", "tag", tag, ref)
        self.kube("rollout", "status", "deployment/local-path-provisioner", "-n", "kube-system", "--timeout=90s")

    def render(self, directory: Path) -> str:
        """Render the same kustomize inputs with the pinned node's kubectl, entirely offline."""
        target = "/tmp/drill-" + uuid.uuid4().hex
        files = {p.name: p.read_bytes() for p in directory.iterdir() if p.suffix in {".yaml", ".json"}}
        docker("exec", self.name, "mkdir", target)
        docker("exec", "-i", self.name, "tar", "-xzf", "-", "-C", target, data=archive(files))
        return self.kube("kustomize", target).stdout.decode()

    def flux(self) -> None:
        """Install the pinned controllers. Use the service IP in the source URL since this node has no DNS."""
        self.kube("create", "namespace", "personal-cloud")
        files = {p.name: p.read_bytes() for p in CONTROLLERS.glob("*.yaml")}
        docker("exec", self.name, "mkdir", "/tmp/controllers")
        docker("exec", "-i", self.name, "tar", "-xzf", "-", "-C", "/tmp/controllers", data=archive(files))
        resources = list(yaml.safe_load_all(self.kube("kustomize", "/tmp/controllers").stdout))
        self.apply(*(r for r in resources if r["kind"] != "Deployment"))
        address = self.get("service/source-controller")["spec"]["clusterIP"]
        for item in resources:
            if item["kind"] != "Deployment":
                continue
            container = item["spec"]["template"]["spec"]["containers"][0]
            name = item["metadata"]["name"]
            container["image"] = self.load(name, container["image"])
            container["imagePullPolicy"] = "Never"
            if name == "source-controller":
                container["args"] = [
                    f"--storage-adv-addr={address}:80" if arg.startswith("--storage-adv-addr=") else arg
                    for arg in container["args"]
                ]
            self.apply(item)
        for name in ("source-controller", "kustomize-controller"):
            self.kube("rollout", "status", "deployment/" + name, "-n", FLUX, "--timeout=70s")

    def repository(self, layers: dict[str, bytes]) -> str:
        """Serve only the synthetic artifact blobs using the clean-host drill's read-only registry implementation."""
        name = self.name + "-source"
        script = (
            "from pathlib import Path\nfrom http.server import ThreadingHTTPServer\n"
            "from registry import Layouts, handler\n"
            "ThreadingHTTPServer(('',5000),handler(Layouts({'fixture':[Path('.')]}),{})).serve_forever()\n"
        )
        docker(
            "run",
            "--rm",
            "--detach",
            "--name",
            name,
            "--network",
            self.name,
            "--user",
            "65534:65534",
            "--cap-drop=ALL",
            "--read-only",
            "--tmpfs",
            "/work:mode=1777",
            "--workdir",
            "/work",
            PYTHON,
            "sh",
            "-c",
            "until test -e go; do sleep 1; done; exec python -B serve.py",
        )
        docker(
            "exec",
            "-i",
            name,
            "tar",
            "-xzf",
            "-",
            data=archive({**layers, "registry.py": Path(registry.__file__).read_bytes(), "serve.py": script.encode()}),
        )
        docker("exec", name, "touch", "go")
        address = (
            docker("inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name)
            .stdout.decode()
            .strip()
        )
        return "oci://" + address + ":5000/fixture"


@contextmanager
def node(*, storage: bool = False) -> Iterator[Node]:
    version = json.loads((PLATFORM / "versions.json").read_text())["k3s"]["version"]
    if ":" + version.replace("+", "-") + "@" not in K3S:
        raise RuntimeError("DRILL_K3S_VERSION")
    name = "td-k3s-drill-" + uuid.uuid4().hex
    docker("network", "create", "--internal", name)
    try:
        docker(
            "run",
            "--name",
            name,
            "--network",
            name,
            "--privileged",
            "--detach",
            "--rm",
            "--tmpfs",
            "/run",
            "--tmpfs",
            "/var/run",
            "--memory",
            "3000m",
            "--cpus",
            "2",
            K3S,
            "server",
            "--disable=traefik,servicelb,metrics-server,coredns" + ("" if storage else ",local-storage"),
            "--disable-network-policy",
            "--flannel-iface=eth0",
            "--snapshotter=native",
            "--pause-image=" + PREFIX + "pause",
        )
        cluster = Node(name)
        wait(cluster.ready, "DRILL_NODE_NOT_READY")
        cluster.load("pause", PAUSE)
        if storage:
            cluster.storage()
        yield cluster
    finally:
        for container in (name + "-source", name):
            docker("stop", "--time", "5", container, check=False)
        docker("network", "rm", name)
