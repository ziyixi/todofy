"""The browser host preparation drops only the unused package source, and only on a GitHub-hosted runner."""

import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path

import install_dependencies

HOSTED = {"RUNNER_ENVIRONMENT": "github-hosted"}


class DropUnusedSourcesTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        (self.directory / "microsoft-prod.list").write_text(
            "deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n"
        )
        (self.directory / "ubuntu.sources").write_text("URIs: http://archive.ubuntu.com/ubuntu/\nSuites: noble\n")
        (self.directory / "azure-cli.sources").write_text("URIs: https://packages.microsoft.com/repos/azure-cli/\n")
        self.commands: list[Sequence[str]] = []

    def drop(self, platform: str, environ: dict[str, str]) -> list[str]:
        return install_dependencies.drop_unused_sources(self.commands.append, self.directory, platform, environ)

    def test_a_github_hosted_runner_drops_every_source_of_the_unused_host(self) -> None:
        self.assertEqual(self.drop("linux", HOSTED), ["azure-cli.sources", "microsoft-prod.list"])
        self.assertEqual(
            self.commands,
            [
                ["sudo", "rm", "-f", "--", str(self.directory / "azure-cli.sources")],
                ["sudo", "rm", "-f", "--", str(self.directory / "microsoft-prod.list")],
            ],
        )

    def test_any_other_machine_keeps_its_sources(self) -> None:
        for platform, environ in (
            ("linux", {}),
            ("linux", {"RUNNER_ENVIRONMENT": "self-hosted"}),
            ("darwin", HOSTED),
        ):
            with self.subTest(platform=platform, environ=environ):
                self.assertEqual(self.drop(platform, environ), [])
        self.assertEqual(self.commands, [])

    def test_a_machine_without_the_directory_has_nothing_to_drop(self) -> None:
        self.assertEqual(install_dependencies.unused_sources(self.directory / "missing"), [])

    def test_a_directory_entry_that_is_not_a_file_is_left_alone(self) -> None:
        (self.directory / "packages.microsoft.com.d").mkdir()
        self.assertEqual(
            [path.name for path in install_dependencies.unused_sources(self.directory)],
            ["azure-cli.sources", "microsoft-prod.list"],
        )


if __name__ == "__main__":
    unittest.main()
