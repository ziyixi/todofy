"""The daily fresh-account drill against a fake session: it plans the bootstrap's own files from empty state under a
key nothing writes, accepts only creates, and prints a fixed code otherwise."""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import fresh_drill
import infra_state

ACCOUNT = "0" * 31 + "a"
VALUES = {
    "account_id": ACCOUNT,
    "access_owner_emails": ["owner"],
    "access_github_owner_emails": ["owner"],
    "access_allowed_idp_ids": ["idp"],
    "access_github_idp_id": "idp",
}
ENV = {
    "CLOUDFLARE_API_TOKEN": "synthetic-token",
    "INFRA_STATE_PASSPHRASE": "synthetic-passphrase-0123",
    "INFRA_TFVARS": json.dumps(VALUES),
}


def change(address, actions, importing=False):
    item = {
        "address": address,
        "mode": "managed",
        "type": address.split("[", 1)[0].rsplit(".", 1)[0],
        "change": {"actions": actions},
    }
    if importing:
        item["change"]["importing"] = {"id": "x"}
    return item


CREATES = {
    "resource_changes": [
        change("cloudflare_zero_trust_access_policy.owner", ["create"]),
        change('cloudflare_d1_database.app["todofy"]', ["create"]),
    ]
}


def session_for(plan, operations, *, state=None, written=None, fail=False):
    heads = iter([state or 404, written or 404])

    class Session:
        def __init__(self, **kwargs):
            operations.append(("session", kwargs["environment"]))
            self.directory = kwargs["directory"]
            self.work = kwargs["work"]
            assert not any(self.work.iterdir())
            self.tofu = SimpleNamespace(init=self.init, headlines=lambda: ["Error: synthetic"])

        def init(self, environment):
            operations.append(("init", environment))
            operations.append(("files", sorted(path.name for path in self.directory.iterdir())))

        def s3(self, method, key):
            operations.append((method, key))
            return next(heads), b""

        def plan_full(self, name):
            if fail:
                raise infra_state.Refused("tofu plan failed")
            operations.append(("plan", name))
            rows = [("create", item["address"]) for item in plan["resource_changes"] if item["mode"] == "managed"]
            return 2, {"rows": rows}, "", plan

        def cleanup(self):
            operations.append(("cleanup",))

    return Session


class FreshDrillTest(unittest.TestCase):
    def drill(self, plan, **kwargs):
        operations = []
        with tempfile.TemporaryDirectory() as directory:
            result = fresh_drill.run(ENV, Path(directory), session_factory=session_for(plan, operations, **kwargs))
            self.assertEqual(list(Path(directory).iterdir()), [], "the work directory is removed")
        return result, operations

    def test_a_plan_of_creates_from_empty_state_passes_without_writing_anything(self):
        result, operations = self.drill(CREATES)
        self.assertEqual(result, {"status": "ok", "creates": 2})
        key = "fresh-drill/terraform.tfstate"
        self.assertEqual(operations[0], ("session", "fresh-drill"))
        self.assertEqual(operations[1], ("HEAD", key))
        self.assertEqual(operations[2], ("init", "fresh-drill"))
        files = operations[3][1]
        self.assertIn("versions.tf", files)
        self.assertIn(".terraform.lock.hcl", files)
        self.assertNotIn("imports.tf", files)
        self.assertEqual(operations[4:], [("plan", "fresh-drill"), ("HEAD", key), ("cleanup",)])

    def test_anything_but_a_create_fails_with_a_fixed_code(self):
        cases = (
            ({"resource_changes": []}, "BOOTSTRAP_PLAN_EMPTY"),
            (
                {"resource_changes": [change("cloudflare_zero_trust_access_policy.owner", ["create"], True)]},
                "FRESH_ADOPTION_NOT_ALLOWED",
            ),
            (
                {"resource_changes": [change("cloudflare_zero_trust_access_policy.owner", ["update"])]},
                "BOOTSTRAP_EXISTING_RESOURCE_CHANGE",
            ),
            (
                {"resource_changes": [change("cloudflare_zero_trust_access_policy.owner", ["no-op"])]},
                "FRESH_DRILL_NOT_EMPTY",
            ),
            (
                {"resource_changes": [change("cloudflare_worker_script.app", ["create"])]},
                "BOOTSTRAP_RESOURCE_OUTSIDE_SCOPE",
            ),
        )
        for plan, code in cases:
            with self.subTest(code=code):
                result, _ = self.drill(plan)
                self.assertEqual(result, {"status": "failed", "code": code})

    def test_the_drill_key_must_never_exist(self):
        result, operations = self.drill(CREATES, state=200)
        self.assertEqual(result, {"status": "failed", "code": "FRESH_DRILL_STATE_EXISTS"})
        self.assertNotIn(("init", "fresh-drill"), operations)
        result, _ = self.drill(CREATES, written=200)
        self.assertEqual(result, {"status": "failed", "code": "FRESH_DRILL_STATE_WRITTEN"})

    def test_a_failed_plan_keeps_only_sanitized_headlines(self):
        result, operations = self.drill(CREATES, fail=True)
        self.assertEqual(
            result, {"status": "failed", "code": "FRESH_DRILL_TOFU_FAILED", "headlines": ["Error: synthetic"]}
        )
        self.assertEqual(operations[-1], ("cleanup",))

    def test_main_prints_one_line_and_exits_by_status(self):
        with tempfile.TemporaryDirectory() as directory:
            env = dict(ENV, RUNNER_TEMP=directory)
            for result, code in (({"status": "ok", "creates": 3}, 0), ({"status": "failed", "code": "X"}, 1)):
                out = io.StringIO()
                with mock.patch.object(fresh_drill, "run", return_value=result), contextlib.redirect_stdout(out):
                    self.assertEqual(fresh_drill.main([], env), code)
                self.assertEqual(json.loads(out.getvalue()), {"event": "fresh_drill", **result})
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(fresh_drill.main([], {"RUNNER_TEMP": directory}), 1)
            self.assertEqual(
                json.loads(out.getvalue()),
                {"event": "fresh_drill", "status": "failed", "code": "FRESH_DRILL_INPUT_INVALID"},
            )
            self.assertNotIn("synthetic-token", out.getvalue())


if __name__ == "__main__":
    unittest.main()
