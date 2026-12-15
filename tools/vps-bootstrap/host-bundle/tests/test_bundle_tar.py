"""The bundle tar and intent as the contract describes them (contracts/host-converge-v1 fixtures): what `write` makes,
what `check` takes back, the intent's canonical bytes and audience, and the command package-vps runs."""

import contextlib
import hashlib
import io
import json
import os
import shutil
import stat
import sys
import tarfile
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
sys.path.insert(0, str(Path(__file__).absolute().parent))

import bundle_tar
from bundle_fixture import FIXTURES, TAR_CASES, fixture_bundle


def tree(directory: Path) -> dict[str, bytes]:
    return {
        path.relative_to(directory).as_posix(): path.read_bytes() for path in directory.rglob("*") if path.is_file()
    }


def tar_files(tar: Path) -> dict[str, bytes]:
    with tarfile.open(tar) as archive:
        names = [info.name for info in archive if info.isreg()]
    return {name.removeprefix("bundle/"): bundle_tar.member(tar, name) for name in names}


class BundleTarTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.bundle = fixture_bundle(self.base / "source")

    def test_the_tar_holds_the_contract_s_valid_bundle_in_order_with_fixed_owners_times_and_modes(self):
        digest, size = bundle_tar.write(self.bundle, self.base / "bundle.tar")
        data = (self.base / "bundle.tar").read_bytes()
        self.assertEqual((digest, size), (hashlib.sha256(data).hexdigest(), len(data)))
        self.assertEqual(bundle_tar.digest(self.base / "bundle.tar"), (digest, size))
        with tarfile.open(self.base / "bundle.tar") as archive:
            members = archive.getmembers()
        names = [member.name + ("/" if member.isdir() else "") for member in members]
        self.assertEqual(names, sorted(names))
        valid = [entry["name"] for entry in TAR_CASES["base_entries"]] + ["bundle/manifest.json"]
        self.assertEqual(sorted(names), sorted(valid))
        self.assertEqual(bundle_tar.check(self.base / "bundle.tar"), names)
        modes = {entry["name"]: entry.get("mode", 0o755) for entry in TAR_CASES["base_entries"]}
        for member in members:
            with self.subTest(member=member.name):
                self.assertEqual((member.uid, member.gid, member.uname, member.gname, member.mtime), (0, 0, "", "", 0))
                self.assertTrue(member.isdir() or member.isreg())
                name = member.name + ("/" if member.isdir() else "")
                self.assertEqual(member.mode, modes.get(name, 0o644))
        self.assertEqual(tar_files(self.base / "bundle.tar"), tree(self.bundle))
        self.assertEqual(
            bundle_tar.member(self.base / "bundle.tar", "bundle/installer/host-agent"),
            b"synthetic installer/host-agent\n",
        )

    def test_the_same_tree_gives_the_same_bytes_whatever_its_times_owners_and_order(self):
        bundle_tar.write(self.bundle, self.base / "first.tar")
        copy = self.base / "copy" / "bundle"
        shutil.copytree(self.bundle, copy)
        os.utime(copy / "runtime.json", (1, 1))
        (copy / "versions.json").chmod(0o600)
        (copy / "installer/host-agent").chmod(0o700)
        bundle_tar.write(copy, self.base / "second.tar")
        self.assertEqual((self.base / "first.tar").read_bytes(), (self.base / "second.tar").read_bytes())

    def test_an_empty_directory_is_left_out(self):
        (self.bundle / "empty/inner").mkdir(parents=True)
        bundle_tar.write(self.bundle, self.base / "bundle.tar")
        with tarfile.open(self.base / "bundle.tar") as archive:
            self.assertFalse([name for name in archive.getnames() if "empty" in name])

    def test_links_set_id_bits_too_many_entries_and_an_existing_target_are_refused(self):
        def refused(prepare: Callable[[Path], None], code: str) -> None:
            case = Path(tempfile.mkdtemp(dir=self.base))
            copy = case / "bundle"
            shutil.copytree(self.bundle, copy)
            prepare(copy)
            with self.assertRaisesRegex(bundle_tar.BundleTarError, "^" + code + "$"):
                bundle_tar.write(copy, case / "bundle.tar")
            self.assertFalse((case / "bundle.tar").exists())

        refused(lambda copy: (copy / "link").symlink_to("runtime.json"), "BUNDLE_TAR_ENTRY_TYPE")

        def setuid(copy: Path) -> None:
            (copy / "runtime.json").chmod(0o4755)
            # Some sandboxes (macOS's for Bazel tests) drop the bit on chmod: then there is nothing to refuse.
            if not (copy / "runtime.json").stat().st_mode & stat.S_ISUID:
                self.skipTest("this file system drops the setuid bit")

        with self.subTest(case="setuid"):
            refused(setuid, "BUNDLE_TAR_ENTRY_MODE")
        # Names the agent refuses, refused before anything is written: a backslash and control characters (C0, C1).
        for name in ("a\\b", "a\x01b", "a\x85b"):
            with self.subTest(name=name):
                refused(lambda copy, name=name: (copy / name).write_bytes(b""), "BUNDLE_TAR_ENTRY_PATH")

        def crowded(copy: Path) -> None:
            many = copy / "many"
            many.mkdir()
            for index in range(bundle_tar.MAX_ENTRIES):
                (many / str(index)).write_bytes(b"")

        refused(crowded, "BUNDLE_TAR_ENTRY_COUNT")
        # Within the contract's 255 bytes, but USTAR stores a last part of at most 100 bytes after a 155-byte prefix.
        refused(lambda copy: (copy / ("n" * 120)).write_bytes(b""), "BUNDLE_TAR_ENTRY_PATH")

        def unsplittable(copy: Path) -> None:
            (copy / ("d" * 150)).mkdir()
            (copy / ("d" * 150) / ("f" * 90)).write_bytes(b"")

        refused(unsplittable, "BUNDLE_TAR_ENTRY_PATH")
        # A tar refused after it was written is removed; a target that was there before is never touched.
        with patch.object(bundle_tar, "MAX_BUNDLE_BYTES", 1024):
            refused(lambda copy: None, "BUNDLE_TAR_TOO_LARGE")
        (self.base / "taken.tar").write_bytes(b"")
        with self.assertRaises(FileExistsError):
            bundle_tar.write(self.bundle, self.base / "taken.tar")
        self.assertTrue((self.base / "taken.tar").exists())

    def test_a_name_that_is_not_utf_8_is_refused_before_anything_is_written(self):
        # Most file systems store such a name (os.fsdecode gives it surrogates); a Mac's refuses to create it, so the
        # tree's listing is replaced instead.
        listed = [("caf\udce9", self.bundle / "runtime.json")]
        with (
            patch.object(bundle_tar, "files", return_value=listed),
            self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_ENTRY_PATH$"),
        ):
            bundle_tar.write(self.bundle, self.base / "bundle.tar")
        self.assertFalse((self.base / "bundle.tar").exists())
        self.assertFalse(bundle_tar.safe_name("bundle/caf\udce9"))
        self.assertTrue(bundle_tar.safe_name("bundle/caf\u00e9"))

    def test_a_long_name_ustar_can_split_is_written_and_read_back(self):
        (self.bundle / ("d" * 90)).mkdir()
        (self.bundle / ("d" * 90) / ("f" * 90)).write_bytes(b"deep")
        bundle_tar.write(self.bundle, self.base / "bundle.tar")
        name = "bundle/" + "d" * 90 + "/" + "f" * 90
        self.assertIn(name, bundle_tar.check(self.base / "bundle.tar"))
        self.assertEqual(bundle_tar.member(self.base / "bundle.tar", name), b"deep")

    def test_the_intent_and_its_audience_are_the_contract_s(self):
        fixture = (FIXTURES / "intent.json").read_bytes()
        value = json.loads(fixture)
        made = bundle_tar.intent(
            epoch=value["epoch"],
            repository_id=value["repository_id"],
            source_sha=value["source_sha"],
            sequence=value["sequence"],
            bundle_sha256=value["bundle_sha256"],
            bundle_bytes=value["bundle_bytes"],
        )
        self.assertEqual(made, fixture)
        cases = json.loads((FIXTURES / "intent-cases.json").read_text())["cases"]
        canonical = next(case for case in cases if case["name"] == "canonical")
        self.assertEqual(made, canonical["intent"].encode())
        self.assertEqual(bundle_tar.audience(made), canonical["audience"])
        for change in (
            {"epoch": 0},
            {"sequence": True},
            {"repository_id": "0123"},
            {"source_sha": "A" * 40},
            {"bundle_bytes": bundle_tar.MAX_BUNDLE_BYTES + 1},
        ):
            fields = {**{key: value[key] for key in value if key != "schema_version"}, **change}
            with self.subTest(change=change), self.assertRaisesRegex(bundle_tar.BundleTarError, "INTENT_INVALID"):
                bundle_tar.intent(**fields)


def entry(
    name: str, kind: bytes = tarfile.REGTYPE, body: bytes = b"x", **fields: object
) -> tuple[tarfile.TarInfo, bytes]:
    info = tarfile.TarInfo(name)
    info.type, info.mode, info.mtime, info.uname, info.gname = kind, 0o644, 0, "", ""
    if kind == tarfile.DIRTYPE:
        info.mode = 0o755
    for key, value in fields.items():
        setattr(info, key, value)
    if kind == tarfile.REGTYPE:
        info.size = len(body)
    return info, body


def build(
    target: Path,
    entries: list[tuple[tarfile.TarInfo, bytes]],
    tar_format: int = tarfile.USTAR_FORMAT,
    encoding: str = "utf-8",
) -> Path:
    with tarfile.open(target, mode="w", format=tar_format, encoding=encoding) as archive:
        for info, body in entries:
            archive.addfile(info, io.BytesIO(body) if info.type == tarfile.REGTYPE else None)
    return target


class CheckTests(unittest.TestCase):
    """`check` takes back exactly what `write` makes, so a tar CI publishes or signs is the one package-vps packed."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.valid = [
            entry("bundle", tarfile.DIRTYPE),
            entry("bundle/installer", tarfile.DIRTYPE),
            entry("bundle/installer/host-agent", mode=0o755),
            entry("bundle/manifest.json"),
        ]

    def refused(
        self,
        name: str,
        entries: list[tuple[tarfile.TarInfo, bytes]],
        code: str,
        tar_format: int = tarfile.USTAR_FORMAT,
        encoding: str = "utf-8",
    ) -> None:
        tar = build(self.base / (name + ".tar"), entries, tar_format, encoding)
        with self.subTest(case=name), self.assertRaisesRegex(bundle_tar.BundleTarError, "^" + code + "$"):
            bundle_tar.check(tar)

    def test_a_tar_like_write_s_passes(self):
        tar = build(self.base / "valid.tar", self.valid)
        self.assertEqual(
            bundle_tar.check(tar),
            ["bundle/", "bundle/installer/", "bundle/installer/host-agent", "bundle/manifest.json"],
        )

    def test_other_kinds_names_headers_and_orders_are_refused(self):
        valid = self.valid
        link = tarfile.TarInfo("bundle/link")
        link.type, link.linkname = tarfile.SYMTYPE, "manifest.json"
        fifo = tarfile.TarInfo("bundle/fifo")
        fifo.type = tarfile.FIFOTYPE
        self.refused("symlink", [*valid, (link, b"")], "BUNDLE_TAR_ENTRY_TYPE")
        self.refused("fifo", [*valid, (fifo, b"")], "BUNDLE_TAR_ENTRY_TYPE")
        self.refused("dot_dot", [*valid, entry("bundle/../etc")], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("absolute", [*valid, entry("/bundle/x")], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("outside", [*valid, entry("other")], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("backslash", [*valid, entry("bundle/a\\b")], "BUNDLE_TAR_ENTRY_PATH")
        # As the agent reads names: a control character (C1 too), a file named like a directory, bytes not UTF-8.
        self.refused("c0_control", [*valid, entry("bundle/n\x1bm")], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("c1_control", [*valid, entry("bundle/n\x85m")], "BUNDLE_TAR_ENTRY_PATH")
        # A regular file where `bundle/installer/` stands: tarfile keeps its slash, so its names look like write's.
        self.refused("file_slash", [valid[0], entry("bundle/installer/"), *valid[2:]], "BUNDLE_TAR_ENTRY_PATH")
        latin = [*valid, entry("bundle/n\u00e9")]
        self.refused("not_utf_8", latin, "BUNDLE_TAR_ENTRY_PATH", encoding="latin-1")
        self.refused("deep", [*valid, entry("bundle/" + "/".join("d" * 16))], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("no_prefix_first", valid[1:], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("missing_parent", [*valid, entry("bundle/units/x")], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("empty_directory", [*valid, entry("bundle/units", tarfile.DIRTYPE)], "BUNDLE_TAR_ENTRY_PATH")
        self.refused("duplicate", [*valid, entry("bundle/manifest.json")], "BUNDLE_TAR_ENTRY_ORDER")
        self.refused("unsorted", [valid[0], valid[3], valid[1], valid[2]], "BUNDLE_TAR_ENTRY_ORDER")
        self.refused(
            "setuid", [*valid[:2], entry("bundle/installer/host-agent", mode=0o4755), valid[3]], "BUNDLE_TAR_ENTRY_MODE"
        )
        self.refused("owner", [*valid[:3], entry("bundle/manifest.json", uid=1000)], "BUNDLE_TAR_ENTRY_MODE")
        self.refused("time", [*valid[:3], entry("bundle/manifest.json", mtime=1)], "BUNDLE_TAR_ENTRY_MODE")
        extended = entry("bundle/manifest.json", pax_headers={"comment": "x"})
        self.refused("pax_header", [*valid[:3], extended], "BUNDLE_TAR_ENTRY_TYPE", tar_format=tarfile.PAX_FORMAT)

    def test_a_global_extended_header_is_refused(self):
        tar = self.base / "global.tar"
        with tarfile.open(tar, mode="w", format=tarfile.PAX_FORMAT, pax_headers={"comment": "x"}) as archive:
            for info, body in self.valid:
                archive.addfile(info, io.BytesIO(body) if info.type == tarfile.REGTYPE else None)
        with self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_ENTRY_TYPE$"):
            bundle_tar.check(tar)

    def test_a_cut_compressed_empty_or_oversize_file_is_refused(self):
        tar = build(self.base / "cut.tar", [*self.valid[:3], entry("bundle/manifest.json", body=b"m" * 4096)])
        data = tar.read_bytes()
        cut = self.base / "short.tar"
        cut.write_bytes(data[: data.index(b"m" * 512) + 512])
        with self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_FORMAT$"):
            bundle_tar.check(cut)
        for name, changed in (
            ("padding_cut", data[:-512]),
            ("appended", data + b"\0" * 512),
            ("trailer", data[:-1] + b"x"),
        ):
            (self.base / name).write_bytes(changed)
            with self.subTest(case=name), self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_FORMAT$"):
                bundle_tar.check(self.base / name)
        compressed = self.base / "compressed.tar"
        with tarfile.open(compressed, mode="w:gz") as archive:
            for info, body in self.valid:
                archive.addfile(info, io.BytesIO(body) if info.type == tarfile.REGTYPE else None)
        with self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_FORMAT$"):
            bundle_tar.check(compressed)
        empty = self.base / "empty.tar"
        empty.write_bytes(b"")
        with self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_TOO_LARGE$"):
            bundle_tar.check(empty)
        large = self.base / "large.tar"
        with large.open("wb") as stream:
            stream.truncate(bundle_tar.MAX_BUNDLE_BYTES + 1)
        with self.assertRaisesRegex(bundle_tar.BundleTarError, "^BUNDLE_TAR_TOO_LARGE$"):
            bundle_tar.check(large)


class CommandTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.bundle = fixture_bundle(self.base / "source")

    def run_main(self, *argv: str) -> tuple[int, dict]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = bundle_tar.main(list(argv))
        return code, json.loads(out.getvalue())

    def test_the_command_packs_into_a_new_directory_and_prints_the_digest_and_size(self):
        target = self.base / "out" / "vps-bundle" / "bundle.tar"
        code, line = self.run_main("--bundle", str(self.bundle), "--out", str(target))
        self.assertEqual(code, 0)
        self.assertEqual(
            line,
            {
                "event": "bundle_tar",
                "status": "ok",
                "bundle_sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
                "bundle_bytes": target.stat().st_size,
            },
        )

    def test_the_command_writes_the_digest_and_size_to_the_step_s_outputs(self):
        target, outputs = self.base / "bundle.tar", self.base / "github_output"
        outputs.write_text("earlier=1\n")
        code, line = self.run_main("--bundle", str(self.bundle), "--out", str(target), "--github-output", str(outputs))
        self.assertEqual(code, 0)
        self.assertEqual(
            outputs.read_text(),
            f"earlier=1\nbundle_sha256={line['bundle_sha256']}\nbundle_bytes={line['bundle_bytes']}\n",
        )
        (self.bundle / "link").symlink_to("runtime.json")
        outputs.write_text("")
        code, _ = self.run_main(
            "--bundle", str(self.bundle), "--out", str(self.base / "other.tar"), "--github-output", str(outputs)
        )
        self.assertEqual((code, outputs.read_text()), (1, ""))

    def test_a_refused_tree_and_a_taken_target_print_a_code_and_fail(self):
        (self.bundle / "link").symlink_to("runtime.json")
        code, line = self.run_main("--bundle", str(self.bundle), "--out", str(self.base / "bundle.tar"))
        self.assertEqual(
            (code, line), (1, {"event": "bundle_tar", "status": "failed", "code": "BUNDLE_TAR_ENTRY_TYPE"})
        )
        (self.bundle / "link").unlink()
        (self.base / "taken.tar").write_bytes(b"")
        code, line = self.run_main("--bundle", str(self.bundle), "--out", str(self.base / "taken.tar"))
        self.assertEqual((code, line), (1, {"event": "bundle_tar", "status": "failed", "code": "BUNDLE_TAR_IO"}))


if __name__ == "__main__":
    unittest.main()
