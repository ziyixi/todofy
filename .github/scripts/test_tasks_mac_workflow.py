"""The Tasks Mac workflow after a run that failed or waited: the next push still builds an unpublished Mac change, a
release names a commit that GitHub accepts, and re-running a failed publish brings the update feed up to its release.
The workflow's own scripts run here as real shell, in a throwaway repository and against a synthetic gh."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from workflow_sources import ROOT, workflow_data

WORKFLOW = ".github/workflows/tasks-mac.yml"
FEED = """<item>
  <sparkle:version>{}</sparkle:version>
  <sparkle:shortVersionString>1.2</sparkle:shortVersionString>
</item>
"""
# Releases are directories of assets; `release upload --clobber` deletes the old asset first, and fails while the file
# `broken` names the asset. The file `unread` names what cannot be read: the feed's release, or its asset. The file
# `created` gets the arguments of every new release.
GH = r"""#!/bin/bash
set -eu
cd "$RELEASES"
gone() { if grep -qsFx "$1" ../unread; then echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; fi; }
case "$1 $2" in
  "api repos/owner/cloud/releases/tags/tasks-mac-appcast")
    gone release
    if [ ! -d tasks-mac-appcast ]; then echo '{"status":"404"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    ls tasks-mac-appcast ;;
  "api "*) for tag in */; do echo "refs/tags/${tag%/}"; done ;;
  "release view") test -d "$3" ;;
  "release create") echo "$*" >> ../created; mkdir "$3"; if [ "$3" != tasks-mac-appcast ]; then cp "$4" "$3/"; fi ;;
  "release upload")
    release="$3" asset="$(basename "$4")"
    rm -f "${release:?}/${asset:?}"
    if grep -qsFx "$asset" ../broken; then echo "HTTP 502" >&2; exit 1; fi
    cp "$4" "$release/" ;;
  "release download") gone asset; cat "$3/$5" ;;
esac
"""


def script(job: str, name: str) -> str:
    steps = workflow_data(ROOT / WORKFLOW)["jobs"][job]["steps"]
    return next(step["run"] for step in steps if step.get("name") == name)


class RepositoryTest(unittest.TestCase):
    """A throwaway repository with the workflow in it."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git("init", "-q", "-b", "main")
        (self.root / ".git/bin").mkdir()
        (self.root / ".git/bin/python3").symlink_to(sys.executable)
        for name in (WORKFLOW, ".github/scripts/own_changes.py"):
            (self.root / name).parent.mkdir(parents=True)
            shutil.copy(ROOT / name, self.root / name)
        self.catalog = 0
        self.bump_catalog()

    def git(self, *arguments: str) -> str:
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        return subprocess.check_output(["git", *identity, *arguments], cwd=self.root, text=True).strip()

    def write(self, name: str, text: str) -> None:
        (self.root / name).parent.mkdir(parents=True, exist_ok=True)
        (self.root / name).write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")

    def bump_catalog(self) -> None:
        self.catalog += 1
        self.write("pnpm-workspace.yaml", f'  "@bufbuild/buf": "1"\n  other: "{self.catalog}"\n')

    def output(self, job: str, name: str, **variables: str) -> str:
        """What a step writes to its outputs."""
        output = self.root / ".git/result"
        output.write_text("")
        env = os.environ | {
            "PATH": f"{self.root}/.git/bin{os.pathsep}{os.environ['PATH']}",
            "GITHUB_OUTPUT": str(output),
            **variables,
        }
        subprocess.run(["bash", "-e", "-c", script(job, name)], cwd=self.root, env=env, check=True, capture_output=True)
        return output.read_text()


class CatalogFilterTest(RepositoryTest):
    def builds(self, ref: str) -> bool:
        """Whether a push of the last commit alone builds the app."""
        name = "Exclude catalog-only updates that leave Buf unchanged"
        return self.output("inputs", name, GITHUB_REF=ref, BEFORE=self.git("rev-parse", "HEAD^")) == ""

    def test_main_builds_until_the_mac_change_is_released(self) -> None:
        self.write("tasks/mac/A.swift", "1")
        self.bump_catalog()
        self.assertTrue(self.builds("refs/heads/main"), "nothing was ever released")
        self.git("tag", "tasks-mac-v1.0")
        self.write("links/worker.ts", "1")
        self.bump_catalog()
        self.assertFalse(self.builds("refs/heads/main"), "only the catalog and another app changed since the release")
        # The run of this change failed, so no release holds it when the next push only bumps the catalog.
        self.write("tasks/mac/A.swift", "2")
        self.bump_catalog()
        self.assertTrue(self.builds("refs/heads/main"))
        self.git("tag", "tasks-mac-v1.1")
        self.bump_catalog()
        self.assertFalse(self.builds("refs/heads/main"))

    def test_a_branch_builds_its_own_mac_change_after_a_catalog_push(self) -> None:
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "-b", "topic")
        self.bump_catalog()
        self.assertFalse(self.builds("refs/heads/topic"))
        self.write("tasks/mac/A.swift", "1")
        self.bump_catalog()
        self.assertTrue(self.builds("refs/heads/topic"))


class ReleaseTargetTest(RepositoryTest):
    def setUp(self) -> None:
        super().setUp()
        self.write("tasks/mac/A.swift", "1")
        self.built = self.git("rev-parse", "HEAD")

    def target(self) -> str:
        """The commit that the release of the built one names while main stands at HEAD."""
        output = self.output("release", "Choose the commit that the release names", GITHUB_SHA=self.built)
        return output.removeprefix("commit=").strip()

    def test_the_release_names_the_commit_it_was_built_from(self) -> None:
        self.assertEqual(self.target(), self.built)
        self.write("links/worker.ts", "1")
        self.write("tasks/mac/A.swift", "2")
        self.assertEqual(self.target(), self.built, "GitHub refuses only over workflow files")

    def test_main_that_changed_a_workflow_meanwhile_is_named_instead(self) -> None:
        self.write(".github/workflows/settings.yml", "on: push")
        self.write("links/worker.ts", "1")
        self.assertEqual(self.target(), self.git("rev-parse", "HEAD"))

    def test_a_build_without_mains_newest_changes_is_left_to_their_run(self) -> None:
        self.write(".github/workflows/settings.yml", "on: push")
        self.write("tasks/mac/A.swift", "2")
        self.assertEqual(self.target(), "")


class PublishTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for name in ("bin", "release", "releases/tasks-mac-appcast"):
            (self.root / name).mkdir(parents=True)
        (self.root / "bin/gh").write_text(GH)
        (self.root / "bin/gh").chmod(0o755)
        self.feed = self.root / "releases/tasks-mac-appcast/appcast.xml"
        self.feed.write_text(FEED.format(890))

    def publish(self, attempt: str) -> tuple[int, str]:
        """The publish step of build 900 with the archive this attempt packed."""
        (self.root / "release/Tasks-1.2.zip").write_text(attempt)
        (self.root / "release/appcast.xml").write_text(FEED.format(900) + attempt)
        env = os.environ | {
            "PATH": f"{self.root}/bin{os.pathsep}{os.environ['PATH']}",
            "RELEASES": f"{self.root}/releases",
            "RUNNER_TEMP": str(self.root),
            "GH_REPO": "owner/cloud",
            "VERSION": "1.2",
            "BUILD_NUMBER": "900",
            "GITHUB_SHA": "a" * 40,
            "TARGET": "b" * 40,
            "RUN_URL": "https://example.invalid/run",
            "GITHUB_STEP_SUMMARY": f"{self.root}/summary",
        }
        command = script("release", "Publish the version and its update feed")
        result = subprocess.run(["bash", "-e", "-c", command], env=env, capture_output=True, text=True, check=False)
        return result.returncode, result.stdout

    def published(self) -> str:
        return (self.root / "releases/tasks-mac-v1.2/Tasks-1.2.zip").read_text()

    def test_a_rerun_after_a_failed_feed_upload_repairs_the_feed(self) -> None:
        broken = self.root / "broken"
        broken.write_text("appcast.xml\n")
        self.assertEqual(self.publish("first")[0], 1)
        self.assertEqual((self.published(), self.feed.exists()), ("first", False))
        broken.write_text("")
        # A full re-run signs a new archive: the release then holds the one its feed describes.
        self.assertEqual(self.publish("second"), (0, ""))
        self.assertEqual((self.published(), self.feed.read_text()), ("second", FEED.format(900) + "second"))
        # The feed names this build now, so nothing is replaced any more.
        self.assertEqual(self.publish("third"), (0, "::notice::tasks-mac-v1.2 exists: nothing to publish\n"))
        self.assertEqual((self.published(), self.feed.read_text()), ("second", FEED.format(900) + "second"))

    def test_a_rerun_never_takes_the_feed_back_from_a_newer_build(self) -> None:
        self.assertEqual(self.publish("first"), (0, ""))
        self.feed.write_text(FEED.format(901))
        self.assertEqual(self.publish("second"), (0, "::notice::tasks-mac-v1.2 exists: nothing to publish\n"))
        self.assertEqual((self.published(), self.feed.read_text()), ("first", FEED.format(901)))

    def test_a_first_publish_that_comes_after_a_newer_build_leaves_the_feed_alone(self) -> None:
        self.feed.write_text(FEED.format(901))
        self.assertEqual(self.publish("late"), (0, ""))
        self.assertEqual((self.published(), self.feed.read_text()), ("late", FEED.format(901)))

    def test_a_feed_that_cannot_be_read_is_not_taken_for_none(self) -> None:
        self.feed.write_text(FEED.format(901))
        for unread in ("release", "asset"):
            (self.root / "unread").write_text(unread + "\n")
            self.assertEqual(self.publish("late")[0], 1)
            self.assertEqual(self.feed.read_text(), FEED.format(901))
            self.assertFalse((self.root / "releases/tasks-mac-v1.2").exists())

    def test_the_first_feed_gets_its_release(self) -> None:
        shutil.rmtree(self.feed.parent)
        self.assertEqual(self.publish("first"), (0, ""))
        self.assertEqual((self.published(), self.feed.read_text()), ("first", FEED.format(900) + "first"))
        created = (self.root / "created").read_text().splitlines()
        self.assertEqual([line.count(f"--target {'b' * 40} ") for line in created], [1, 1])


if __name__ == "__main__":
    unittest.main()
