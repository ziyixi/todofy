"""Use the official Kubernetes SDK with a rotating, namespace-scoped pod identity."""

import re
import threading
from pathlib import Path
from typing import Protocol

from kubernetes import client
from kubernetes.client.exceptions import ApiException
from urllib3.exceptions import HTTPError

from .intent import RESTARTABLE

RESOURCES = {
    "Deployment": ("/apis/apps/v1", "deployments"),
    "CronJob": ("/apis/batch/v1", "cronjobs"),
    "Service": ("/api/v1", "services"),
    "ConfigMap": ("/api/v1", "configmaps"),
    "Pod": ("/api/v1", "pods"),
    "Node": ("/api/v1", "nodes"),
}
DEFAULT_TOKEN = "/var/run/secrets/kubernetes.io/serviceaccount/token"
DEFAULT_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
# The Pod template annotation a convergence restart sets (Kube.restart); a new value rolls the Deployment.
RESTARTED_AT = "personal-cloud.ziyixi.science/restarted-at"


class DependencyUnavailable(RuntimeError):
    """A fixed safe error; the raw SDK response never crosses the API or logs."""

    def __init__(self, *, missing: bool = False, conflict: bool = False) -> None:
        super().__init__("KUBERNETES_UNAVAILABLE")
        self.missing = missing
        self.conflict = conflict


class Kube(Protocol):
    """The cluster operations the release controller and its planner use: Client, or a test double."""

    def apply(self, resource: dict) -> None: ...
    def dry_run(self, resource: dict, *, timeout: float = 10) -> dict: ...
    def patch(self, kind: str, name: str, change: dict) -> None: ...
    def restart(self, deployment: str, stamp: str) -> None: ...
    def get(self, kind: str, name: str, *, timeout: float = 10) -> dict: ...
    def close(self) -> None: ...


class Client:
    def __init__(
        self,
        namespace: str,
        *,
        token_file: str = DEFAULT_TOKEN,
        ca_file: str = DEFAULT_CA,
        origin: str = "https://kubernetes.default.svc",
    ) -> None:
        if origin not in {
            "https://kubernetes.default.svc",
            "https://127.0.0.1:6443",
            "https://localhost:6443",
        }:
            raise ValueError("invalid_trusted_cluster_origin")
        self.origin = origin
        self.namespace = namespace
        self.token_file = Path(token_file)
        self.ca_file = ca_file
        self.lock = threading.Lock()
        self._api: client.ApiClient | None = None

    def _configuration(self) -> client.Configuration:
        config = client.Configuration()
        config.host = self.origin
        config.ssl_ca_cert = self.ca_file
        config.verify_ssl = True
        config.proxy = None
        config.retries = 0
        config.debug = False
        config.api_key_prefix["BearerToken"] = "Bearer"

        def refresh(configuration: client.Configuration) -> None:
            token = self.token_file.read_text().strip()
            if not re.fullmatch(r"[A-Za-z0-9_.-]{24,16384}", token):
                raise ValueError("invalid_projected_identity")
            configuration.api_key["BearerToken"] = token

        config.refresh_api_key_hook = refresh
        refresh(config)
        return config

    def _request(
        self,
        path: str,
        method: str,
        *,
        path_params: dict[str, str] | None = None,
        query_params: list[tuple[str, object]] | None = None,
        header_params: dict[str, str],
        body: dict | None = None,
        response_types_map: dict[str, str],
        timeout: tuple[float, float],
    ) -> object:
        with self.lock:
            if self._api is None:
                self._api = client.ApiClient(self._configuration())
            # Generic SDK calls keep field casing, without discovery, a watch, or a parallel HTTP implementation.
            request = self._api.param_serialize(
                method=method,
                resource_path=path,
                path_params=path_params,
                query_params=query_params or [],
                header_params=header_params,
                body=body,
                auth_settings=["BearerToken"],
            )
            response = self._api.call_api(*request, _request_timeout=timeout)
            response.read()
            return self._api.response_deserialize(response, response_types_map=response_types_map).data

    def _call(
        self,
        kind: str,
        method: str,
        *,
        name: str | None = None,
        body: dict | None = None,
        content_type: str = "application/json",
        query: list | None = None,
        timeout: float = 10,
    ) -> dict:
        if kind in {"Pod", "Node"} and method != "GET":
            raise ValueError("invalid_runtime_resource")
        prefix, collection = RESOURCES[kind]
        if kind == "Node":
            path = prefix + "/" + collection
            parameters = {}
        else:
            path = prefix + "/namespaces/{namespace}/" + collection
            parameters = {"namespace": self.namespace}
        if name is not None:
            path += "/{name}"
            parameters["name"] = name
        try:
            result = self._request(
                path,
                method,
                path_params=parameters,
                query_params=query or [],
                header_params={
                    "Content-Type": content_type,
                    "Accept": "application/json",
                },
                body=body,
                response_types_map={"200": "object", "201": "object"},
                timeout=(min(3, timeout), max(0.01, timeout)),
            )
            if not isinstance(result, dict):
                raise TypeError("invalid_kubernetes_response")
            return result
        except ApiException as error:
            raise DependencyUnavailable(missing=error.status == 404, conflict=error.status == 409) from None
        except (HTTPError, OSError, ValueError, TypeError):
            raise DependencyUnavailable() from None

    def apply(self, resource: dict) -> None:
        if resource["kind"] in {"Pod", "Node"} or resource["metadata"]["namespace"] != self.namespace:
            raise ValueError("invalid_runtime_resource")
        self._call(
            resource["kind"],
            "PATCH",
            name=resource["metadata"]["name"],
            body=resource,
            query=[("fieldManager", "personal-cloud"), ("force", "false")],
            content_type="application/apply-patch+yaml",
        )

    def dry_run(self, resource: dict, *, timeout: float = 10) -> dict:
        if resource["kind"] in {"Pod", "Node"} or resource["metadata"]["namespace"] != self.namespace:
            raise ValueError("invalid_runtime_resource")
        return self._call(
            resource["kind"],
            "PATCH",
            name=resource["metadata"]["name"],
            body=resource,
            query=[
                ("fieldManager", "personal-cloud"),
                ("force", "false"),
                ("dryRun", "All"),
            ],
            content_type="application/apply-patch+yaml",
            timeout=timeout,
        )

    def patch(self, kind: str, name: str, change: dict) -> None:
        # This manager owns only release control fields, separate from the baked manifests.
        # SSA also claims an unchanged value before the main manager relinquishes it.
        if kind == "ConfigMap":
            valid = change in (
                {"data": {"phase": "applying"}},
                {"data": {"phase": "activated"}},
            )
            api_version = "v1"
        elif kind == "CronJob":
            valid = (
                name == "newsletter-daily"
                and isinstance(change, dict)
                and set(change) == {"spec"}
                and isinstance(change["spec"], dict)
                and set(change["spec"]) == {"suspend"}
                and type(change["spec"]["suspend"]) is bool
            )
            api_version = "batch/v1"
        else:
            valid = False
        if not valid:
            raise ValueError("invalid_runtime_status")
        self._call(
            kind,
            "PATCH",
            name=name,
            body={
                "apiVersion": api_version,
                "kind": kind,
                "metadata": {"namespace": self.namespace, "name": name},
                **change,
            },
            query=[
                ("fieldManager", "personal-cloud-runtime-status"),
                ("force", "true"),
            ],
            content_type="application/apply-patch+yaml",
        )

    def restart(self, deployment: str, stamp: str) -> None:
        """Roll a declared Deployment (intent.RESTARTABLE) to new Pods, as `kubectl rollout restart` does: one Pod
        template annotation owned by its own apply manager, which neither the manifests nor the status fields hold."""
        if deployment not in RESTARTABLE or not isinstance(stamp, str) or not 1 <= len(stamp) <= 64:
            raise ValueError("invalid_runtime_restart")
        self._call(
            "Deployment",
            "PATCH",
            name=deployment,
            body={
                "apiVersion": "apps/v1",
                "kind": "Deployment",
                "metadata": {"namespace": self.namespace, "name": deployment},
                "spec": {"template": {"metadata": {"annotations": {RESTARTED_AT: stamp}}}},
            },
            query=[
                ("fieldManager", "personal-cloud-convergence"),
                ("force", "true"),
            ],
            content_type="application/apply-patch+yaml",
        )

    def get(self, kind: str, name: str, *, timeout: float = 10) -> dict:
        return self._call(kind, "GET", name=name, timeout=timeout)

    def pods(self, deployment: str, *, timeout: float = 10) -> dict:
        return self._call(
            "Pod",
            "GET",
            query=[("labelSelector", "app=" + deployment), ("limit", 20)],
            timeout=timeout,
        )

    def close(self) -> None:
        with self.lock:
            if self._api is not None:
                self._api.close()

    def nodes(self, *, timeout: float = 10) -> dict:
        """Read-only node metadata for the observer CronJob; never used by deployment admission."""
        return self._call("Node", "GET", query=[("limit", 20)], timeout=timeout)
