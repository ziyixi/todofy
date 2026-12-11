"""Placeholders: a release uploads a stand-in only for each bound Worker the account does not have, exporting exactly the
entrypoints its bindings name, and never touches a Worker that exists."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import placeholders
from api import ReleaseError
from deployments import release_units

sys.path.insert(0, str(Path(__file__).absolute().parents[2] / "service-catalog"))
from catalog import REPO, load_catalog  # noqa: E402

ACCOUNT = "a" * 32


class FakeCloud:
    def __init__(self, scripts):
        self.scripts, self.requests = scripts, []

    def call(self, path, **kwargs):
        self.requests.append(("call", path, kwargs))
        return [{"id": name, "etag": "synthetic"} for name in self.scripts]

    def send(self, path, **kwargs):
        self.requests.append(("send", path, kwargs))
        return {"id": path.rsplit("/", 1)[1]}


def config(name, *services):
    return {"name": name, "services": [dict(service) for service in services]}


class PlaceholderTests(unittest.TestCase):
    def test_bound_workers_are_the_callees_outside_the_release_with_their_entrypoints(self):
        configs = [
            config(
                "gateway",
                {"binding": "CORE", "service": "core"},
                {"binding": "A", "service": "other", "entrypoint": "Api"},
            ),
            config(
                "core", {"binding": "B", "service": "other", "entrypoint": "Ops"}, {"binding": "C", "service": "third"}
            ),
        ]
        self.assertEqual(placeholders.bound(configs), {"other": {"Api", "Ops"}, "third": set()})

    def test_invalid_names_are_refused_before_any_request(self):
        for service in (
            {"service": "Bad_Name"},
            {"service": "ok", "entrypoint": "lower"},
            {"service": "ok", "entrypoint": "Api; export default 1"},
        ):
            with self.subTest(service=service), self.assertRaises(ReleaseError):
                placeholders.bound([config("caller", service)])

    def test_module_exports_each_entrypoint_and_a_default_that_answer_503(self):
        code = placeholders.module({"Ops", "Api"})
        self.assertLess(code.index("export class Api "), code.index("export class Ops "))
        self.assertIn("extends WorkerEntrypoint", code)
        self.assertIn("status: 503", code)
        self.assertTrue(code.rstrip().endswith("export default { fetch: unavailable };"))
        self.assertNotIn("export class", placeholders.module(set()))

    def test_form_carries_the_metadata_and_the_module(self):
        body, content_type = placeholders.form({"Api"}, boundary="synthetic")
        self.assertEqual(content_type, "multipart/form-data; boundary=synthetic")
        text = body.decode()
        self.assertTrue(text.startswith("--synthetic\r\n") and text.endswith("--synthetic--\r\n"))
        metadata = text.split("\r\n\r\n", 1)[1].split("\r\n", 1)[0]
        self.assertEqual(
            json.loads(metadata),
            {"main_module": "placeholder.mjs", "compatibility_date": placeholders.COMPATIBILITY_DATE},
        )
        self.assertIn('name="placeholder.mjs"; filename="placeholder.mjs"', text)
        self.assertIn("application/javascript+module", text)
        self.assertIn("export class Api ", text)

    def test_only_missing_workers_are_uploaded(self):
        cloud = FakeCloud(["present", "caller"])
        counts = placeholders.ensure(
            cloud,
            ACCOUNT,
            [
                config(
                    "caller", {"service": "present", "entrypoint": "Ops"}, {"service": "missing", "entrypoint": "Api"}
                )
            ],
        )
        self.assertEqual(counts, {"bound": 2, "present": 1, "created": 1})
        self.assertEqual(
            [request[:2] for request in cloud.requests],
            [
                ("call", f"/accounts/{ACCOUNT}/workers/scripts"),
                ("send", f"/accounts/{ACCOUNT}/workers/scripts/missing"),
            ],
        )
        upload = cloud.requests[1][2]
        self.assertEqual(upload["method"], "PUT")
        self.assertIn(b"export class Api ", upload["data"])
        self.assertNotIn(b"Ops", upload["data"])

    def test_nothing_bound_or_everything_present_makes_no_upload(self):
        cloud = FakeCloud([])
        self.assertEqual(
            placeholders.ensure(cloud, ACCOUNT, [config("alone")]), {"bound": 0, "present": 0, "created": 0}
        )
        self.assertEqual(cloud.requests, [])
        cloud = FakeCloud(["a", "b"])
        self.assertEqual(
            placeholders.ensure(cloud, ACCOUNT, [config("c", {"service": "a"}, {"service": "b"})]),
            {"bound": 2, "present": 2, "created": 0},
        )
        self.assertEqual([kind for kind, *_ in cloud.requests], ["call"])

    def test_an_unexpected_script_list_is_refused(self):
        class Broken(FakeCloud):
            def call(self, path, **kwargs):
                return {"not": "a list"}

        with self.assertRaisesRegex(ReleaseError, "PLACEHOLDER_SCRIPTS_INVALID"):
            placeholders.ensure(Broken([]), ACCOUNT, [config("c", {"service": "a"})])


class RepositoryTests(unittest.TestCase):
    def test_every_release_binds_only_valid_workers_and_never_a_durable_object_host_it_would_stand_in_for(self):
        catalog = load_catalog()
        hosts = {
            binding.get("script_name")
            for item in catalog.configs.values()
            for binding in item.get("durable_objects", {}).get("bindings", [])
        }
        for unit, paths in release_units(REPO).items():
            if unit == "website":
                continue
            configs = [
                catalog.configs[name]
                for name in catalog.configs
                if any(worker["script"] == name and worker["config"] in paths for worker in catalog.workers)
            ]
            with self.subTest(unit=unit):
                self.assertEqual(len(configs), len(paths))
                self.assertFalse(set(placeholders.bound(configs)) & hosts)


if __name__ == "__main__":
    unittest.main()
