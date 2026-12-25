"""removals.py: a release deletes only the objects its removed.toml names."""

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import removals

SERVICE = """apiVersion: v1
kind: Service
metadata:
  annotations:
    note: "kind: Secret"
  labels:
    name: not-this
  name: one
spec:
  selector:
    name: other
"""
BINDING = """apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: "two"
roleRef:
  name: a-role
"""


class Removals(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def run_main(self, running: str, following: str) -> tuple[int, list[str]]:
        for name, text in (("running", running), ("next", following)):
            (self.directory / name).write_text(text)
        output = io.StringIO()
        arguments = ["--unit", "books-convert", "--directory", str(self.directory)]
        arguments += ["--running", str(self.directory / "running"), "--next", str(self.directory / "next")]
        with contextlib.redirect_stdout(output):
            code = removals.main(arguments)
        return code, output.getvalue().splitlines()

    def declare(self, text: str) -> None:
        (self.directory / removals.FILE).write_text(text)

    def test_objects_are_read_from_kustomizes_layout(self):
        self.assertEqual(
            removals.objects(f"---\n{SERVICE}---\n# note\n---\n{BINDING}"), {"Service/one", "RoleBinding/two"}
        )
        for text, code in (("", "RENDERED_MANIFEST_EMPTY"), ("kind: Service\n", "RENDERED_MANIFEST_INVALID")):
            with self.assertRaisesRegex(removals.RemovalError, code):
                removals.objects(text)

    def test_a_missing_object_stops_the_release_until_it_is_named(self):
        both = f"{SERVICE}---\n{BINDING}"
        self.assertEqual(self.run_main(SERVICE, both), (0, ["FLUX_REMOVALS_CHECKED books-convert removed=0"]))
        refused = ["FLUX_REMOVAL_UNDECLARED RoleBinding/two", "FLUX_RELEASE_ERROR REMOVALS_NOT_DECLARED"]
        self.assertEqual(self.run_main(both, SERVICE), (2, refused))
        self.declare('"RoleBinding/two" = "nothing reads it any more"\n')
        self.assertEqual(self.run_main(both, SERVICE), (0, ["FLUX_REMOVALS_CHECKED books-convert removed=1"]))
        # An empty rendering is a mistake, never a service without objects.
        self.assertEqual(self.run_main(both, ""), (2, ["FLUX_RELEASE_ERROR RENDERED_MANIFEST_EMPTY"]))

    def test_changed_settings_replace_the_generated_config_map(self):
        def settings(name: str, kind: str = "ConfigMap") -> str:
            return f"{SERVICE}---\napiVersion: v1\nkind: {kind}\nmetadata:\n  name: {name}\n"

        running, checked = settings("settings-78hf74htfd"), (0, ["FLUX_REMOVALS_CHECKED books-convert removed=0"])
        self.assertEqual(self.run_main(running, settings("settings-b2k9m5c7g4")), checked)
        self.assertEqual(self.run_main(settings("a-78hf74htfd", "Secret"), settings("a-b2k9m5c7g4", "Secret")), checked)
        refused = ["FLUX_REMOVAL_UNDECLARED ConfigMap/settings-78hf74htfd", "FLUX_RELEASE_ERROR REMOVALS_NOT_DECLARED"]
        for following in (
            SERVICE,
            settings("settings"),
            settings("others-b2k9m5c7g4"),
            settings("settings-b2k9m5c7g4", "Secret"),
        ):
            with self.subTest(following=following):
                self.assertEqual(self.run_main(running, following), (2, refused))

    def test_an_entry_whose_object_is_still_released_is_refused(self):
        self.declare('"Service/one" = "going"\n')
        refused = ["FLUX_REMOVAL_STILL_THERE Service/one", "FLUX_RELEASE_ERROR REMOVALS_NOT_DECLARED"]
        self.assertEqual(self.run_main(SERVICE, SERVICE), (2, refused))

    def test_an_entry_needs_an_object_and_a_reason(self):
        for text in ('"Service/one" = ""\n', '"one" = "why"\n', '"Service/one" = 1\n', "Service/one\n"):
            with self.subTest(text=text):
                self.declare(text)
                self.assertEqual(self.run_main(SERVICE, SERVICE), (2, ["FLUX_RELEASE_ERROR REMOVALS_INVALID"]))


if __name__ == "__main__":
    unittest.main()
