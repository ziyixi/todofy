"""Official SDK and HTTP boundaries, without a real network or pod credential."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from kubernetes.client.exceptions import ApiException
from personal_cloud.deployment.kubernetes import Client, DependencyUnavailable
from urllib3.response import HTTPResponse


class Kubernetes(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.token = Path(self.directory.name) / "token"
        self.token.write_text("first-synthetic-token-value")
        self.calls = []
        owner = self

        class FakeResponse:
            def __init__(inner, record):
                inner.record = record
                inner.was_read = False

            def read(inner):
                inner.was_read = True
                return b"{}"

        class SDK:
            def __init__(inner, configuration):
                inner.configuration = configuration

            def param_serialize(inner, *, method, resource_path, **options):
                identity = inner.configuration.get_api_key_with_prefix("BearerToken")
                record = [resource_path, method, dict(options), identity, inner.configuration]
                return (method, resource_path, record)

            def call_api(inner, method, url, record, *, _request_timeout=None):
                record[2]["_request_timeout"] = _request_timeout
                return FakeResponse(record)

            def response_deserialize(inner, response, *, response_types_map=None):
                owner.assertTrue(response.was_read)
                response.record[2]["response_types_map"] = response_types_map
                owner.calls.append(tuple(response.record))
                return SimpleNamespace(
                    data={
                        "metadata": {"resourceVersion": "123"},
                        "status": {"observedGeneration": 7},
                    }
                )

            def close(inner):
                pass

        self.factory = patch("personal_cloud.deployment.kubernetes.client.ApiClient", SDK)
        self.factory.start()
        self.addCleanup(self.factory.stop)
        self.client = Client("personal-cloud", token_file=str(self.token), ca_file="synthetic-ca")
        self.addCleanup(self.client.close)

    def test_stable_namespace_api_projected_rotation_and_physical_field_casing(self):
        value = self.client.get("Deployment", "newsletter", timeout=2)
        self.assertEqual(value["status"], {"observedGeneration": 7})
        self.token.write_text("rotated-synthetic-token-value")
        self.client.pods("newsletter", timeout=1)
        first, last = self.calls
        self.assertEqual(
            first[:2],
            ("/apis/apps/v1/namespaces/{namespace}/deployments/{name}", "GET"),
        )
        self.assertEqual(
            first[2]["path_params"],
            {"namespace": "personal-cloud", "name": "newsletter"},
        )
        self.assertEqual(
            last[2]["query_params"],
            [("labelSelector", "app=newsletter"), ("limit", 20)],
        )
        self.assertEqual(first[3], "Bearer first-synthetic-token-value")
        self.assertEqual(last[3], "Bearer rotated-synthetic-token-value")
        self.assertEqual(last[2]["_request_timeout"], (1, 1))
        self.assertEqual(first[2]["response_types_map"], {"200": "object"})
        self.assertEqual(first[4].host, "https://kubernetes.default.svc")
        self.assertTrue(first[4].verify_ssl)
        self.assertEqual(first[4].ssl_ca_cert, "synthetic-ca")
        self.assertIsNone(first[4].proxy)
        self.assertEqual(first[4].retries, 0)
        self.assertFalse(first[4].debug)

    def test_host_origin_and_nodes_are_fixed_readonly_sdk_operations(self):
        host = Client(
            "personal-cloud",
            token_file=str(self.token),
            ca_file="synthetic-ca",
            origin="https://127.0.0.1:6443",
        )
        self.addCleanup(host.close)
        host.nodes(timeout=2)
        self.assertEqual(self.calls[-1][0:2], ("/api/v1/nodes", "GET"))
        self.assertEqual(self.calls[-1][2]["path_params"], {})
        self.assertEqual(self.calls[-1][2]["query_params"], [("limit", 20)])
        self.assertEqual(self.calls[-1][4].host, "https://127.0.0.1:6443")
        for origin in (
            "https://public.example",
            "http://127.0.0.1:6443",
            "https://127.0.0.1:6443/path",
        ):
            with self.assertRaises(ValueError):
                Client("personal-cloud", origin=origin)
        self.assertEqual(len(self.calls), 1)

    def test_sdk_errors_preserve_missing_semantics_without_provider_text(self):
        self.client.get("ConfigMap", "newsletter-release")
        for status in (404, 403, 500):
            with (
                self.subTest(status=status),
                patch.object(
                    self.client._api,
                    "call_api",
                    side_effect=ApiException(status=status, reason="private-provider-body"),
                ),
                self.assertRaises(DependencyUnavailable) as error,
            ):
                self.client.get("ConfigMap", "newsletter-release")
            self.assertEqual(error.exception.missing, status == 404)
            self.assertEqual(str(error.exception), "KUBERNETES_UNAVAILABLE")


class KubernetesTransport(unittest.TestCase):
    def test_real_sdk_http_authorization_retains_prefix_after_token_rotation(self):
        with tempfile.TemporaryDirectory() as directory:
            token = Path(directory) / "token"
            token.write_text("first-synthetic-token-value")
            calls = []

            def request(manager, method, url, **options):
                calls.append((method, url, options["headers"]["authorization"]))
                return HTTPResponse(
                    body=b'{"status":{"observedGeneration":7}}',
                    status=200,
                    headers={"Content-Type": "application/json"},
                )

            active = Client("personal-cloud", token_file=str(token), ca_file="synthetic-ca")
            self.addCleanup(active.close)
            with patch(
                "kubernetes.client.rest.urllib3.PoolManager.request",
                autospec=True,
                side_effect=request,
            ):
                first = active.get("Deployment", "newsletter")
                token.write_text("rotated-synthetic-token-value")
                second = active.get("Deployment", "newsletter")

            self.assertEqual(first["status"], {"observedGeneration": 7})
            self.assertEqual(second, first)
            self.assertEqual(
                calls,
                [
                    (
                        "GET",
                        "https://kubernetes.default.svc/apis/apps/v1/namespaces/personal-cloud/deployments/newsletter",
                        "Bearer first-synthetic-token-value",
                    ),
                    (
                        "GET",
                        "https://kubernetes.default.svc/apis/apps/v1/namespaces/personal-cloud/deployments/newsletter",
                        "Bearer rotated-synthetic-token-value",
                    ),
                ],
            )


if __name__ == "__main__":
    unittest.main()
