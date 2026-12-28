"""tools/retired.py's `files`, `fields` and `methods` kinds on synthetic buf images (JSON form), next to the module's
own self-test (scripts/rules_selftest.py, which deletes real .proto files): a retired file stays out of the head,
leaves the base with everything it defines, and may not be imported by a file the base keeps; a retired field stays
out of the head with its number and name reserved, and takes with it the import that only it used; a service whose
every rpc is retired leaves the base with them.
"""

import sys
import unittest
from typing import Any

from proto_test_support import PROTO

sys.path.insert(0, str(PROTO / "tools"))
import retired as tool

OLD = "t/v1/old_service.proto"
RETIRED = {
    "files": [{"path": OLD}],
    # Entries for what the file defines are not needed, and do nothing once the file is gone.
    "methods": [{"service": "t.v1.OldService", "name": "Read"}],
    "messages": [{"message": "t.v1.ReadRequest"}],
}


def image(*, old: bool = True, importer: bool = False) -> dict[str, Any]:
    """Package t.v1: a kept file with one message, and `old` with a service and its request. `importer` adds a file
    that imports `old`."""
    files: list[dict[str, Any]] = [{"name": "t/v1/kept.proto", "package": "t.v1", "messageType": [{"name": "Kept"}]}]
    if old:
        files.append(
            {
                "name": OLD,
                "package": "t.v1",
                "messageType": [{"name": "ReadRequest"}],
                "service": [{"name": "OldService", "method": [{"name": "Read", "inputType": ".t.v1.ReadRequest"}]}],
            }
        )
    if importer:
        files.append({"name": "t/v1/importer.proto", "package": "t.v1", "dependency": [OLD]})
    return {"file": files}


class FilesTest(unittest.TestCase):
    def test_the_head_must_keep_a_retired_file_deleted(self) -> None:
        self.assertEqual(tool.head_problems(RETIRED, image(old=False)), [])
        self.assertIn(f"RETIRED_FILE_BACK {OLD} is in the head", tool.head_problems(RETIRED, image()))

    def test_the_base_loses_the_file_and_everything_it_defines(self) -> None:
        out, removed, problems = tool.without_retired(RETIRED, image())
        self.assertEqual([file["name"] for file in out["file"]], ["t/v1/kept.proto"])
        self.assertEqual(removed, [f"file {OLD}"])
        self.assertEqual(problems, [])

    def test_a_kept_file_may_not_import_it(self) -> None:
        _, _, problems = tool.without_retired(RETIRED, image(importer=True))
        self.assertEqual(problems, [f"RETIRED_FILE_IMPORTED t/v1/importer.proto imports the retired {OLD}"])

    def test_a_kept_file_whose_retired_rpc_used_it_drops_the_import(self) -> None:
        base = image()
        read = {"name": "Read", "outputType": ".t.v1.ReadRequest"}
        service = {"name": "KeptService", "method": [read, {"name": "Get"}]}
        kept_file = {"name": "t/v1/service.proto", "package": "t.v1", "dependency": [OLD], "service": [service]}
        base["file"].append(kept_file)
        retired = {**RETIRED, "methods": [*RETIRED["methods"], {"service": "t.v1.KeptService", "name": "Read"}]}
        out, removed, problems = tool.without_retired(retired, base)
        self.assertEqual(problems, [])
        dropped = f"import {OLD} of t/v1/service.proto"
        self.assertEqual(removed, [f"file {OLD}", "method t.v1.KeptService.Read", dropped])
        kept = out["file"][1]
        self.assertEqual((kept["dependency"], kept["service"][0]["method"]), ([], [{"name": "Get"}]))

    def test_an_enum_goes_as_a_message_does(self) -> None:
        def kept(*, enum: bool) -> dict[str, Any]:
            file: dict[str, Any] = {"name": "t/v1/kept.proto", "package": "t.v1", "messageType": [{"name": "Kept"}]}
            return {"file": [{**file, "enumType": [{"name": "Level"}] if enum else []}]}

        retired = {"messages": [{"message": "t.v1.Level"}]}
        self.assertEqual(tool.head_problems(retired, kept(enum=False)), [])
        self.assertEqual(len(tool.head_problems(retired, kept(enum=True))), 1)
        out, removed, problems = tool.without_retired(retired, kept(enum=True))
        self.assertEqual((out, removed, problems), (kept(enum=False), ["enum t.v1.Level"], []))

    def test_a_base_without_the_file_is_left_alone(self) -> None:
        out, removed, problems = tool.without_retired(RETIRED, image(old=False))
        self.assertEqual((out, removed, problems), (image(old=False), [], []))


GONE = "g/v1/gone.proto"
FIELD = {"packages": [{"path": "g/v1/", "package": "g.v1"}], "fields": [{"field": "k.v1.Status.gone", "number": 3}]}


def status(*, gone: bool = True, also: bool = False) -> dict[str, Any]:
    """k.v1.Status with two proto3 `optional` fields; `gone` (3) uses g.v1.Gone, which `also` uses a second time."""
    fields: list[dict[str, Any]] = [
        {"name": "kept", "number": 1, "proto3Optional": True, "oneofIndex": 0},
        {"name": "later", "number": 2, "proto3Optional": True, "oneofIndex": 1},
    ]
    oneofs = [{"name": "_kept"}, {"name": "_later"}]
    if gone:
        fields.insert(
            1, {"name": "gone", "number": 3, "typeName": ".g.v1.Gone", "proto3Optional": True, "oneofIndex": 1}
        )
        fields[2]["oneofIndex"] = 2
        oneofs.insert(1, {"name": "_gone"})
    if also:
        fields.append({"name": "also", "number": 4, "typeName": ".g.v1.Gone"})
    return {
        "file": [
            {"name": GONE, "package": "g.v1", "messageType": [{"name": "Gone"}]},
            {
                "name": "k/v1/status.proto",
                "package": "k.v1",
                "dependency": [GONE],
                "messageType": [{"name": "Status", "field": fields, "oneofDecl": oneofs}],
            },
        ]
    }


NESTED = {"fields": [{"field": "t.v1.Page.Part.tree", "number": 6}]}


def page(*, tree: bool) -> dict[str, Any]:
    """A message with a nested message whose field 6 is `tree`."""
    part: dict[str, Any] = {"name": "Part", "field": [{"name": "text", "number": 5}]}
    if tree:
        part["field"].append({"name": "tree", "number": 6})
    return {
        "file": [
            {"name": "t/v1/page.proto", "package": "t.v1", "messageType": [{"name": "Page", "nestedType": [part]}]}
        ]
    }


class FieldsTest(unittest.TestCase):
    def test_the_head_keeps_a_retired_field_deleted_with_its_number_and_name_reserved(self) -> None:
        retired = {"fields": FIELD["fields"]}
        head = status(gone=False)
        message = head["file"][1]["messageType"][0]
        problems = tool.head_problems(retired, head)
        self.assertEqual(
            problems, ["RETIRED_FIELD_NOT_RESERVED k.v1.Status.gone (3): reserve both its number and its name"]
        )
        message.update(reservedRange=[{"start": 3, "end": 4}], reservedName=["gone"])
        self.assertEqual(tool.head_problems(retired, head), [])
        self.assertIn("RETIRED_FIELD_BACK", tool.head_problems(retired, status())[0])

    def test_the_base_loses_the_field_its_synthetic_oneof_and_the_import_only_it_used(self) -> None:
        out, removed, problems = tool.without_retired(FIELD, status())
        self.assertEqual(problems, [])
        self.assertEqual(removed, ["package g.v1", "field k.v1.Status.gone", f"import {GONE} of k/v1/status.proto"])
        (kept,) = out["file"]
        message = kept["messageType"][0]
        self.assertEqual(kept["dependency"], [])
        self.assertEqual([(f["name"], f["oneofIndex"]) for f in message["field"]], [("kept", 0), ("later", 1)])
        self.assertEqual(message["oneofDecl"], [{"name": "_kept"}, {"name": "_later"}])

    def test_an_import_another_kept_field_still_uses_is_an_error(self) -> None:
        _, _, problems = tool.without_retired(FIELD, status(also=True))
        self.assertEqual(problems, [f"RETIRED_PACKAGE_IMPORTED k/v1/status.proto imports the retired {GONE}"])

    def test_the_base_loses_exactly_the_listed_field_of_a_nested_message(self) -> None:
        out, removed, problems = tool.without_retired(NESTED, page(tree=True))
        self.assertEqual(out, page(tree=False))
        self.assertEqual((removed, problems), (["field t.v1.Page.Part.tree"], []))

    def test_retiring_a_map_removes_only_its_generated_entry(self) -> None:
        retired = {**NESTED, "messages": [{"message": "t.v1.Leaf"}]}
        base = page(tree=True)
        file = base["file"][0]
        file["messageType"].append({"name": "Leaf"})
        part = file["messageType"][0]["nestedType"][0]
        part["field"][1].update(label="LABEL_REPEATED", type="TYPE_MESSAGE", typeName=".t.v1.Page.Part.TreeEntry")
        entry = {
            "name": "TreeEntry",
            "options": {"mapEntry": True},
            "field": [{"name": "key"}, {"name": "value", "typeName": ".t.v1.Leaf"}],
        }
        part["nestedType"] = [entry, {"name": "Kept"}]
        out, removed, problems = tool.without_retired(retired, base)
        self.assertEqual(problems, [])
        self.assertEqual(removed, ["field t.v1.Page.Part.tree", "message t.v1.Leaf"])
        self.assertEqual(list(dict(tool.message_types(out))), ["t.v1.Page", "t.v1.Page.Part", "t.v1.Page.Part.Kept"])

    def test_a_kept_map_or_ordinary_nested_type_still_blocks_message_retirement(self) -> None:
        base = page(tree=True)
        file = base["file"][0]
        file["messageType"].append({"name": "Leaf"})
        part = file["messageType"][0]["nestedType"][0]
        part["field"][1].update(label="LABEL_REPEATED", type="TYPE_MESSAGE", typeName=".t.v1.Page.Part.TreeEntry")
        part["field"].append({"name": "other", "number": 7, "typeName": ".t.v1.Page.Part.OtherEntry"})
        value = {"name": "value", "typeName": ".t.v1.Leaf"}
        part["nestedType"] = [
            {"name": "TreeEntry", "field": [value]},
            {"name": "OtherEntry", "options": {"mapEntry": True}, "field": [{"name": "key"}, value]},
        ]
        _, _, problems = tool.without_retired({**NESTED, "messages": [{"message": "t.v1.Leaf"}]}, base)
        self.assertEqual(
            problems,
            [
                f"RETIRED_MESSAGE_REFERENCED t.v1.Page.Part.{name}.value uses the retired t.v1.Leaf"
                for name in ("TreeEntry", "OtherEntry")
            ],
        )

    def test_another_field_with_the_number_is_a_mismatch(self) -> None:
        base = page(tree=False)
        base["file"][0]["messageType"][0]["nestedType"][0]["field"].append({"name": "other", "number": 6})
        _, removed, problems = tool.without_retired(NESTED, base)
        self.assertEqual(removed, [])
        self.assertEqual(
            problems, ["RETIRED_FIELD_MISMATCH t.v1.Page.Part.tree: the base has another name or number (other = 6)"]
        )


def services() -> dict[str, Any]:
    """Package s.v1: a service with one rpc, and one with two."""
    one = {"name": "OneService", "method": [{"name": "Report"}]}
    two = {"name": "TwoService", "method": [{"name": "Read"}, {"name": "Write"}]}
    return {"file": [{"name": "s/v1/s.proto", "package": "s.v1", "service": [one, two]}]}


class MethodsTest(unittest.TestCase):
    def test_a_service_whose_every_rpc_is_retired_leaves_the_base_with_them(self) -> None:
        retired = {
            "methods": [
                {"service": "s.v1.OneService", "name": "Report"},
                {"service": "s.v1.TwoService", "name": "Write"},
            ]
        }
        out, removed, problems = tool.without_retired(retired, services())
        self.assertEqual(problems, [])
        self.assertEqual(
            removed, ["method s.v1.OneService.Report", "method s.v1.TwoService.Write", "service s.v1.OneService"]
        )
        self.assertEqual(out["file"][0]["service"], [{"name": "TwoService", "method": [{"name": "Read"}]}])


if __name__ == "__main__":
    unittest.main()
