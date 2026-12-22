"""Read the cluster with the official Kubernetes SDK and a rotating, namespace-scoped pod identity."""

import re
import threading
from pathlib import Path

from kubernetes import client
from kubernetes.client.exceptions import ApiException
from urllib3.exceptions import HTTPError

RESOURCES = {
    "Deployment": ("/apis/apps/v1", "deployments"),
    "ConfigMap": ("/api/v1", "configmaps"),
    "Pod": ("/api/v1", "pods"),
    "Node": ("/api/v1", "nodes"),
}
DEFAULT_TOKEN = "/var/run/secrets/kubernetes.io/serviceaccount/token"
DEFAULT_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"


class DependencyUnavailable(RuntimeError):
    """A fixed safe error; the raw SDK response never crosses the API or logs."""

    def __init__(self, *, missing: bool = False) -> None:
        super().__init__("KUBERNETES_UNAVAILABLE")
        self.missing = missing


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
        *,
        path_params: dict[str, str] | None = None,
        query_params: list[tuple[str, object]] | None = None,
        timeout: float,
    ) -> object:
        with self.lock:
            if self._api is None:
                self._api = client.ApiClient(self._configuration())
            # Generic SDK calls keep field casing, without discovery, a watch, or a parallel HTTP implementation.
            request = self._api.param_serialize(
                method="GET",
                resource_path=path,
                path_params=path_params,
                query_params=query_params or [],
                header_params={"Accept": "application/json"},
                body=None,
                auth_settings=["BearerToken"],
            )
            response = self._api.call_api(*request, _request_timeout=(min(3, timeout), max(0.01, timeout)))
            response.read()
            return self._api.response_deserialize(response, response_types_map={"200": "object"}).data

    def _get(
        self, kind: str, *, name: str | None = None, query: list[tuple[str, object]] | None = None, timeout: float
    ) -> dict:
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
            result = self._request(path, path_params=parameters, query_params=query, timeout=timeout)
            if not isinstance(result, dict):
                raise TypeError("invalid_kubernetes_response")
            return result
        except ApiException as error:
            raise DependencyUnavailable(missing=error.status == 404) from None
        except (HTTPError, OSError, ValueError, TypeError):
            raise DependencyUnavailable() from None

    def get(self, kind: str, name: str, *, timeout: float = 10) -> dict:
        return self._get(kind, name=name, timeout=timeout)

    def pods(self, deployment: str, *, timeout: float = 10) -> dict:
        return self._get("Pod", query=[("labelSelector", "app=" + deployment), ("limit", 20)], timeout=timeout)

    def nodes(self, *, timeout: float = 10) -> dict:
        """Node metadata for the observer CronJob; the daemon never reads it."""
        return self._get("Node", query=[("limit", 20)], timeout=timeout)

    def close(self) -> None:
        with self.lock:
            if self._api is not None:
                self._api.close()
