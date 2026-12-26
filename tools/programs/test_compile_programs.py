"""The table against real protos (watch.ui.v1), and the page's calls against the table."""

import contextlib
import copy
import io
import json
import re
import tempfile
import unittest
from pathlib import Path

import compile_programs
from methods import EFFECT, HTTP, MethodsError

IMAGE = json.loads((Path(__file__).parent / "test.image.json").read_text(encoding="utf-8"))
WATCH = "watch.ui.v1.WatchUiService"
LEVEL = "idempotencyLevel"


def manifest(**plugin: object) -> dict:
    return {
        "id": "watch",
        "entries": [{"id": "watch", "name": "Watch"}],
        "plugins": {"programs": {"entrypoint": "WatchApi", "access": "read-write", **plugin}},
    }


# What these packages have that is given one at a time.
ALONE = {
    "watch.ui.v1": {"DeleteWatch": "删除一个监视"},
    "books.ui.v1": dict.fromkeys(["CreateBook", "FinishUpload", "ConvertBook", "DeleteMark"], "虚构的说明"),
}


def table(
    *packages: str,
    image: dict = IMAGE,
    alone: dict[str, str] | None = None,
    leave_out: list[str] | None = None,
    **plugin: object,
) -> dict:
    named = list(packages or ["watch.ui.v1"])
    if alone is None:
        alone = {name: text for package in named for name, text in ALONE.get(package.partition("=")[0], {}).items()}
    return compile_programs.compiled_table(manifest(**plugin), named, image, alone=alone, leave_out=leave_out or [])


def with_options(name: str, options: dict) -> dict:
    """The image where the method of this name has these options too; None takes one away."""
    image = copy.deepcopy(IMAGE)
    services = [service for file in image["file"] for service in file.get("service", [])]
    [method] = [method for service in services for method in service["method"] if method["name"] == name]
    method["options"] = {key: value for key, value in {**method["options"], **options}.items() if value is not None}
    return image


def problems(source: str) -> list[str]:
    return compile_programs.page_problems(table("watch.ui.v1", "common.backup.v1"), {"page.tsx": source})


class CompileProgramsTest(unittest.TestCase):
    def test_read_does_not_use_a_request_id_even_when_the_request_declares_one(self) -> None:
        image = copy.deepcopy(IMAGE)
        messages = {
            message["name"]: message
            for file in image["file"]
            if file.get("package") == "watch.ui.v1"
            for message in file.get("messageType", [])
        }
        request_id = next(field for field in messages["UpdateWatchRequest"]["field"] if field["name"] == "request_id")
        messages["GetWatchRequest"]["field"].append(request_id)
        [read] = table("watch.ui.v1=GetWatch", image=image, alone={}, access="read")["methods"]
        self.assertEqual(read["effect"], "read")
        self.assertFalse(read["takes_request_id"])

    def test_every_method_is_listed_with_its_effect_its_address_and_its_messages(self) -> None:
        compiled = table()
        methods = {item["method"].removeprefix(f"{WATCH}."): item for item in compiled["methods"]}
        read, update, delete = methods["GetWatch"], methods["UpdateWatch"], methods["DeleteWatch"]
        self.assertEqual((read["effect"], read["verb"], read["path"]), ("read", "GET", "/api/v1/{name=watches/*}"))
        self.assertEqual((read["request"], read["response"]), ("watch.ui.v1.GetWatchRequest", "watch.ui.v1.Watch"))
        self.assertEqual((update["effect"], update["body"], update["mask"]), ("change", "watch", "update_mask"))
        self.assertTrue(update["takes_request_id"])
        self.assertEqual((delete["effect"], delete["response"]), ("delete", ""))
        self.assertRegex(delete["description"], "^Delete")
        self.assertEqual((compiled["app"], compiled["title"], compiled["personal"]), ("watch", "Watch", False))

    def test_the_app_is_called_what_home_calls_it(self) -> None:
        names = [{"id": "home", "name": "Console"}, {"id": "watch", "name": "Watch"}]
        self.assertEqual(compile_programs.display_name({"id": "watch", "entries": names}), "Watch")
        # Home's own entry is `home`, the only one of `dashboard`.
        self.assertEqual(compile_programs.display_name({"id": "dashboard", "entries": names[:1]}), "Console")
        for entries in ([], names):
            with self.assertRaisesRegex(compile_programs.MethodsError, "no .* named dashboard"):
                compile_programs.display_name({"id": "dashboard", "entries": entries})

    def test_of_a_service_passed_on_in_part_only_the_named_methods_are_listed(self) -> None:
        compiled = table("watch.ui.v1=GetWatch,DeleteWatch")
        listed = [item["method"] for item in compiled["methods"]]
        self.assertEqual(listed, [f"{WATCH}.GetWatch", f"{WATCH}.DeleteWatch"])
        self.assertIn("watch.ui.v1.Watch", json.loads(compiled["schemas"]))
        with self.assertRaisesRegex(compile_programs.MethodsError, "has no method Gone"):
            table("watch.ui.v1=GetWatch,Gone")

    def test_a_file_is_the_body_or_the_answer_and_no_message_has_it(self) -> None:
        compiled = table("books.ui.v1")
        methods = {item["method"].rpartition(".")[2]: item for item in compiled["methods"]}
        upload, download, read = methods["UploadPart"], methods["DownloadOriginal"], methods["GetShelf"]
        files = [(item["takes_file"], item["answers_file"], item["response"]) for item in (upload, download)]
        self.assertEqual(files, [(True, False, ""), (False, True, "")])
        self.assertEqual((read["takes_file"], read["answers_file"]), (False, False))
        self.assertEqual((upload["verb"], upload["path"], upload["body"]), ("PUT", "/upload/{book}/{part}", "file"))
        schemas = json.loads(compiled["schemas"])
        self.assertEqual(list(schemas["books.ui.v1.UploadPartRequest"]["properties"]), ["book", "part"])
        self.assertNotIn("common.file.v1.File", schemas)
        elsewhere = {"field": [{"name": "file", "typeName": compile_programs.FILE}]}
        with self.assertRaisesRegex(MethodsError, "the file of Send has to be its body"):
            compile_programs.takes_file({"name": "Send"}, elsewhere, "*", "invented.Service")

    def test_the_page_sends_the_parts_of_a_file_to_the_address_without_their_number(self) -> None:
        books = table("books.ui.v1")
        self.assertEqual(compile_programs.page_problems(books, {"page.tsx": "sendParts(`/upload/${id}`, file)"}), [])
        self.assertIn("/upload", compile_programs.page_problems(books, {"page.tsx": "fetch('/upload')"})[0])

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
        services = [service for file in image["file"] for service in file.get("service", [])]
        pause = next(method for service in services for method in service["method"] if method["name"] == "PauseWatch")
        del pause["options"][EFFECT]
        with self.assertRaisesRegex(MethodsError, "PauseWatch"):
            table(image=image)
        pause["options"][EFFECT] = "EFFECT_READ"
        methods = {item["method"]: item["effect"] for item in table(image=image)["methods"]}
        self.assertEqual(methods[f"{WATCH}.PauseWatch"], "read")

    def test_what_is_given_on_its_own_says_in_chinese_what_it_does(self) -> None:
        methods = {item["method"].rpartition(".")[2]: item for item in table()["methods"]}
        self.assertEqual(methods["DeleteWatch"]["explanation"], "删除一个监视")
        self.assertNotIn("explanation", methods["UpdateWatch"])
        for alone in ({}, {"DeleteWatch": "Deletes a watch."}):
            with self.assertRaisesRegex(MethodsError, "say in Chinese what DeleteWatch does"):
                table(alone=alone)
        with self.assertRaisesRegex(MethodsError, "UpdateWatch is not one method"):
            table(alone={"DeleteWatch": "删除一个监视", "UpdateWatch": "改一个监视"})

    def test_what_the_app_refuses_from_everyone_is_left_out(self) -> None:
        listed = [item["method"].rpartition(".")[2] for item in table(leave_out=["PauseWatch"])["methods"]]
        self.assertNotIn("PauseWatch", listed)
        self.assertIn("GetWatch", listed)
        with self.assertRaisesRegex(MethodsError, "no method Gone"):
            table(leave_out=["Gone"])

    def test_a_methods_options_say_which_grant_opens_it_and_whether_it_is_sent_again(self) -> None:
        for name, options, effect, repeatable in (
            ("PauseWatch", {}, "change", True),  # It takes a request_id.
            ("PreviewWatch", {}, "change", False),
            ("PreviewWatch", {LEVEL: "IDEMPOTENT"}, "change", True),
            ("PreviewWatch", {LEVEL: "NO_SIDE_EFFECTS", EFFECT: None}, "read", True),
            ("PreviewWatch", {EFFECT: "EFFECT_PAGE_ONLY"}, "page_only", False),
            ("GetWatch", {EFFECT: "EFFECT_PAGE_ONLY"}, "page_only", False),
        ):
            with self.subTest(name, **options):
                methods = {item["method"]: item for item in table(image=with_options(name, options))["methods"]}
                method = methods[f"{WATCH}.{name}"]
                self.assertEqual((method["effect"], method["repeatable"]), (effect, repeatable))

    def test_a_method_must_say_what_it_does_and_nothing_that_cannot_be(self) -> None:
        for name, options, problem in (
            ("PauseWatch", {EFFECT: None}, "say in the proto what PauseWatch does"),
            ("GetWatch", {EFFECT: "EFFECT_DELETE"}, "GetWatch reads"),
            ("PauseWatch", {LEVEL: "NO_SIDE_EFFECTS"}, "PauseWatch reads"),
            (
                "UpdateWatch",
                {HTTP: {"patch": "/api/v1/{watch.name=watches/*}", "body": "*"}},
                "UpdateWatch has a field",
            ),
            ("PauseWatch", {HTTP: {"post": "/api/v1/{name=watches/*}:resume", "body": "*"}}, "the same address"),
        ):
            with self.subTest(name, **options), self.assertRaisesRegex(MethodsError, problem):
                table(image=with_options(name, options))

    def test_the_plugin_says_the_access_the_table_needs_and_nothing_else(self) -> None:
        with self.assertRaisesRegex(MethodsError, 'access = "read-write"'):
            table(access="read")
        # What only the page may do asks for no more than reading.
        reads = with_options("RestoreBackup", {EFFECT: "EFFECT_PAGE_ONLY"})
        self.assertEqual(len(table("common.backup.v1", image=reads, access="read")["methods"]), 2)
        with self.assertRaisesRegex(MethodsError, 'access = "read" is what it needs'):
            table("common.backup.v1", image=reads)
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
        self.assertEqual(problems("/**\n * What is under `/api/mail/v1/*`,\n * and `/files/`.\n */\n// `/raw/`"), [])
        self.assertIn("/upload/x", problems("const to = `/upload/${id}`")[0])
        self.assertIn("/export", problems("fetch('/export?all=1')")[0])
        self.assertIn("/watches/x/nothing", problems("fetch(`/api/v1/watches/${id}/nothing`)")[0])

    def test_the_check_of_a_page_fails_the_build_on_a_problem(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            written, source, stamp = (Path(folder) / name for name in ("table.json", "page.tsx", "ok"))
            written.write_text(json.dumps(table()), encoding="utf-8")
            for code, result in (("fetch('/export')", 1), ("fetch('/api/v1/watches')", 0)):
                source.write_text(code, encoding="utf-8")
                with contextlib.redirect_stderr(io.StringIO()) as said:
                    args = ["page", "--table", str(written), "--stamp", str(stamp), str(source)]
                    self.assertEqual(compile_programs.main(args), result)
                self.assertEqual(("/export" in said.getvalue(), stamp.exists()), (result == 1, result == 0))

    def test_the_catalog_holds_every_app_once_in_the_order_of_their_ids(self) -> None:
        other = {**table(), "app": "links"}
        self.assertEqual([app["app"] for app in compile_programs.joined([table(), other])["apps"]], ["links", "watch"])


if __name__ == "__main__":
    unittest.main()
