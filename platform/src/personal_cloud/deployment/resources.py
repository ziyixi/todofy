"""Render the baked Kustomize List; requests contain identities, never Kubernetes objects."""

import json
from collections.abc import Iterable
from copy import deepcopy
from importlib.resources import files

from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

from ..status_daemon.config import Configuration, Workload

DISCOVERY_LABEL = "fleet.ziyixi.science/workload"

NAMES = {
    ("Deployment", "codex-gateway"),
    ("Service", "codex-gateway"),
    ("ConfigMap", "codex-gateway-release"),
    ("Deployment", "kv-store"),
    ("Service", "kv-store"),
    ("ConfigMap", "kv-store-release"),
    ("CronJob", "kv-store-flush"),
    ("CronJob", "kv-store-backup"),
    ("Deployment", "newsletter"),
    ("Deployment", "newsletter-config-sync"),
    ("Deployment", "platform-runtime"),
    ("Deployment", "platform-services-tunnel"),
    ("CronJob", "newsletter-daily"),
    ("CronJob", "platform-observer"),
    ("CronJob", "platform-backup"),
    ("Service", "newsletter"),
    ("Service", "platform-runtime"),
    ("ConfigMap", "newsletter-release"),
    ("ConfigMap", "platform-release"),
    ("ConfigMap", "platform-runtime-config"),
}


def load() -> dict:
    raw = files("personal_cloud").joinpath("resources.json").read_text()
    if len(raw) > 256 * 1024:
        raise ValueError("invalid_resource_asset")
    value = json.loads(raw)
    if (
        not isinstance(value, dict)
        or value.get("apiVersion") != "v1"
        or value.get("kind") != "List"
        or not isinstance(value.get("items"), list)
        or len(value["items"]) != len(NAMES)
        or {(item.get("kind"), item.get("metadata", {}).get("name")) for item in value["items"]} != NAMES
    ):
        raise ValueError("invalid_resource_asset")
    return value


def configuration_wire(config: Configuration) -> dict:
    return {
        "version": 1,
        "repository": config.repository,
        "node_key": config.node_key,
        "namespace": config.namespace,
        "expected_daemons": list(config.expected_daemons),
        "workloads": [
            {
                "workload_key": item.key,
                "deployment": item.deployment,
                "container": item.container,
                "release_configmap": item.release_configmap,
                "adapter": item.adapter,
            }
            for item in config.workloads
        ],
    }


def repository(config: Configuration, adapter: str) -> str:
    """The adapter's image repository in the registry: the source repository's, lower case, and the adapter's suffix
    (the platform's also holds the host bundles, contracts/host-converge-v1)."""
    suffix = {
        "newsletter": "newsletter",
        "personal-cloud": "platform",
        "codex-gateway": "codex-gateway",
        "kv-store": "kv-store",
    }[adapter]
    return config.repository.split("/", 1)[0].lower() + "/" + config.repository.split("/", 1)[1].lower() + "-" + suffix


def image(config: Configuration, adapter: str, digest: str) -> str:
    return "ghcr.io/" + repository(config, adapter) + "@" + digest


class Renderer:
    ADAPTERS = frozenset({"newsletter", "personal-cloud", "codex-gateway", "kv-store"})

    def __init__(self, config: Configuration, *, asset: dict | None = None):
        self.config = config
        self.workloads = {item.adapter: item for item in config.workloads if item.adapter in self.ADAPTERS}
        selected = [item for item in config.workloads if item.adapter in self.ADAPTERS]
        if (
            not {"newsletter", "personal-cloud"} <= set(self.workloads)
            or len(selected) != len(self.workloads)
            or len({item.deployment for item in selected}) != len(selected)
            or len({item.release_configmap for item in selected}) != len(selected)
        ):
            raise ValueError("unsupported_release_profile")
        self.asset = load() if asset is None else deepcopy(asset)
        names = {(item["kind"], item["metadata"]["name"]) for item in self.asset["items"]}
        no_kv = {name for name in NAMES if not name[1].startswith("kv-store")}
        legacy = {name for name in no_kv if not name[1].startswith("codex-gateway")}
        allowed = [NAMES]
        if "kv-store" not in self.workloads:
            allowed.append(no_kv)
            if "codex-gateway" not in self.workloads:
                allowed.append(legacy)
        if names not in allowed or len(self.asset["items"]) != len(names):
            raise ValueError("invalid_resource_asset")

    @staticmethod
    def adapter(name: str) -> str:
        if name.startswith("codex-gateway"):
            return "codex-gateway"
        if name.startswith("kv-store"):
            return "kv-store"
        return "personal-cloud" if name.startswith("platform-") else "newsletter"

    def sources(self, targets: Iterable[pb.ReleaseTarget]) -> tuple[dict, ...]:
        selected = {target.workload_key for target in targets}
        return tuple(
            source
            for source in self.asset["items"]
            if (workload := self.workloads.get(self.adapter(source["metadata"]["name"]))) and workload.key in selected
        )

    def render(
        self,
        targets: tuple[pb.ReleaseTarget, ...],
        release_id: str,
        *,
        gate_key: str | None = None,
    ) -> tuple[dict, ...]:
        selected = {target.workload_key: target for target in targets}
        output = []
        for source in self.sources(targets):
            item = deepcopy(source)
            kind, name = item["kind"], item["metadata"]["name"]
            adapter = self.adapter(name)
            workload = self.workloads[adapter]
            target = selected[workload.key]
            item["metadata"]["namespace"] = self.config.namespace
            item["metadata"]["name"] = self._replacements().get(name, name)
            if kind == "ConfigMap":
                self._render_configmap(item, name, adapter, target)
            elif kind == "Service":
                item["spec"]["selector"] = {"app": workload.deployment}
            elif kind == "CronJob":
                self._render_cronjob(item, name, adapter, target)
            elif kind == "Deployment":
                self._render_deployment(
                    item, name, adapter=adapter, workload=workload, target=target, gate_key=gate_key
                )
            if kind in {"Deployment", "CronJob"}:
                self._label(item, kind, name, workload=workload, target=target)
            output.append(item)
        return tuple(output)

    def _replacements(self) -> dict[str, str]:
        """The asset's object names mapped to this configuration's names."""
        replacements = {
            "newsletter": self.workloads["newsletter"].deployment,
            "newsletter-release": self.workloads["newsletter"].release_configmap,
            "platform-runtime": self.workloads["personal-cloud"].deployment,
            "platform-release": self.workloads["personal-cloud"].release_configmap,
        }
        if "codex-gateway" in self.workloads:
            gateway = self.workloads["codex-gateway"]
            replacements.update(
                {
                    "codex-gateway": gateway.deployment,
                    "codex-gateway-release": gateway.release_configmap,
                }
            )
        if "kv-store" in self.workloads:
            kv = self.workloads["kv-store"]
            replacements.update(
                {
                    "kv-store": kv.deployment,
                    "kv-store-release": kv.release_configmap,
                }
            )
        return replacements

    def _render_configmap(self, item: dict, name: str, adapter: str, target: pb.ReleaseTarget) -> None:
        if name == "platform-runtime-config":
            item["data"] = {
                "runtime.json": json.dumps(
                    configuration_wire(self.config),
                    sort_keys=True,
                    separators=(",", ":"),
                )
            }
        else:
            item["data"] = {
                "source_sha": target.source_sha,
                "image": image(self.config, adapter, target.image_digest),
                "request_id": target.request_id,
            }

    def _render_cronjob(self, item: dict, name: str, adapter: str, target: pb.ReleaseTarget) -> None:
        if name == "newsletter-daily":
            item["spec"].pop("suspend", None)
        else:
            item["spec"]["suspend"] = False
        pod = item["spec"]["jobTemplate"]["spec"]["template"]["spec"]
        for container in (*pod.get("initContainers", []), *pod["containers"]):
            container["image"] = image(self.config, adapter, target.image_digest)
        if name == "platform-observer":
            self._observer_env(pod)

    def _observer_env(self, pod: dict) -> None:
        """The fleet observer's expected daemons, host key, namespace and runtime URL."""
        for container in (
            *pod.get("initContainers", []),
            *pod["containers"],
        ):
            variables = container.setdefault("env", [])
            variables[:] = [value for value in variables if value["name"] != "FLEET_EXPECTED_DAEMONS"]
            variables.append(
                {
                    "name": "FLEET_EXPECTED_DAEMONS",
                    "value": json.dumps(
                        list(self.config.expected_daemons),
                        separators=(",", ":"),
                    ),
                }
            )
        for container in pod["containers"]:
            runtime_url = "http://" + self.workloads["personal-cloud"].deployment + ":8080/api/v1/nodeStatus"
            runtime_configured = False
            for env in container.get("env", []):
                if env["name"] == "FLEET_HOST_KEY":
                    env.pop("valueFrom", None)
                    env["value"] = self.config.node_key
                elif env["name"] == "FLEET_KUBE_NAMESPACE":
                    env.pop("value", None)
                    env["valueFrom"] = {"fieldRef": {"fieldPath": "metadata.namespace"}}
                elif env["name"] == "FLEET_RUNTIME_URL":
                    env.pop("valueFrom", None)
                    env["value"] = runtime_url
                    runtime_configured = True
            if not runtime_configured:
                container.setdefault("env", []).append({"name": "FLEET_RUNTIME_URL", "value": runtime_url})

    def _render_deployment(
        self, item: dict, name: str, *, adapter: str, workload: Workload, target: pb.ReleaseTarget, gate_key: str | None
    ) -> None:
        if name == "platform-services-tunnel":
            # Keep replicas: 2, RollingUpdate (maxUnavailable: 0), pinned cloudflared image digest, and selector labels.
            return
        item["spec"]["strategy"] = {"type": "Recreate"}
        item["spec"]["replicas"] = 1
        pod = item["spec"]["template"]
        if name != "newsletter-config-sync":
            item["spec"]["selector"]["matchLabels"] = {"app": workload.deployment}
            pod["metadata"]["labels"] = {"app": workload.deployment}
        for init_container in pod["spec"].get("initContainers", []):
            init_container["image"] = image(self.config, adapter, target.image_digest)
            if name == "newsletter-config-sync":
                for env in init_container.get("env", []):
                    if env["name"] == "NEWSLETTER_CONFIG_REPOSITORY":
                        env["value"] = self.config.repository
        for container in pod["spec"]["containers"]:
            container["image"] = image(self.config, adapter, target.image_digest)
            if name == "newsletter-config-sync":
                for env in container.get("env", []):
                    if env["name"] == "NEWSLETTER_CONFIG_REPOSITORY":
                        env["value"] = self.config.repository
                continue
            container["name"] = workload.container
            release_env = {
                "codex-gateway": "CODEX_GATEWAY_RELEASE_REQUEST_ID",
                "kv-store": "KV_STORE_RELEASE_REQUEST_ID",
                "personal-cloud": "PLATFORM_RELEASE_REQUEST_ID",
            }
            values = (
                {
                    "NEWSLETTER_BOOTSTRAP_DRAIN_KEY": gate_key or "release-" + target.source_sha,
                    "NEWSLETTER_RELEASE_REQUEST_ID": target.request_id,
                }
                if adapter == "newsletter"
                else {release_env[adapter]: target.request_id}
            )
            for env in container.get("env", []):
                if env["name"] in values:
                    env.pop("valueFrom", None)
                    env["value"] = values.pop(env["name"])
            container.setdefault("env", []).extend({"name": key, "value": value} for key, value in values.items())

    @staticmethod
    def _label(item: dict, kind: str, name: str, *, workload: Workload, target: pb.ReleaseTarget) -> None:
        """The discovery label and release annotations of a Deployment's or CronJob's pods."""
        template = item["spec"]
        if kind == "CronJob":
            template = template["jobTemplate"]["spec"]
        alias = (
            workload.key
            if kind == "Deployment" and name not in {"newsletter-config-sync", "platform-services-tunnel"}
            else name
        )
        item["metadata"].setdefault("labels", {})[DISCOVERY_LABEL] = alias
        template["template"].setdefault("metadata", {}).setdefault("labels", {})[DISCOVERY_LABEL] = alias
        template["template"].setdefault("metadata", {}).setdefault("annotations", {}).update(
            {
                "personal-cloud/source-sha": target.source_sha,
                "personal-cloud/image-digest": target.image_digest,
                "personal-cloud/request-id": target.request_id,
            }
        )
