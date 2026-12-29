"""The Tasks Mac workflow after a run that failed: re-running a failed publish brings the update feed up to its release.
The workflow's own step runs here as real shell, against a synthetic gh. The build's scripts run a tool they download
only when it is the pinned one, against a synthetic curl and npm. Which pushes build the app at all is
test_mac_app_changed.py's."""

import base64
import hashlib
import io
import os
import shutil
import subprocess
import tarfile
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


# The file DOWNLOAD stands for whatever the server sends: curl writes it to its -o, npm packs it into the folder.
CURL = """#!/bin/bash
while [ "$1" != -o ]; do shift; done
cp "$DOWNLOAD" "$2"
"""
NPM = """#!/bin/bash
cp "$DOWNLOAD" package.tgz
"""
# Whatever a script runs after its download leaves a mark.
RAN = '#!/bin/bash\necho "$0" >> "$RAN"\n'


class DownloadedToolTest(unittest.TestCase):
    """build.sh and generate.sh in a copy of their folders, up to the first use of the tool they fetch."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.scripts = self.root / "repository/tasks/mac/scripts"
        self.scripts.mkdir(parents=True)
        (self.root / "repository/proto").mkdir()
        for name in ("build.sh", "generate.sh"):
            # Bazel's staged copy keeps no executable bit.
            (self.scripts / name).write_text((ROOT / "tasks/mac/scripts" / name).read_text())
            (self.scripts / name).chmod(0o755)
        self.tools({"curl": CURL, "npm": NPM, "unzip": RAN, "python3": RAN})

    def tools(self, programs: dict[str, str]) -> None:
        (self.root / "bin").mkdir(exist_ok=True)
        for name, text in programs.items():
            (self.root / "bin" / name).write_text(text)
            (self.root / "bin" / name).chmod(0o755)

    def run_script(self, name: str, download: bytes) -> tuple[bool, list[str], str]:
        """Whether the script succeeded, the programs it ran after the download, and its errors."""
        (self.root / "download").write_bytes(download)
        ran = self.root / "ran"
        ran.write_text("")
        env = {name: value for name, value in os.environ.items() if name not in {"BUF", "XCODEGEN"}} | {
            "PATH": f"{self.root}/bin{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.root / "cache"),
            "DOWNLOAD": str(self.root / "download"),
            "RAN": str(ran),
        }
        result = subprocess.run([self.scripts / name], env=env, capture_output=True, text=True, check=False)
        return result.returncode == 0, [Path(line).name for line in ran.read_text().splitlines()], result.stderr

    def test_xcodegen_is_unpacked_only_with_its_pinned_checksum(self) -> None:
        generate = self.scripts / "generate.sh"
        generate.write_text("#!/bin/bash\n")
        generate.chmod(0o755)
        self.assertEqual(self.run_script("build.sh", b"another archive")[:2], (False, []))
        build = self.scripts / "build.sh"
        text = build.read_text()
        [pinned] = [line for line in text.splitlines() if line.startswith("xcodegen_sha256=")]
        self.assertRegex(pinned, r"^xcodegen_sha256=[0-9a-f]{64}$")
        build.write_text(text.replace(pinned, "xcodegen_sha256=" + hashlib.sha256(b"the archive").hexdigest()))
        self.assertEqual(self.run_script("build.sh", b"the archive")[1], ["unzip"])

    def test_buf_is_run_only_when_it_is_the_locked_package(self) -> None:
        def package(program: str) -> bytes:
            archive = io.BytesIO()
            with tarfile.open(fileobj=archive, mode="w:gz") as file:
                member = tarfile.TarInfo("package/bin/buf")
                member.mode, member.size = 0o755, len(program)
                file.addfile(member, io.BytesIO(program.encode()))
            return archive.getvalue()

        repository = self.root / "repository"
        (repository / "pnpm-workspace.yaml").write_text('catalog:\n  "@bufbuild/buf": "1.2.3"\n')
        buf = package(RAN)
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(buf).digest()).decode()
        entry = "  '@bufbuild/buf-{}@1.2.3':\n    resolution: {{integrity: {}}}\n    engines: {{node: '>=12'}}\n\n"
        platforms = ("darwin-arm64", "darwin-x64", "linux-aarch64", "linux-x64")
        (repository / "pnpm-lock.yaml").write_text("".join(entry.format(name, integrity) for name in platforms))
        succeeded, ran, error = self.run_script("generate.sh", package(RAN + "echo another\n"))
        self.assertEqual((succeeded, ran), (False, []))
        self.assertRegex(error, r"^buf-[a-z0-9-]+@1\.2\.3 is not the package in pnpm-lock\.yaml\n$")
        # The refused package is not taken for the fetched one the next time.
        succeeded, ran, error = self.run_script("generate.sh", buf)
        self.assertEqual((succeeded, ran.count("buf"), error), (True, 2, ""))
        (repository / "pnpm-lock.yaml").write_text("")
        shutil.rmtree(self.root / "cache")
        self.assertEqual(self.run_script("generate.sh", buf)[:2], (False, []))


if __name__ == "__main__":
    unittest.main()
