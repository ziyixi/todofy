"""Home's retirement deletes the 24 parts of the ops policy that a release no longer writes, and nothing else."""

import importlib.util
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/cloud-release"))
from api import ReleaseError

ROOT = Path(__file__).absolute().parents[3]

SPEC = importlib.util.spec_from_file_location("home_retirement", ROOT / "dashboard/deploy/retire-secrets.py")
if SPEC is None or SPEC.loader is None:
    raise ImportError("retire-secrets.py has no module loader")
retirement = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(retirement)

ACCOUNT = "a" * 32
PATH = f"/accounts/{ACCOUNT}/workers/scripts/home/secrets"
CONFIG = f'''name = "home"
account_id = "{ACCOUNT}"
'''


class HomeSecretRetirement(unittest.TestCase):
    def run_retirement(self, api, config=CONFIG):
        output = io.StringIO()
        with (
            patch.object(retirement, "Api", return_value=api),
            patch.object(retirement.Path, "read_text", return_value=config),
            patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "synthetic-private-token"}),
            redirect_stdout(output),
        ):
            result = retirement.main()
        self.assertNotIn("synthetic-private", output.getvalue())
        return result, json.loads(output.getvalue())["status"]

    def test_deletes_only_the_retired_parts_still_there(self):
        self.assertEqual(len(retirement.RETIRED), 24)
        api = Mock()
        names = ("OPS_POLICY_23", "OPS_POLICY_24", "OPS_POLICY_00", "PRIVATE_CATALOG_01", "ACCESS_OWNER")
        api.call.side_effect = [[{"name": name} for name in names], None, None]
        self.assertEqual(self.run_retirement(api), (0, "complete"))
        self.assertEqual(
            api.call.call_args_list,
            [
                call(PATH),
                call(PATH + "/OPS_POLICY_00", method="DELETE"),
                call(PATH + "/OPS_POLICY_23", method="DELETE"),
            ],
        )
        # The next release finds none of them.
        api = Mock()
        api.call.return_value = [{"name": "ACCESS_OWNER"}]
        self.assertEqual(self.run_retirement(api), (0, "complete"))
        api.call.assert_called_once_with(PATH)

    def test_another_worker_or_an_unreadable_list_deletes_nothing(self):
        api = Mock()
        self.assertEqual(self.run_retirement(api, CONFIG.replace("home", "tasks")), (1, "failed"))
        api.call.assert_not_called()
        for inventory in ({"name": "OPS_POLICY_00"}, [None], [{"name": "OPS_POLICY_00"}, {}]):
            with self.subTest(inventory=inventory):
                api = Mock()
                api.call.return_value = inventory
                self.assertEqual(self.run_retirement(api), (1, "failed"))
                api.call.assert_called_once_with(PATH)

    def test_a_refused_deletion_is_not_reported_as_complete(self):
        api = Mock()
        api.call.side_effect = [[{"name": "OPS_POLICY_00"}], ReleaseError("PROVIDER_HTTP_403")]
        self.assertEqual(self.run_retirement(api), (1, "failed"))


if __name__ == "__main__":
    unittest.main()
