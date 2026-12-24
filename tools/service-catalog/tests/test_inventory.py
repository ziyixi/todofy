"""Exact inventory fails on new objects and on missing registered resources."""

import contextlib
import copy
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import inventory
from catalog import CatalogError
from inventory import (
    compare,
    configuration_changes,
    expected,
    observe,
    pending,
    private_attachment,
    supplemental_expected,
)

SYNTHETIC = {
    "workers": {"result": [{"id": "demo"}]},
    "d1": {"result": [{"uuid": "synthetic-database"}], "result_info": {"total_count": 1, "total_pages": 1, "page": 1}},
    "do": {"result": [{"id": "synthetic-namespace"}], "result_info": {"total_count": 1, "total_pages": 1, "page": 1}},
    "r2": {"result": {"buckets": [{"name": "demo-bucket"}]}, "result_info": {}},
}


class FakeApi:
    def __init__(self, responses=None):
        self.responses = responses or SYNTHETIC
        self.requests = []

    def call(self, path, **kwargs):
        self.requests.append((path, kwargs))
        kind = (
            "workers"
            if path.endswith("/scripts")
            else ("d1" if "/d1/" in path else "do" if "/durable_objects/" in path else "r2")
        )
        return self.responses[kind]


class InventoryTests(unittest.TestCase):
    def test_catalogue_file_replaces_an_older_environment_value(self):
        fixture = json.dumps(self.private_fixture())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "catalogue.json"
            path.write_text(fixture)
            with patch.dict(inventory.os.environ, {"PRIVATE_CATALOG": "synthetic-invalid-value"}):
                self.assertEqual(inventory.private_catalog_input(path), fixture)
                self.assertEqual(inventory.private_catalog_input(None), "synthetic-invalid-value")

    def test_missing_or_empty_catalogue_file_never_uses_an_older_environment_value(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "catalogue.json"
            with patch.dict(inventory.os.environ, {"PRIVATE_CATALOG": json.dumps(self.private_fixture())}):
                for raw in (None, b"", b"\xff", b'{"invalid":"synthetic-value"}'):
                    if raw is not None:
                        path.write_bytes(raw)
                    with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_INVALID$"):
                        private_attachment(inventory.private_catalog_input(path))

    def test_catalogue_file_failure_is_sanitized_before_any_provider_request(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "catalogue.json"
            for raw in (None, "", '{"invalid":"synthetic-private-value"}'):
                if raw is not None:
                    path.write_text(raw)
                stdout, stderr = io.StringIO(), io.StringIO()
                with (
                    self.subTest(raw=raw),
                    patch.object(sys, "argv", ["inventory.py", "--private-catalog-file", str(path)]),
                    patch.dict(inventory.os.environ, {"PRIVATE_CATALOG": json.dumps(self.private_fixture())}),
                    patch("api.Api") as api,
                    contextlib.redirect_stdout(stdout),
                    contextlib.redirect_stderr(stderr),
                ):
                    self.assertEqual(inventory.main(), 1)
                    api.assert_not_called()
                self.assertEqual(stdout.getvalue(), "")
                self.assertEqual(stderr.getvalue().strip(), "PRIVATE_CATALOG_INVALID")

    def private_fixture(self):
        return json.loads((inventory.REPO / "dashboard/worker/test/fixtures/private-catalog.json").read_text())

    def attachment(self, value):
        return private_attachment(json.dumps(value))

    def test_private_attachment_adds_only_registered_identities(self):
        wanted = expected()
        self.assertIsNone(private_attachment(None))
        self.assertIsNone(private_attachment(""))
        attachment = self.attachment(self.private_fixture())
        merged = supplemental_expected(wanted, attachment)
        self.assertEqual(set(merged["workers"]) - set(wanted["workers"]), {"demo-edge-one", "demo-edge-two"})
        self.assertEqual(set(merged["r2"]) - set(wanted["r2"]), {"demo-store-one", "demo-store-two"})
        self.assertEqual(compare(merged, merged), [])
        actual = {**merged, "workers": [*merged["workers"], "unknown-extra"]}
        self.assertEqual(
            compare(merged, actual), [{"kind": "workers", "identity": "unknown-extra", "change": "unregistered"}]
        )
        self.assertEqual(attachment["registry"]["workers"][0]["entry"], attachment["registry"]["entries"][0]["id"])

    def test_private_attachment_shapes_it_cannot_read_fail_without_echoing_them(self):
        """Home's TypeScript parser validates the registration (dashboard/deploy/private-catalog.mjs runs it before
        every Home release); this reader refuses only what it cannot compare or put in a request path."""
        edits = [
            lambda value: value.pop("desired"),
            lambda value: value["registry"].update(workers={"synthetic-private-value": 1}),
            lambda value: value["registry"]["workers"][0].update(script="../synthetic-private-value"),
            lambda value: value["desired"]["workers"].update({"synthetic-private-value?x": {}}),
            lambda value: value["registry"]["resources"][0].update(kind="synthetic-private-value"),
        ]
        for edit in edits:
            value = copy.deepcopy(self.private_fixture())
            edit(value)
            with self.subTest(edit=edits.index(edit)), self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_INVALID$"):
                self.attachment(value)
        for raw in ("{", "[]", '"synthetic-private-value"'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_INVALID$"):
                private_attachment(raw)

    def test_private_configuration_comparison_is_read_only_and_detects_each_difference(self):
        attachment = self.attachment(self.private_fixture())

        class PrivateApi:
            def __init__(self):
                self.requests = []
                self.flags = {"enabled": False, "previews_enabled": False}

            def call(self, path):
                self.requests.append(path)
                if path.endswith("/settings"):
                    return {
                        "bindings": [{"name": "STORE", "type": "r2_bucket", "bucket_name": "unused-private-target"}]
                    }
                if path.endswith("/schedules"):
                    return {"schedules": []}
                if path.endswith("/subdomain"):
                    return self.flags
                if path.endswith("/domains"):
                    return [
                        {"hostname": "demo-" + name + ".ziyixi.science", "service": "demo-edge-" + name}
                        for name in ("one", "two")
                    ]
                if path.endswith("/routes"):
                    return []
                raise AssertionError("unexpected request")

        api = PrivateApi()
        self.assertEqual(configuration_changes(api, "synthetic-account", "synthetic-zone", attachment), 0)
        self.assertEqual(len(api.requests), 10)
        api.flags["enabled"] = True
        self.assertEqual(configuration_changes(api, "synthetic-account", "synthetic-zone", attachment), 2)

    def test_all_kinds_and_bootstrap_owned_state_are_registered(self):
        wanted = expected()
        self.assertIn("infra-state", wanted["r2"])
        self.assertEqual(compare(wanted, wanted), [])
        for kind in wanted:
            actual = {**wanted, kind: ["synthetic-extra"]}
            changes = compare(wanted, actual)
            self.assertEqual(sum(item["change"] == "missing" for item in changes), len(wanted[kind]))
            self.assertEqual(changes[-1]["change"], "unregistered")

    def test_private_mcp_namespace_is_registered_after_first_deployment(self):
        recorded = inventory.load_resources(inventory.REPO)["durable_objects"]
        if not recorded:
            # A new account before bootstrap's `finalize`: no namespace is recorded, so the Worker is still pending.
            self.assertIn("personal-mcp", pending()["workers"])
            return
        self.assertIn(recorded["personal-mcp-subscriptions"], expected()["do"])
        self.assertNotIn("personal-mcp", pending()["workers"])

    def test_a_new_account_waits_for_every_namespace_until_finalize_records_them(self):
        """bootstrap's `cloud --mode fresh` writes config/resources.toml with an empty Durable Object table; its
        `finalize` fills it from the first deployment. In between, every Worker that binds a Durable Object is pending
        (it may be absent, its namespaces expected nowhere), and the generated inventory still builds. One recorded
        namespace makes the table strict again."""
        resources = inventory.load_resources(inventory.REPO)
        fresh = {**resources, "durable_objects": {}}
        binding = {
            script
            for script, config in inventory.load_catalog(inventory.REPO).configs.items()
            if config.get("durable_objects", {}).get("bindings")
        }
        self.assertIn("home", binding)
        with patch.object(inventory, "load_resources", return_value=fresh):
            wanted, allowed = expected(), pending()
        self.assertEqual(wanted["do"], [])
        self.assertEqual(set(allowed["workers"]), binding)
        self.assertEqual(compare(wanted, wanted, allowed), [])
        if resources["durable_objects"]:
            one = dict(list(resources["durable_objects"].items())[:1])
            with (
                patch.object(inventory, "load_resources", return_value={**resources, "durable_objects": one}),
                self.assertRaises(KeyError),
            ):
                expected()

    def test_a_worker_before_its_first_deploy_may_be_absent_but_nothing_else_may(self):
        """FIRST_DEPLOY_PENDING: the Worker and its buckets stay registered, absent or present; its namespaces have no
        id yet (recall/docs/design.md section 11, which the example follows)."""
        resources = inventory.load_resources(inventory.REPO)
        if not resources["durable_objects"]:
            # A new account before `finalize`: stand in an established table, so only the listed Workers wait. An app
            # that has not been deployed anywhere yet has no namespace to record.
            configs = inventory.load_catalog(inventory.REPO).configs
            waiting = {
                inventory.DO_KEYS[binding["class_name"]]
                for script in inventory.FIRST_DEPLOY_PENDING
                for binding in configs[script].get("durable_objects", {}).get("bindings", [])
            }
            keys = sorted(set(inventory.DO_KEYS.values()) - waiting)
            resources = {**resources, "durable_objects": {key: f"{index:032x}" for index, key in enumerate(keys)}}
        with patch.object(inventory, "load_resources", return_value=resources):
            wanted = expected()
            self.assertLessEqual(set(pending()["workers"]), set(wanted["workers"]))
        recorded = {key: value for key, value in resources["durable_objects"].items() if key != "recall-state"}
        with (
            patch.object(inventory, "load_resources", return_value={**resources, "durable_objects": recorded}),
            patch.object(inventory, "FIRST_DEPLOY_PENDING", {"recall"}),
        ):
            allowed = pending()
        self.assertEqual(allowed, {"workers": ["recall"], "r2": ["recall-store"]})
        self.assertLessEqual(set(allowed["r2"]), set(wanted["r2"]))
        before = {kind: [name for name in names if name not in allowed.get(kind, ())] for kind, names in wanted.items()}
        self.assertEqual(compare(wanted, before, allowed), [])
        self.assertEqual(compare(wanted, wanted, allowed), [])
        self.assertEqual({item["identity"] for item in compare(wanted, before)}, {"recall", "recall-store"})
        for kind in wanted:
            actual = {**before, kind: [*before[kind][1:], "synthetic-extra"]}
            changes = compare(wanted, actual, allowed)
            with self.subTest(kind=kind):
                self.assertEqual([item["change"] for item in changes], ["missing", "unregistered"])

    def test_a_pending_workers_namespace_is_not_reported_and_no_other_is_hidden(self):
        rows = [
            {"id": "synthetic-pending", "script": "demo"},
            {"id": "synthetic-other", "script": "other"},
            {"id": "synthetic-unnamed"},
            {"id": "synthetic-odd", "script": ["demo"]},
        ]
        api = FakeApi({**SYNTHETIC, "do": {"result": rows, "result_info": {"total_count": 4, "total_pages": 1}}})
        self.assertEqual(
            observe(api, "synthetic-account", {"demo"})["do"], ["synthetic-odd", "synthetic-other", "synthetic-unnamed"]
        )
        self.assertEqual(len(observe(api, "synthetic-account")["do"]), 4)

    def test_a_database_awaiting_its_id_is_not_reported_and_no_other_is_hidden(self):
        rows = [
            {"uuid": "synthetic-new", "name": "demo"},
            {"uuid": "synthetic-other", "name": "other"},
            {"uuid": "synthetic-unnamed"},
        ]
        api = FakeApi({**SYNTHETIC, "d1": {"result": rows, "result_info": {"total_count": 3, "total_pages": 1}}})
        self.assertEqual(
            observe(api, "synthetic-account", unrecorded={"demo"})["d1"], ["synthetic-other", "synthetic-unnamed"]
        )
        self.assertEqual(len(observe(api, "synthetic-account")["d1"]), 3)
        item = {"name": "demo", "entry": "demo", "management": "infra"}
        catalog = SimpleNamespace(configs={}, entries=[{"id": "demo"}])
        for database, accepted in ((item, True), ({**item, "entry": "gone"}, False), ({**item, "id": "x"}, False)):
            extras = {"version": 1, "r2": [], "d1": [database]}
            with (
                self.subTest(database=database),
                patch("inventory.load_catalog", return_value=catalog),
                patch("inventory.load_resources", return_value={"durable_objects": {}}),
                patch("inventory.read_toml", return_value=extras),
            ):
                self.assertEqual(inventory.unrecorded_databases(), {"demo"})
                if accepted:
                    self.assertEqual(expected()["d1"], [])
                else:
                    with self.assertRaisesRegex(CatalogError, "account database awaiting its id"):
                        expected()

    def test_a_recorded_namespace_ends_the_pending_entry(self):
        """A new account's `finalize` writes every id at once, while the list still names the Worker."""
        catalog = SimpleNamespace(
            configs={"demo": {"durable_objects": {"bindings": [{"class_name": "RecallState"}]}}},
            entries=[{"id": "demo"}],
        )
        extras = {"version": 1, "r2": []}
        with (
            patch("inventory.load_catalog", return_value=catalog),
            patch("inventory.read_toml", return_value=extras),
            patch.object(inventory, "FIRST_DEPLOY_PENDING", {"demo"}),
        ):
            with patch("inventory.load_resources", return_value={"durable_objects": {}}):
                self.assertEqual(expected()["do"], [])
            with patch("inventory.load_resources", return_value={"durable_objects": {"recall-state": "synthetic"}}):
                self.assertEqual(expected()["do"], ["synthetic"])
                self.assertEqual(pending()["workers"], [])
            with (
                patch.object(inventory, "FIRST_DEPLOY_PENDING", {"unknown"}),
                self.assertRaisesRegex(CatalogError, "first-deploy pending Worker"),
            ):
                pending()

    def test_cannot_claim_complete_with_a_full_page(self):
        with self.assertRaisesRegex(ValueError, "bounded account inventory"):
            observe(
                FakeApi({**SYNTHETIC, "workers": {"result": [{"id": str(i)} for i in range(100)]}}), "synthetic-account"
            )

    def test_complete_inventory_retains_pagination_proof_and_uses_only_gets(self):
        api = FakeApi()
        self.assertEqual(
            observe(api, "synthetic-account"),
            {
                "workers": ["demo"],
                "d1": ["synthetic-database"],
                "do": ["synthetic-namespace"],
                "r2": ["demo-bucket"],
            },
        )
        self.assertEqual(len(api.requests), 4)
        self.assertTrue(all(kwargs == {"include_metadata": True} for _, kwargs in api.requests))

    def test_short_page_with_remaining_results_is_not_complete(self):
        for kind, info in [
            ("r2", {"cursor": "synthetic-next-page"}),
            ("d1", {"total_count": 2, "total_pages": 2, "page": 1}),
            ("do", {"total_count": 1, "total_pages": 2, "page": 1}),
            ("do", {"total_count": 1, "total_pages": 1, "page": 2}),
        ]:
            with self.subTest(kind=kind), self.assertRaisesRegex(CatalogError, "incomplete account inventory"):
                observe(FakeApi({**SYNTHETIC, kind: {**SYNTHETIC[kind], "result_info": info}}), "synthetic-account")

    def test_r2_complete_list_may_omit_optional_pagination_metadata(self):
        response = {"result": {"buckets": [{"name": "demo-bucket"}]}}
        self.assertEqual(observe(FakeApi({**SYNTHETIC, "r2": response}), "synthetic-account")["r2"], ["demo-bucket"])

    def test_missing_pagination_or_malformed_identities_fail_closed(self):
        failures = [
            ("d1", {"result": []}),
            ("r2", {"result": {"buckets": []}, "result_info": []}),
            ("r2", {"result": {"buckets": []}, "result_info": {"cursor": False}}),
            ("workers", {"result": [{"id": ""}]}),
            ("workers", {"result": [{"id": "demo"}, {"id": "demo"}]}),
            ("do", {"result": [{"id": 1}], "result_info": {"total_count": 1}}),
            ("d1", {"result": [], "result_info": {"total_count": False}}),
            ("d1", {"result": [], "result_info": {"total_count": 0, "page": True}}),
        ]
        for kind, response in failures:
            with self.subTest(kind=kind), self.assertRaises(CatalogError):
                observe(FakeApi({**SYNTHETIC, kind: response}), "synthetic-account")

    def expected_extras(self, extras, bound_buckets=()):
        catalog = SimpleNamespace(
            configs={"demo": {"r2_buckets": [{"bucket_name": name} for name in bound_buckets]}},
            entries=[{"id": "demo"}],
        )
        with (
            patch("inventory.load_catalog", return_value=catalog),
            patch("inventory.load_resources", return_value={}),
            patch("inventory.read_toml", return_value=extras),
        ):
            return expected()

    def test_extra_bucket_has_one_known_owner(self):
        item = {"name": "demo-state", "entry": "demo", "management": "bootstrap"}
        self.assertEqual(self.expected_extras({"version": 1, "r2": [item]})["r2"], ["demo-state"])
        for change in [{"entry": "unknown"}, {"entry": []}, {"management": "automatic"}, {"management": []}]:
            with self.subTest(field=list(change)), self.assertRaisesRegex(CatalogError, "account resource ownership"):
                self.expected_extras({"version": 1, "r2": [{**item, **change}]})
        for extras, bound in [([item, item], ()), ([item], ("demo-state",))]:
            with self.assertRaisesRegex(CatalogError, "duplicate account resource ownership"):
                self.expected_extras({"version": 1, "r2": extras}, bound)

    def test_established_external_backup_owner_remains_registered(self):
        item = {"name": "legacy-backup", "entry": "self-hosted", "management": "external"}
        self.assertEqual(self.expected_extras({"version": 1, "r2": [item]})["r2"], ["legacy-backup"])
        with self.assertRaisesRegex(CatalogError, "account resource ownership"):
            self.expected_extras({"version": 1, "r2": [{**item, "management": "bootstrap"}]})

    def test_extra_bucket_names_match_r2_rules_without_echoing_invalid_values(self):
        for name in ["ab", "a" * 64, "Demo", "demo.example", "-demo", "demo-", "demo_bucket"]:
            with self.subTest(name=name), self.assertRaises(CatalogError) as error:
                self.expected_extras({"version": 1, "r2": [{"name": name, "entry": "demo", "management": "external"}]})
            self.assertNotIn(name, str(error.exception))

    def test_extra_inventory_shape_is_exact(self):
        for extras in [
            {"version": True, "r2": []},
            {"version": 1, "r2": {}},
            {"version": 1, "r2": [None]},
            {"version": 1, "r2": [], "adopt_all": True},
        ]:
            with self.subTest(fields=list(extras)), self.assertRaises(CatalogError):
                self.expected_extras(extras)
