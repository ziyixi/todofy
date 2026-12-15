"""Rebuild order: the repository's bindings give a complete callee-first plan; synthetic graphs show each rule; and
docs/rebuild.md shows the current plan and every app's declared recovery capabilities."""

import os
import sys
import unittest
from pathlib import Path
from typing import ClassVar

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import catalog
import rebuild_order
from catalog import Catalog
from rebuild_order import Plan


def service(callee: str, entrypoint: str | None = None) -> dict:
    binding = {"binding": callee.upper(), "service": callee}
    if entrypoint:
        binding["entrypoint"] = entrypoint
    return binding


def worker(*callees: dict, durable: tuple[str, ...] = ()) -> dict:
    config: dict = {"services": list(callees)}
    if durable:
        config["durable_objects"] = {
            "bindings": [{"name": f"D{i}", "class_name": "C", "script_name": host} for i, host in enumerate(durable)]
        }
    return config


class RepositoryPlanTest(unittest.TestCase):
    catalog: ClassVar[Catalog]
    plan: ClassVar[Plan]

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


class RebuildDocTest(unittest.TestCase):
    catalog: ClassVar[Catalog]
    plan: ClassVar[Plan]
    region: ClassVar[str]

    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = catalog.load_catalog()
        cls.plan = rebuild_order.plan(cls.catalog)
        cls.region = rebuild_order.doc_region(cls.catalog)

    def test_the_doc_shows_the_current_plan(self) -> None:
        # The Bazel target names the doc (//:rebuild_doc); the whole-repository audit, which stages no Markdown, skips.
        path = os.environ.get("REBUILD_DOC")
        if not path:
            self.skipTest("docs/rebuild.md is not staged in this run")
        current = Path(path).read_text()
        self.assertEqual(
            rebuild_order.replace_doc_region(current, self.region),
            current,
            "run python3 tools/service-catalog/rebuild_order.py --write",
        )

    def test_every_app_has_one_row_in_deploy_order_first(self) -> None:
        rows = [line.split(" | ")[0].removeprefix("| ") for line in self.region.splitlines() if line.startswith("| `")]
        self.assertEqual(sorted(rows), sorted(f"`{app}`" for app in self.catalog.platform))
        owner = {worker["script"]: worker["app"] for worker in self.catalog.workers}
        first = list(dict.fromkeys(owner[script] for script in self.plan.order))
        self.assertEqual(rows[: len(first)], [f"`{app}`" for app in first])

    def test_private_workers_are_counted_not_named(self) -> None:
        for name in self.plan.external:
            with self.subTest(name=name):
                self.assertNotIn(f"`{name}`", self.region)
                for entrypoint in self.plan.placeholders[name]:
                    self.assertNotIn(entrypoint, self.region)

    def test_cells_say_what_is_declared_or_why_not(self) -> None:
        self.assertEqual(
            rebuild_order.backup_cell({"form": "process", "name": "checkpoint", "every_hours": 1}),
            "进程 `checkpoint`，每 1 小时",
        )
        self.assertEqual(
            rebuild_order.backup_cell({"form": "binding", "name": "BACKUPS", "every_hours": None}), "R2 `BACKUPS`"
        )

        # Storage's R2 copy names the namespace its VPS backup job writes; a namespace copy is the app's own.
        def job(name):
            backup = {"opt_out": None, "form": "job", "name": name, "every_hours": None}
            return {"capabilities": {"backup": backup}}

        by_storage = {"opt_out": None, "namespace": None, "by": "storage"}
        self.assertEqual(
            rebuild_order.copy_cell(by_storage, job("kv-store-backup")), "Storage 的 R2 桶（`kv-copies/`）"
        )
        self.assertEqual(
            rebuild_order.copy_cell(by_storage, job("platform-backup")), "Storage 的 R2 桶（`vps-copies/`）"
        )
        with self.assertRaisesRegex(catalog.CatalogError, "second_copy job copy"):
            rebuild_order.copy_cell(by_storage, job("other-backup"))
        own = {"opt_out": None, "namespace": "demo-copies", "by": None}
        self.assertEqual(rebuild_order.copy_cell(own, {"capabilities": {}}), "Dropbox `demo-copies`")
        self.assertEqual(rebuild_order.drill_cell({"by": "self", "job": "drill"}), "自带（`drill`）")
        self.assertEqual(rebuild_order.drill_cell({"by": "storage", "job": None}), "Storage 每月")
        self.assertEqual(
            rebuild_order.skipped({"opt_out": "covered_by", "note": "x", "app": "storage"}), "随 `storage`"
        )
        self.assertEqual(rebuild_order.skipped({"opt_out": "pending", "note": "还没做", "app": None}), "待补：还没做")
        block = {"state": "stateful", "note": None, "vps": {"volumes": ["a", "b"]}, "capabilities": {}}
        self.assertEqual(rebuild_order.state_cell(block), "有；卷 `a`、`b`")
        self.assertEqual(rebuild_order.capability(block, "backup", rebuild_order.backup_cell), "—")
        self.assertEqual(rebuild_order.cell("a|b"), "a\\|b")

    def test_a_doc_without_one_region_is_refused(self) -> None:
        with self.assertRaisesRegex(catalog.CatalogError, "needs one"):
            rebuild_order.replace_doc_region("# no region\n", "body")
        self.assertEqual(
            rebuild_order.replace_doc_region(f"x\n{rebuild_order.DOC_START}\nold\n{rebuild_order.DOC_END}\ny\n", "new"),
            f"x\n{rebuild_order.DOC_START}\nnew\n{rebuild_order.DOC_END}\ny\n",
        )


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
        result = rebuild_order.plan_for({"a": worker(service("private", "NotesApi")), "b": worker(service("private"))})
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
