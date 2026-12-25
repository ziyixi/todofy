"""The table's checks against a real proto (watch.ui.v1), and what a tool takes from it."""

import copy
import json
import re
import unittest
from pathlib import Path

import compile_tools
from methods import MethodsError

WRITES = "read-write"
IMAGE = json.loads((Path(__file__).parent / "test.image.json").read_text(encoding="utf-8"))
READ = {"name": "a_get", "title": "Read", "description": "Read it.", "method": "GetWatch", "fields": ["name"]}
UPDATE = {
    "name": "a_update",
    "title": "Change",
    "description": "Change it.",
    "method": "UpdateWatch",
    "fields": ["watch.name", "watch.intent", "request_id"],
}
DELETE = {**READ, "name": "a_delete", "method": "DeleteWatch"}


def table(*tools: dict, access: str = "read", guide: str = "", **more: object) -> dict:
    given = {"service": "watch.ui.v1.WatchUiService", **more, "tools": copy.deepcopy(list(tools))}
    plugin = {"entrypoint": "WatchApi", "access": access}
    return {"app": "watch", **compile_tools.compiled_table(plugin, given, guide, IMAGE)}


class CompileToolsTest(unittest.TestCase):
    def refuses(self, message: str, *tools: dict, access: str = "read", guide: str = "", **more: object) -> None:
        with self.assertRaisesRegex(MethodsError, re.escape(message)):
            table(*tools, access=access, guide=guide, **more)

    def test_a_tool_takes_its_effect_its_binding_and_its_arguments_from_the_proto(self) -> None:
        read, update, delete = table(READ, UPDATE, DELETE, access=WRITES)["tools"]
        self.assertEqual((read["effect"], read["repeatable"]), ("read", True))
        self.assertEqual(read["binding"], {"verb": "GET", "path": "/api/v1/{name=watches/*}", "body": "", "mask": ""})
        self.assertEqual(read["method"], "watch.ui.v1.WatchUiService.GetWatch")
        self.assertEqual((update["effect"], update["repeatable"]), ("write", True))
        self.assertEqual(update["binding"]["mask"], "update_mask")
        self.assertEqual(delete["effect"], "destroy")
        schema = json.loads(update["input_schema"])
        self.assertEqual(sorted(schema["properties"]), ["request_id", "watch"])
        self.assertEqual(sorted(schema["properties"]["watch"]["properties"]), ["intent", "name"])
        self.assertFalse(schema["properties"]["watch"]["additionalProperties"])
        # An update names the watch and gives what changes, not all that a new watch needs.
        self.assertEqual(schema["properties"]["watch"]["required"], ["name"])
        self.assertNotIn("update_mask", update["input_schema"])
        self.assertEqual(schema["properties"]["watch"]["properties"]["name"]["pattern"], "^watches/[^/]+$")
        self.assertEqual([read[key] for key in ("untrusted", "upfront", "own_records")], [False, False, False])
        flagged = table({**READ, "upfront": True, "own_records": True})["tools"][0]
        self.assertEqual([flagged[key] for key in ("untrusted", "upfront", "own_records")], [False, True, True])
        self.assertIn("watches/{watch}", json.loads(read["input_schema"])["properties"]["name"]["description"])

    def test_a_table_says_a_field_in_its_own_words(self) -> None:
        words = {"watch.intent": "What the owner wants to learn.", "request_id": "", "name": "The watch."}
        tools = table({**READ, "words": {"name": "Its name."}}, UPDATE, access=WRITES, words=words)["tools"]
        read, update = [json.loads(tool["input_schema"])["properties"] for tool in tools]
        # A tool's own words win over the table's, and the empty ones leave the field's name to speak.
        self.assertEqual(read["name"]["description"], "Its name.")
        self.assertEqual(update["watch"]["properties"]["intent"]["description"], "What the owner wants to learn.")
        self.assertNotIn("description", update["request_id"])
        self.assertIn("watches/{watch}", update["watch"]["properties"]["name"]["description"])
        silent = table({**UPDATE, "words": {"watch.*": ""}}, access=WRITES, words={"watch": "It."})["tools"][0]
        fields = json.loads(silent["input_schema"])["properties"]
        self.assertEqual(fields["watch"]["description"], "It.")
        self.assertEqual([key for key, field in fields["watch"]["properties"].items() if "description" in field], [])
        self.refuses("words for watch.intent, which no tool opens", READ, words={"watch.intent": "Lost."})
        self.refuses("tool a_get: words for etag, which", {**READ, "words": {"etag": "Lost."}})

    def test_it_refuses_what_the_proto_does_not_have(self) -> None:
        self.refuses("no service watch.ui.v1.Nothing", READ, service="watch.ui.v1.Nothing")
        self.refuses("has no method GetNothing", {**READ, "method": "GetNothing"})
        self.refuses("no field nothing", {**READ, "fields": ["name", "nothing"]})
        self.refuses("no field nothing", {**UPDATE, "fields": ["watch.nothing"]}, access=WRITES)
        self.refuses("name has no fields", {**READ, "fields": ["name.part"]})

    def test_it_refuses_a_table_that_leaves_something_out_or_says_too_much(self) -> None:
        self.refuses("needs name: open it", {**READ, "fields": []})
        self.refuses("do not open it", {**UPDATE, "fields": ["watch.name", "update_mask"]}, access=WRITES)
        self.refuses("watch.etag is required but not open", {**UPDATE, "required": ["watch.etag"]}, access=WRITES)
        self.refuses("both whole and in part", {**UPDATE, "fields": ["watch", "watch.name"]}, access=WRITES)
        self.refuses("unknown destroys", {**DELETE, "destroys": True}, access=WRITES)
        self.refuses('access = "read-write"', UPDATE)
        self.refuses('access = "read"', READ, access=WRITES)
        self.refuses("unknown effect", {**READ, "effect": "read"})
        self.refuses("description is missing", {**READ, "description": " "})
        self.refuses("starts with a ## heading", READ, guide="No heading.")
        self.refuses("0 tools")

    def test_clear_lists_binds_empty_arrays_without_opening_the_field(self) -> None:
        image = copy.deepcopy(IMAGE)
        for file in image["file"]:
            for message in file.get("messageType", []):
                if message["name"] == "PreviewWatchRequest":
                    message.setdefault("field", []).append(
                        {
                            "name": "cleared_lists",
                            "number": 99,
                            "label": "LABEL_REPEATED",
                            "type": "TYPE_STRING",
                        }
                    )
        preview = {
            "name": "a_preview",
            "title": "Preview",
            "description": "Preview it.",
            "method": "PreviewWatch",
            "fields": ["watch"],
            "clear_lists": "cleared_lists",
        }
        plugin = {"entrypoint": "WatchApi", "access": WRITES}
        compiled = compile_tools.compiled_table(
            plugin, {"service": "watch.ui.v1.WatchUiService", "tools": [preview]}, "", image
        )["tools"][0]
        self.assertEqual(compiled["binding"]["cleared_lists"], "cleared_lists")
        self.assertNotIn("cleared_lists", compiled["input_schema"])
        with self.assertRaisesRegex(MethodsError, "needs a method with body: \\*"):
            table({**READ, "clear_lists": "name"})
        with self.assertRaisesRegex(MethodsError, "must name a repeated string field"):
            compile_tools.compiled_table(
                plugin,
                {"service": "watch.ui.v1.WatchUiService", "tools": [{**preview, "clear_lists": "watch"}]},
                "",
                image,
            )
        with self.assertRaisesRegex(MethodsError, "do not open it"):
            compile_tools.compiled_table(
                plugin,
                {
                    "service": "watch.ui.v1.WatchUiService",
                    "tools": [{**preview, "fields": ["watch", "cleared_lists"]}],
                },
                "",
                image,
            )

    def test_the_join_keeps_names_apart_and_versions_the_skill(self) -> None:
        one = table(READ, guide="## Watches\n\nLook first.\n")
        with self.assertRaisesRegex(MethodsError, "a_get is in watch and in other"):
            compile_tools.joined([one, {**one, "app": "other"}])
        base = "# Skill\n\n技能版本：00000000（原样留着）\n"
        skill = compile_tools.composed_skill(base)
        self.assertNotIn("Look first.", skill)
        self.assertRegex(skill, r"(?m)^技能版本：[0-9a-f]{8}（原样留着）$")
        self.assertNotEqual(skill, compile_tools.composed_skill(base + "A change to the core."))
        guides = compile_tools.guide_index("# Guides\n## cloud\nCloud text", [one])
        self.assertEqual(guides, {"watch": "## Watches\n\nLook first.", "cloud": "Cloud text"})
        with self.assertRaisesRegex(MethodsError, "duplicate guide"):
            compile_tools.guide_index("# Guides\n## watch\nDuplicate", [one])
        # What stands on the version line does not count, so the source may hold anything there.
        self.assertEqual(skill, compile_tools.composed_skill(base.replace("00000000", "")))
        with self.assertRaisesRegex(MethodsError, "exactly one line"):
            compile_tools.composed_skill("# Skill\n")


if __name__ == "__main__":
    unittest.main()
