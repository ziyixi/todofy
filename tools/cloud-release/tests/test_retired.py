"""The check that a renamed or removed binding is retired in the same change."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import retired
from control import ROOT


class RetiredTest(unittest.TestCase):
    def test_a_name_given_up_and_not_listed_is_found(self):
        before = {"home": {"HOME_BACKUPS", "DB"}, "links": {"DB", "OLD_HOST"}, "gone": {"DB"}}
        now = {"home": {"BACKUPS", "DB"}, "links": {"DB"}, "new": {"DB"}}
        self.assertEqual(retired.forgotten(before, now, {}), ["home HOME_BACKUPS", "links OLD_HOST"])
        self.assertEqual(retired.forgotten(before, now, {"home": {"HOME_BACKUPS"}}), ["links OLD_HOST"])
        # Listed for one Worker is not listed for another.
        self.assertEqual(
            retired.forgotten(before, now, {"home": {"HOME_BACKUPS", "OLD_HOST"}}),
            ["links OLD_HOST"],
        )

    def test_secrets_are_left_out_and_every_other_kind_is_read(self):
        bindings = [
            {"name": "BACKUPS", "type": "r2_bucket"},
            {"name": "PUBLIC_HOST", "type": "plain_text"},
            {"name": "ACCESS_OWNER", "type": "secret_text"},
        ]
        text = json.dumps({"workers": {"home": {"bindings": bindings}}})
        self.assertEqual(retired.declared(text), {"home": {"BACKUPS", "PUBLIC_HOST"}})

    def test_the_generated_list_has_the_shape_this_reads(self):
        self.assertLessEqual({"BACKUPS", "BUILD_SHA"}, retired.declared((ROOT / retired.DESIRED).read_text())["home"])


if __name__ == "__main__":
    unittest.main()
