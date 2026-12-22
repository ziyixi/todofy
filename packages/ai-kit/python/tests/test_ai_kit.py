"""The Python kit against the vectors the TypeScript kit is held to."""

import json
import os
import unittest
from pathlib import Path
from typing import Any

import ai_kit

DATA = Path(os.environ["AI_KIT_TESTDATA"])


def read(name: str) -> Any:
    return json.loads((DATA / name).read_text(encoding="utf-8"))


class AiKitTest(unittest.TestCase):
    def test_renders_the_shared_vectors(self):
        feature = read("synthetic.json")
        for case in read("render.json"):
            with self.subTest(topic=case["vars"]["topic"]):
                rendered = ai_kit.render(feature, case["vars"], case.get("replace"))
                self.assertEqual([vars(text) for text in rendered.system], case["system"])
                self.assertEqual(rendered.input, case["input"])

    def test_the_digest_is_the_compilers_and_follows_a_replaced_text(self):
        feature = read("synthetic.json")
        self.assertEqual(ai_kit.digest(feature), feature["digest"])
        self.assertNotEqual(ai_kit.digest(feature, {"guide": "Saved by the owner."}), feature["digest"])

    def test_the_output_format_has_the_limits_its_inputs_give(self):
        feature = read("synthetic.json")
        self.assertEqual(ai_kit.output_schema(feature, {}), feature["output"])
        self.assertIsNone(ai_kit.output_schema({"output": {"type": "string"}}, {}))
        numbers = {"type": "array", "maxItems": "limit", "items": {"type": "integer"}}
        self.assertEqual(ai_kit.output_schema({"output": numbers}, {"limit": 3}), numbers | {"maxItems": 3})

    def test_every_failure_means_what_the_shared_table_says(self):
        for reason, rpc_code, kind, code in read("failures.json"):
            with self.subTest(reason=reason, rpc_code=rpc_code):
                self.assertEqual(ai_kit.failure_meaning(reason, rpc_code), (kind, code))


if __name__ == "__main__":
    unittest.main()
