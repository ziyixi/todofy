"""The table against real protos (watch.ui.v1), and the page's calls against the table."""

import copy
import json
import re
import unittest
from pathlib import Path

import compile_programs
from methods import EFFECT, MethodsError

IMAGE = json.loads((Path(__file__).parent / "test.image.json").read_text(encoding="utf-8"))
WATCH = "watch.ui.v1.WatchUiService"


def manifest(**plugin: object) -> dict:
    return {
        "id": "watch",
        "entries": [{"id": "watch", "name": "Watch"}],
        "plugins": {"programs": {"entrypoint": "WatchApi", "access": "read-write", **plugin}},
    }


def table(*packages: str, image: dict = IMAGE, **plugin: object) -> dict:
    return compile_programs.compiled_table(manifest(**plugin), list(packages or ["watch.ui.v1"]), image)


def problems(source: str) -> list[str]:
    return compile_programs.page_problems(table("watch.ui.v1", "common.backup.v1"), {"page.tsx": source})


class CompileProgramsTest(unittest.TestCase):
    def test_every_method_is_listed_with_its_effect_its_address_and_its_messages(self) -> None:
        compiled = table()
        methods = {item["method"].removeprefix(f"{WATCH}."): item for item in compiled["methods"]}
        read, update, delete = methods["GetWatch"], methods["UpdateWatch"], methods["DeleteWatch"]
        self.assertEqual((read["effect"], read["verb"], read["path"]), ("read", "GET", "/api/v1/{name=watches/*}"))
        self.assertEqual((read["request"], read["response"]), ("watch.ui.v1.GetWatchRequest", "watch.ui.v1.Watch"))
        self.assertEqual((update["effect"], update["body"], update["mask"]), ("change", "watch", "update_mask"))
        self.assertTrue(update["takes_request_id"])
        self.assertEqual((delete["effect"], delete["response"]), ("delete", ""))
        self.assertTrue(read["description"])
        self.assertEqual((compiled["app"], compiled["title"], compiled["personal"]), ("watch", "Watch", False))

    def test_the_messages_refer_to_one_another_and_say_what_only_an_answer_has(self) -> None:
        schemas = json.loads(table()["schemas"])
        watch = schemas["watch.ui.v1.Watch"]
        self.assertTrue(watch["description"])
        self.assertTrue(watch["properties"]["create_time"]["readOnly"])
        self.assertNotIn("readOnly", watch["properties"]["intent"])
        for used in re.findall(r'"#/\$defs/([^"]+)"', json.dumps(schemas)):
            self.assertIn(used, schemas)

    def test_a_message_declared_in_another_is_written_under_both_names(self) -> None:
        image = copy.deepcopy(IMAGE)
        watch = next(
            message
            for file in image["file"]
            if file.get("package") == "watch.ui.v1"
            for message in file.get("messageType", [])
            if message["name"] == "Watch"
        )
        text = {"name": "text", "number": 1, "label": "LABEL_OPTIONAL", "type": "TYPE_STRING"}
        watch.setdefault("nestedType", []).append({"name": "Part", "field": [text]})
        part = {"type": "TYPE_MESSAGE", "typeName": ".watch.ui.v1.Watch.Part"}
        watch["field"].append({"name": "part", "number": 999, "label": "LABEL_OPTIONAL", **part})
        schemas = json.loads(table(image=image)["schemas"])
        self.assertIn("#/$defs/watch.ui.v1.Watch_Part", json.dumps(schemas["watch.ui.v1.Watch"]["properties"]["part"]))
        self.assertEqual(schemas["watch.ui.v1.Watch_Part"]["properties"], {"text": {"type": "string"}})

    def test_a_method_that_changes_something_must_say_what_it_does(self) -> None:
        image = copy.deepcopy(IMAGE)
        for file in image["file"]:
            for service in file.get("service", []):
                for method in service.get("method", []):
                    if method["name"] == "PauseWatch":
                        del method["options"][EFFECT]
        with self.assertRaisesRegex(MethodsError, "PauseWatch"):
            table(image=image)

    def test_the_plugin_says_the_access_the_table_needs_and_nothing_else(self) -> None:
        with self.assertRaisesRegex(MethodsError, 'access = "read-write"'):
            table(access="read")
        with self.assertRaisesRegex(MethodsError, "unknown host"):
            table(host="x")
        with self.assertRaisesRegex(MethodsError, "no method with a google.api.http binding"):
            table("common.effect.v1")
        self.assertTrue(table(personal=True)["personal"])

    def test_a_page_calls_only_what_is_in_the_table(self) -> None:
        self.assertEqual(problems("import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb'"), [])
        self.assertEqual(problems("import type { ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb'"), [])
        found = problems("import { type Program, ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb'")
        self.assertEqual(found, ["page.tsx: calls api.ui.v1.ApiUiService, which programs_api does not name"])

    def test_a_page_sends_a_request_only_to_an_address_in_the_table(self) -> None:
        self.assertEqual(problems("fetch(`/api/v1/watches/${id}`)"), [])
        self.assertEqual(problems("<a href='/watches/1'>, navigate('/settings')"), [])
        self.assertIn("/upload/x", problems("const to = `/upload/${id}`")[0])
        self.assertIn("/export", problems("fetch('/export?all=1')")[0])

    def test_the_catalog_holds_every_app_once_in_the_order_of_their_ids(self) -> None:
        other = {**table(), "app": "links"}
        self.assertEqual([app["app"] for app in compile_programs.joined([table(), other])["apps"]], ["links", "watch"])


if __name__ == "__main__":
    unittest.main()
