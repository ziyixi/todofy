"""Rebuild order: the repository's bindings give a complete callee-first plan; synthetic graphs show each rule."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import catalog
import rebuild_order


def service(callee: str, entrypoint: str | None = None) -> dict:
    binding = {"binding": callee.upper(), "service": callee}
    if entrypoint:
        binding["entrypoint"] = entrypoint
    return binding


def worker(*callees: dict, durable: tuple[str, ...] = ()) -> dict:
    config: dict = {"services": list(callees)}
    if durable:
        config["durable_objects"] = {"bindings": [{"name": f"D{i}", "class_name": "C", "script_name": host}
                                                  for i, host in enumerate(durable)]}
    return config


class RepositoryPlanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = catalog.load_catalog()
        cls.plan = rebuild_order.plan(cls.catalog)

    def test_every_catalog_worker_deploys_once(self) -> None:
        self.assertEqual(sorted(self.plan.order), sorted(self.catalog.configs))
        self.assertEqual(len(self.plan.order), len(set(self.plan.order)))

    def test_every_binding_is_satisfied_when_its_caller_deploys(self) -> None:
        position = {name: index for index, name in enumerate(self.plan.order)}
        for edge in rebuild_order.edges(self.catalog.configs):
            with self.subTest(edge=edge):
                if edge.callee in self.plan.placeholders:
                    self.assertEqual(edge.kind, "service")
                    if edge.entrypoint:
                        self.assertIn(edge.entrypoint, self.plan.placeholders[edge.callee])
                else:
                    self.assertLess(position[edge.callee], position[edge.caller])

    def test_placeholders_stand_in_only_for_outside_or_cycle_workers(self) -> None:
        in_cycle = {name for cycle in self.plan.cycles for name in cycle}
        self.assertTrue(set(self.plan.external) <= set(self.plan.placeholders))
        for name in self.plan.placeholders:
            with self.subTest(name=name):
                self.assertTrue(name in self.plan.external or name in in_cycle)
        for cycle in self.plan.cycles:
            self.assertTrue(set(cycle) & set(self.plan.placeholders), cycle)


class SyntheticPlanTest(unittest.TestCase):
    def test_chain_deploys_callee_first_without_placeholders(self) -> None:
        result = rebuild_order.plan_for({"a": worker(service("b")), "b": worker(service("c")), "c": worker()})
        self.assertEqual(result.order, ["c", "b", "a"])
        self.assertEqual(result.placeholders, {})
        self.assertEqual(result.cycles, [])

    def test_cycle_gets_the_fewest_placeholders_first_by_name(self) -> None:
        configs = {
            "a": worker(service("b", "Api")),
            "b": worker(service("c")),
            "c": worker(service("a", "Ops"), service("b")),
        }
        result = rebuild_order.plan_for(configs)
        self.assertEqual(result.cycles, [["a", "b", "c"]])
        self.assertEqual(list(result.placeholders), ["b"])
        self.assertEqual(result.placeholders["b"], ["Api"])
        self.assertEqual(result.order, ["a", "c", "b"])

    def test_outside_worker_is_a_placeholder_with_the_named_entrypoints(self) -> None:
        result = rebuild_order.plan_for({"a": worker(service("private", "NotesApi")),
                                         "b": worker(service("private"))})
        self.assertEqual(result.external, ["private"])
        self.assertEqual(result.placeholders, {"private": ["NotesApi"]})
        self.assertEqual(result.order, ["a", "b"])

    def test_cycle_is_broken_away_from_its_durable_object_host(self) -> None:
        result = rebuild_order.plan_for({"a": worker(service("b")), "b": worker(durable=("a",))})
        self.assertEqual(list(result.placeholders), ["b"])
        self.assertEqual(result.order, ["a", "b"])

    def test_durable_object_host_that_must_be_a_placeholder_is_refused(self) -> None:
        with self.assertRaisesRegex(catalog.CatalogError, "both ways"):
            rebuild_order.plan_for({"a": worker(durable=("b",)), "b": worker(durable=("a",))})
        with self.assertRaisesRegex(catalog.CatalogError, "Durable Object of outside"):
            rebuild_order.plan_for({"a": worker(durable=("outside",))})

    def test_durable_object_host_deploys_before_its_user(self) -> None:
        result = rebuild_order.plan_for({"a": worker(durable=("b",)), "b": worker()})
        self.assertEqual(result.order, ["b", "a"])


if __name__ == "__main__":
    unittest.main()
