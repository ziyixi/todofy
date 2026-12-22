"""The browser host preparation: which package source it drops, and which packages one run keeps for the next."""

import os
import subprocess
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path
from unittest.mock import patch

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


class KeptPackagesTest(unittest.TestCase):
    ASKED = ("liba", "libb", "of-the-image")

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.archives, self.packages = Path(temporary.name, "archives"), Path(temporary.name, "kept")
        self.history = Path(temporary.name, "history.log")
        self.archives.mkdir()
        (self.archives / "of-the-image.deb").write_bytes(b"old")

    def install(self, *arguments: str, apt: int = 0, missing: str = "") -> tuple[int, list[str]]:
        """The exit code of one run and the programs it started. apt ends with `apt`, Playwright downloads two packages,
        and afterwards every library it asked for is installed except `missing`."""
        started: list[str] = []

        def run(command: Sequence[str], check: bool, **_options: object) -> subprocess.CompletedProcess:
            if command[0] == "dpkg-query":
                listed = [f"{name} {'not-installed' if name == missing else 'installed'}\n" for name in command[3:]]
                return subprocess.CompletedProcess(command, 0, "".join(listed))
            started.append(" ".join(command))
            if command[0] == "playwright":
                (self.archives / "liba.deb").write_bytes(b"a")
                (self.archives / "libb.deb").write_bytes(b"b")
                self.history.write_text(
                    "Commandline: apt-get install -y other\n\n"
                    f"Commandline: apt-get install -y --no-install-recommends {' '.join(self.ASKED)}\n"
                )
            return subprocess.CompletedProcess(command, 0 if check else apt)

        with (
            patch.object(subprocess, "run", side_effect=run),
            patch.object(install_dependencies, "ARCHIVES", self.archives),
            patch.object(install_dependencies, "HISTORY", self.history),
            patch.dict(os.environ, {"BROWSER_PACKAGES": str(self.packages), "RUNNER_ENVIRONMENT": ""}),
            patch("builtins.print"),
        ):
            try:
                install_dependencies.main(arguments or ["playwright", "chromium"])
            except SystemExit as stopped:
                return int(stopped.code or 0), started
        return 0, started

    def install_kept(self, *, apt: int = 0, missing: str = "") -> tuple[int, list[str]]:
        return self.install("--kept", str(self.packages), apt=apt, missing=missing)

    def test_playwright_s_run_keeps_what_it_downloaded_and_the_names_it_asked_for(self) -> None:
        # What an earlier run kept, for another image say, goes.
        self.packages.mkdir()
        (self.packages / "old.deb").write_bytes(b"")
        self.assertEqual(self.install(), (0, ["playwright install-deps chromium"]))
        self.assertEqual(
            sorted(path.name for path in self.packages.iterdir()), ["liba.deb", "libb.deb", "required.txt"]
        )
        self.assertEqual((self.packages / "required.txt").read_text().split(), list(self.ASKED))

    def test_the_kept_files_are_installed_and_no_mirror_is_asked(self) -> None:
        self.install()
        # A source that lists one of the packages would have apt download it although its file is given.
        offline = "-o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=/dev/null"
        files = f"{self.packages}/liba.deb {self.packages}/libb.deb"
        self.assertEqual(
            self.install_kept(), (0, [f"sudo apt-get {offline} install -y --no-install-recommends {files}"])
        )

    def test_nothing_kept_and_a_set_that_does_not_give_every_library_fail(self) -> None:
        self.assertEqual(self.install_kept(), (1, []))
        self.install()
        self.assertEqual(self.install_kept(apt=100)[0], 1)
        # An image that ships fewer libraries than the one these packages were downloaded on.
        self.assertEqual(self.install_kept(missing="of-the-image")[0], 1)
        # A set without the names cannot be checked.
        (self.packages / "required.txt").unlink()
        self.assertEqual(self.install_kept(), (1, []))


if __name__ == "__main__":
    unittest.main()
