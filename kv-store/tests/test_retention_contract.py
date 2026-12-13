"""kv_store.sync.plan_kv_retention against contracts/backup-retention-v1: on every case Lean exports,
each copy `plan_kv_retention` deletes must be on `may_delete_pinned` for its `keep`, and referenced CAS
objects must remain untouched. Synthetic keys only."""

from __future__ import annotations

import json
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from kv_store.sync import KEEP_BASES, plan_kv_retention


def _contract_dir() -> Path:
    for root in (Path.cwd(), Path(__file__).parents[2]):
        if (root / "contracts/backup-retention-v1/cases.json").is_file():
            return root / "contracts/backup-retention-v1"
    raise FileNotFoundError("contracts/backup-retention-v1/cases.json: build //contracts/backup-retention-v1:cases")


def _base_key(day: int, seq: int) -> str:
    stamp = datetime(2026, 1, 1, 5 + seq, 23, tzinfo=UTC) + timedelta(days=day)
    return f"manifests/{stamp.strftime('%Y-%m-%dT%H%M%SZ')}-base.json"


class KvStoreRetentionContractTests(unittest.TestCase):
    def test_deletes_only_what_backup_retention_v1_allows(self) -> None:
        contract = _contract_dir()
        cases = json.loads((contract / "cases.json").read_text(encoding="utf-8"))
        registry = json.loads((contract / "implementations.json").read_text(encoding="utf-8"))
        entry = next(item for item in registry["cleanups"] if item["id"] == "kv-store-dropbox")

        self.assertEqual(cases["contract"], "backup-retention-v1")
        self.assertEqual(entry["keep"], KEEP_BASES)
        self.assertTrue(entry["pins_proven"])
        self.assertIn(str(KEEP_BASES), cases["keeps"])

        shared_obj = "objects/" + "a" * 64
        wrong: list[str] = []
        for case in cases["cases"]:
            key_to_id: dict[str, int] = {}
            id_to_unique_obj: dict[int, str] = {}
            complete_bases: list[str] = []
            incomplete_bases: list[str] = []
            referenced: dict[str, list[str]] = {}
            all_objects = [shared_obj]

            proven_key: str | None = None
            for copy_id, day, seq, done, proven in case["copies"]:
                key = _base_key(day, seq)
                key_to_id[key] = copy_id
                unique_obj = f"objects/{copy_id:064x}"
                id_to_unique_obj[copy_id] = unique_obj
                all_objects.append(unique_obj)
                if done:
                    complete_bases.append(key)
                    referenced[key] = [shared_obj, unique_obj]
                else:
                    incomplete_bases.append(key)
                if proven and done:
                    proven_key = key

            plan = plan_kv_retention(
                complete_bases=complete_bases,
                incomplete_bases=incomplete_bases,
                deltas=(),
                all_object_keys=all_objects,
                referenced_by_manifest=referenced,
                keep=entry["keep"],
                pinned=proven_key,
            )
            deleted_keys = set(plan["delete_bases"]) | set(plan["delete_incomplete"])
            deleted_ids = {key_to_id[key] for key in deleted_keys}
            allowed_ids = set(case["may_delete_pinned"][str(entry["keep"])])
            if outside := sorted(deleted_ids - allowed_ids):
                wrong.append(f"case {case['id']}: deleted {outside}")

            deleted_objs = set(plan["delete_objects"])
            for copy_id, day, seq, done, _ in case["copies"]:
                key = _base_key(day, seq)
                if done and key not in deleted_keys:
                    self.assertNotIn(shared_obj, deleted_objs)
                    self.assertNotIn(id_to_unique_obj[copy_id], deleted_objs)

        self.assertEqual(wrong, [])
        self.assertGreater(len(cases["cases"]), 400)


if __name__ == "__main__":
    unittest.main()
