"""The clean-host drill's host agent phase, offline: its bundle tars and intents as the contract describes them
(contracts/host-converge-v1 fixtures), the inputs agent_inputs.py makes from a bundle, the requests and echoes
host_agent_drill.py sends to a stand-in agent and what it makes of each answer, and the workflow that signs them."""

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
import time
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap/drill"))

import agent_inputs
import bundle_agent
import bundle_tar
import converge_agent
import host_agent_drill
import recover
import yaml

ROOT = Path(__file__).absolute().parents[4]
FIXTURES = ROOT / "contracts/host-converge-v1/fixtures"
TAR_CASES = json.loads((FIXTURES / "tar-cases.json").read_text())
REPOSITORY = "example-owner/example-repo"
REPOSITORY_ID = "123456789"
SOURCE = "45afe59ffdc2ad5213cf9b4f8ec85ae93b1abd6b"
BRANCH = "refs/heads/drill-example"
TOKEN = "synthetic-header.synthetic-payload.synthetic-signature"


def fixture_bundle(directory: Path) -> Path:
    """The contract's base bundle (tar-cases.json base_entries) as a directory, its manifest as the cases build it."""
    bundle = directory / "bundle"
    for entry in TAR_CASES["base_entries"]:
        path = directory / entry["name"]
        if entry["type"] == "dir":
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.write_bytes(entry["body"].encode())
        path.chmod(entry["mode"])
    files = {
        path.relative_to(bundle).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(bundle.rglob("*"))
        if path.is_file()
    }
    manifest = {"files": files, "images": {}, "profile": {}, "schema_version": 1, "source_sha": SOURCE}
    (bundle / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, separators=(",", ":")))
    return bundle


def arguments(**changes: str) -> agent_inputs.argparse.Namespace:
    values = {
        "repository": REPOSITORY,
        "repository_id": REPOSITORY_ID,
        "ref": BRANCH,
        "event": "push",
        "source_sha": SOURCE,
    }
    return agent_inputs.argparse.Namespace(**{**values, **changes})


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
        with tarfile.open(self.base / "bundle.tar") as archive:
            members = archive.getmembers()
        names = [member.name + ("/" if member.isdir() else "") for member in members]
        self.assertEqual(names, sorted(names))
        valid = [entry["name"] for entry in TAR_CASES["base_entries"]] + ["bundle/manifest.json"]
        self.assertEqual(sorted(names), sorted(valid))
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
            copy = self.base / code / "bundle"
            shutil.copytree(self.bundle, copy)
            prepare(copy)
            with self.assertRaisesRegex(bundle_tar.BundleTarError, "^" + code + "$"):
                bundle_tar.write(copy, self.base / code / "bundle.tar")
            self.assertFalse((self.base / code / "bundle.tar").exists())

        refused(lambda copy: (copy / "link").symlink_to("runtime.json"), "BUNDLE_TAR_ENTRY_TYPE")
        refused(lambda copy: (copy / "runtime.json").chmod(0o4755), "BUNDLE_TAR_ENTRY_MODE")

        def crowded(copy: Path) -> None:
            many = copy / "many"
            many.mkdir()
            for index in range(bundle_tar.MAX_ENTRIES):
                (many / str(index)).write_bytes(b"")

        refused(crowded, "BUNDLE_TAR_ENTRY_COUNT")
        (self.base / "taken.tar").write_bytes(b"")
        with self.assertRaises(FileExistsError):
            bundle_tar.write(self.bundle, self.base / "taken.tar")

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


class AgentInputsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.source = fixture_bundle(self.base / "source")
        for path in (*self.source.rglob("*"), self.source):
            path.chmod(stat.S_IMODE(path.stat().st_mode) & ~0o222)
        self.addCleanup(lambda: [path.chmod(0o755) for path in (self.source, *self.source.rglob("*"))])
        self.out = self.base / "agent"

    def test_the_bundle_trusts_this_branch_s_drill_tokens_and_its_manifest_names_the_new_policy(self):
        result = agent_inputs.prepare(self.source, self.out, arguments(event="schedule"))
        self.assertEqual(result["status"], "ok")
        bundle = self.out / "bundle"
        policy = bundle_agent.check_policy((bundle / "trust-policy.json").read_bytes())
        self.assertEqual((policy["kind"], policy["ref"], policy["event_names"]), ("drill", BRANCH, ["schedule"]))
        self.assertEqual(
            (policy["repository"], policy["repository_id"], policy["epoch"]), (REPOSITORY, REPOSITORY_ID, 1)
        )
        self.assertEqual(policy["job_workflow_ref"], REPOSITORY + "/.github/workflows/vps-drill.yml@" + BRANCH)
        manifest = json.loads((bundle / "manifest.json").read_text())
        self.assertEqual(
            manifest["files"],
            {name: hashlib.sha256(data).hexdigest() for name, data in tree(bundle).items() if name != "manifest.json"},
        )
        changed = {name for name, data in tree(bundle).items() if tree(self.source).get(name) != data}
        self.assertEqual(changed, {"trust-policy.json", "manifest.json"})
        self.assertEqual(
            sorted(path.name for path in self.out.iterdir()),
            [
                "below.audience",
                "below.intent",
                "below.tar",
                "bundle",
                "forward.audience",
                "forward.intent",
                "forward.tar",
            ],
        )
        self.assertEqual(stat.S_IMODE((bundle / "installer/host-agent").stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((bundle / "runtime.json").stat().st_mode), 0o644)

    def test_below_is_the_bundle_and_forward_differs_only_in_its_sequence_and_recover_unit(self):
        agent_inputs.prepare(self.source, self.out, arguments())
        bundle = tree(self.out / "bundle")
        below, forward = tar_files(self.out / "below.tar"), tar_files(self.out / "forward.tar")
        self.assertEqual(below, bundle)
        self.assertEqual(
            {name for name in forward if forward[name] != bundle.get(name)},
            {
                "sequence.json",
                "units/host-converge-recover.service",
                "manifest.json",
            },
        )
        self.assertEqual(set(forward), set(bundle))
        sequence = json.loads(forward["sequence.json"])
        self.assertEqual(sequence, {"epoch": 1, "protocol": "host-converge-v1", "sequence": 4243, "source_sha": SOURCE})
        self.assertEqual(forward["sequence.json"], bundle_agent.encode(sequence))
        unit = forward["units/host-converge-recover.service"]
        self.assertTrue(unit.startswith(bundle["units/host-converge-recover.service"]))
        self.assertEqual(unit.count(b"\n") - bundle["units/host-converge-recover.service"].count(b"\n"), 1)
        manifest = json.loads(forward["manifest.json"])
        self.assertEqual(
            manifest["files"],
            {name: hashlib.sha256(data).hexdigest() for name, data in forward.items() if name != "manifest.json"},
        )
        self.assertFalse((self.out / "forward").exists())

    def test_each_intent_names_its_tar_and_this_commit_and_its_audience_names_the_intent(self):
        agent_inputs.prepare(self.source, self.out, arguments())
        for name, sequence in (("below", 4242), ("forward", 4243)):
            with self.subTest(name=name):
                raw = (self.out / (name + ".intent")).read_bytes()
                data = (self.out / (name + ".tar")).read_bytes()
                self.assertEqual(
                    json.loads(raw),
                    {
                        "bundle_bytes": len(data),
                        "bundle_sha256": hashlib.sha256(data).hexdigest(),
                        "epoch": 1,
                        "repository_id": REPOSITORY_ID,
                        "schema_version": 1,
                        "sequence": sequence,
                        "source_sha": SOURCE,
                    },
                )
                self.assertEqual(raw, json.dumps(json.loads(raw), sort_keys=True, separators=(",", ":")).encode())
                audience = (self.out / (name + ".audience")).read_text()
                self.assertEqual(audience, "host-converge-v1:" + hashlib.sha256(raw).hexdigest())

    def test_a_ref_that_is_no_branch_another_event_or_commit_and_an_unsequenced_bundle_are_refused(self):
        cases = (
            (arguments(ref="refs/tags/v1"), "DRILL_REF_NOT_BRANCH"),
            (arguments(ref="refs/pull/7/merge"), "DRILL_REF_NOT_BRANCH"),
            (arguments(ref="refs/heads/a/../b"), "DRILL_REF_NOT_BRANCH"),
            (arguments(event="pull_request"), "DRILL_EVENT_UNSUPPORTED"),
            (arguments(source_sha="b" * 40), "DRILL_SOURCE_MISMATCH"),
        )
        for index, (args, code) in enumerate(cases):
            with self.subTest(code=code, index=index), self.assertRaisesRegex(agent_inputs.AgentInputsError, code):
                agent_inputs.prepare(self.source, self.base / str(index), args)
        unsequenced = self.base / "unsequenced" / "bundle"
        shutil.copytree(self.source, unsequenced)
        unsequenced.chmod(0o755)
        (unsequenced / "sequence.json").chmod(0o644)
        (unsequenced / "sequence.json").write_bytes(bundle_agent.encode(bundle_agent.sequence_file(1, 0, SOURCE)))
        with self.assertRaisesRegex(agent_inputs.AgentInputsError, "DRILL_BUNDLE_UNSEQUENCED"):
            agent_inputs.prepare(unsequenced, self.base / "out-unsequenced", arguments())

    def test_the_repository_s_id_must_be_the_production_policy_s_and_another_repository_renders_its_own(self):
        with self.assertRaisesRegex(agent_inputs.AgentInputsError, "DRILL_REPOSITORY_ID_MISMATCH"):
            agent_inputs.prepare(self.source, self.base / "mismatch", arguments(repository_id="987654321"))
        fork = arguments(repository="someone-else/example-repo", repository_id="987654321")
        agent_inputs.prepare(self.source, self.out, fork)
        policy = json.loads((self.out / "bundle/trust-policy.json").read_text())
        self.assertEqual((policy["repository"], policy["repository_id"]), ("someone-else/example-repo", "987654321"))
        self.assertTrue(json.loads((self.out / "forward.intent").read_bytes())["repository_id"] == "987654321")

    def test_a_bundle_whose_policy_is_no_production_policy_and_a_used_output_are_refused(self):
        drilled = self.base / "drilled"
        agent_inputs.prepare(self.source, drilled, arguments())
        with self.assertRaisesRegex(agent_inputs.AgentInputsError, "DRILL_BUNDLE_POLICY_NOT_PRODUCTION"):
            agent_inputs.prepare(drilled / "bundle", self.base / "again", arguments())
        with self.assertRaisesRegex(agent_inputs.AgentInputsError, "DRILL_OUT_NOT_EMPTY"):
            agent_inputs.prepare(self.source, drilled, arguments())
        with self.assertRaisesRegex(bundle_agent.BootstrapError, "TRUST_POLICY_INVALID"):
            agent_inputs.prepare(self.source, self.base / "bad", arguments(repository="not a repository"))

    def test_the_command_prints_one_line_of_codes_and_sizes(self):
        argv = [
            "agent_inputs.py",
            "--bundle",
            str(self.source),
            "--out",
            str(self.out),
            "--repository",
            REPOSITORY,
            "--repository-id",
            REPOSITORY_ID,
            "--ref",
            BRANCH,
            "--event",
            "push",
            "--source-sha",
            SOURCE,
        ]
        for args, code, status in ((argv, 0, "ok"), ([*argv[:-1], "c" * 40], 1, "failed")):
            output = io.StringIO()
            with patch.object(sys, "argv", args), contextlib.redirect_stdout(output):
                self.assertEqual(agent_inputs.main(), code)
            line = json.loads(output.getvalue())
            self.assertEqual((line["event"], line["status"]), ("host_agent_inputs", status))
            if status == "failed":
                self.assertEqual(line["code"], "DRILL_OUT_NOT_EMPTY")
            else:
                self.assertEqual((line["below"]["sequence"], line["forward"]["sequence"]), (4242, 4243))


class FakeAgent:
    """Root's agent as the drill meets it through its files: each request renamed into place starts one run, which
    publishes its states in order and, in `echoing` and `confirming`, waits for the daemon's echo of its nonce. It
    keeps a floor and a replay record, and answers HOST_BUSY while the drill holds the host lock. `variant` breaks it
    the ways the drill must catch."""

    def __init__(self, root: Path, forward_tar: Path, variant: str = "") -> None:
        self.root, self.forward_tar, self.variant = root, forward_tar, variant
        self.floor, self.busy = 4242, False
        self.stored: dict[str, bytes] = {}
        self.run: Iterator[dict] | None = None
        self.waiting: dict | None = None
        self.counter = 0
        self.echoes: list[dict] = []

    def status(self, state: str, request_id: str, code: str = "", detail: str = "", sequence: int = 0) -> dict:
        nonce = ""
        if state in host_agent_drill.ECHOED:
            self.counter += 1
            nonce = f"{self.counter:032x}"
        return {
            "code": code,
            "detail": detail,
            "request_id": request_id,
            "root_nonce": nonce,
            "sequence": sequence,
            "state": state,
            "protocol": "host-converge-v1",
        }

    def publish(self, value: dict) -> None:
        host_agent_drill.STATUS.write_bytes(json.dumps(value, sort_keys=True).encode() + b"\n")

    def converge(self, request_id: str, sequence: int) -> Iterator[dict]:
        yield self.status("echoing", request_id, sequence=sequence)
        if sequence == self.floor:
            yield self.status("already_converged", request_id, "ALREADY_CONVERGED", sequence=sequence)
            return
        yield self.status("converging", request_id, sequence=sequence)
        if self.variant != "unconfirmed":
            yield self.status("confirming", request_id, sequence=sequence)
        if self.variant == "rolled_back":
            yield self.status("rolled_back", request_id, "TRANSPORT_UNCONFIRMED", "confirming", sequence)
            return
        unit = bundle_tar.member(self.forward_tar, "bundle/units/" + host_agent_drill.RECOVER)
        (host_agent_drill.SYSTEMD / host_agent_drill.RECOVER).write_bytes(unit)
        for path in (host_agent_drill.INSTALLED, host_agent_drill.CONVERGE_MARKER):
            path.write_text(json.dumps({"epoch": 1, "sequence": sequence}))
        self.floor = sequence
        yield self.status("converged", request_id, "CONVERGED", sequence=sequence)

    def requests(self, request_id: str, intent: dict, raw: bytes) -> Iterator[dict]:
        if self.busy and self.variant != "ignores_lock":
            yield self.status("refused", "", "HOST_BUSY")
            return
        yield self.status("received", "")
        if request_id in self.stored and self.variant != "reruns":
            yield {"replayed": self.stored[request_id]}
            return
        final = self.status("refused", request_id, "BUNDLE_ROLLBACK", "below_floor", intent["sequence"])
        if intent["sequence"] >= self.floor:
            for value in self.converge(request_id, intent["sequence"]):
                final = value
                if value["state"] not in host_agent_drill.TERMINAL:
                    yield value
        self.stored[request_id] = json.dumps(final, sort_keys=True).encode() + b"\n"
        yield final

    def write(self, name: str, data: bytes) -> None:
        """host_agent_drill.as_daemon."""
        if name == "echo.json":
            echo = json.loads(data)
            self.echoes.append(echo)
            waiting = self.waiting or {}
            if (echo["request_id"], echo["nonce"]) == (waiting.get("request_id"), waiting.get("root_nonce")):
                self.waiting = None
                self.step()
        elif name == "request.json":
            request = json.loads(data)
            self.run = self.requests(request["request_id"], json.loads(request["intent"]), data)
            self.step()

    def step(self) -> None:
        if self.run is None or self.waiting is not None:
            return
        value = next(self.run, None)
        if value is None:
            self.run = None
            return
        if "replayed" in value:
            host_agent_drill.STATUS.write_bytes(value["replayed"])
            return
        self.publish(value)
        if value["state"] in host_agent_drill.ECHOED:
            self.waiting = value

    def idle(self) -> bool:
        return self.run is None

    @contextlib.contextmanager
    def lock_held(self) -> Iterator[None]:
        self.busy = True
        try:
            yield
        finally:
            self.busy = False


class HostAgentDrillTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        source = fixture_bundle(self.base / "source")
        self.inputs = self.base / "agent"
        agent_inputs.prepare(source, self.inputs, arguments())
        for name in ("forward", "below"):
            (self.inputs / (name + ".token")).write_text(TOKEN)
        self.host = self.base / "host"
        systemd = self.host / "etc/systemd/system"
        control = self.host / "host-converge"
        for directory in (systemd, control / "status", control / "state", control / "request"):
            directory.mkdir(parents=True)
        paths = {
            "SYSTEMD": systemd,
            "STATUS": control / "status/status.json",
            "INSTALLED": control / "state/installed.json",
            "ARMED": control / "state/armed.json",
            "CONVERGE_MARKER": self.host / "personal-cloud-converge.json",
            "INSTALLED_NAMES": {"recover_unit": systemd / host_agent_drill.RECOVER},
            "CASE_TIMEOUT": 2,
        }
        for name, value in paths.items():
            patcher = patch.object(host_agent_drill, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        bundle = self.inputs / "bundle"
        (systemd / host_agent_drill.RECOVER).write_bytes((bundle / "units" / host_agent_drill.RECOVER).read_bytes())
        for path in (control / "state/installed.json", self.host / "personal-cloud-converge.json"):
            path.write_text(json.dumps({"epoch": 1, "sequence": 4242}))
        (control / "state/armed.json").write_text("{}")

    def agent(self, variant: str = "") -> FakeAgent:
        agent = FakeAgent(self.host, self.inputs / "forward.tar", variant)
        patchers = (
            patch.object(host_agent_drill, "as_daemon", agent.write),
            patch.object(host_agent_drill, "idle", agent.idle),
            patch.object(host_agent_drill.time, "sleep", lambda _seconds: agent.step()),
            patch.object(host_agent_drill.connector_bridge, "lock_held", agent.lock_held),
            patch.object(host_agent_drill.pre_ab_host, "unit_state", lambda _unit: "enabled/active"),
        )
        for patcher in patchers:
            patcher.start()
            self.addCleanup(patcher.stop)
        return agent

    def signed(self) -> tuple[host_agent_drill.Signed, host_agent_drill.Signed]:
        return host_agent_drill.signed(self.inputs, "forward"), host_agent_drill.signed(self.inputs, "below")

    def test_the_cases_echo_both_nonces_replay_refuse_below_the_floor_and_answer_busy(self):
        agent = self.agent()
        forward, below = self.signed()
        result = host_agent_drill.cases(forward, below)
        self.assertEqual(
            result,
            {
                "converged": 4243,
                "echoed": ["echoing", "confirming"],
                "replay": "same_answer",
                "below_floor": "BUNDLE_ROLLBACK",
                "busy": "HOST_BUSY",
                "free": "ALREADY_CONVERGED",
            },
        )
        # Two echoes for the forward run, one for the free one, each naming its own request and nonce.
        self.assertEqual(len(agent.echoes), 3)
        self.assertEqual(len({echo["nonce"] for echo in agent.echoes}), 3)
        self.assertEqual({echo["protocol"] for echo in agent.echoes}, {"host-converge-v1"})

    def test_a_run_that_converges_without_the_confirming_echo_or_rolls_back_fails_the_drill(self):
        for variant, code in (
            ("unconfirmed", "HOST_AGENT_DRILL_NOT_CONVERGED_ECHOES"),
            ("rolled_back", "HOST_AGENT_DRILL_NOT_CONVERGED"),
        ):
            with self.subTest(variant=variant):
                self.setUp()
                self.agent(variant)
                forward, below = self.signed()
                with self.assertRaisesRegex(host_agent_drill.HostAgentDrillError, "^" + code + "$"):
                    host_agent_drill.cases(forward, below)

    def test_a_replay_that_runs_again_and_a_run_under_the_held_lock_fail_the_drill(self):
        for variant, code in (
            ("reruns", "HOST_AGENT_DRILL_REPLAY_NOT_THE_SAME"),
            ("ignores_lock", "HOST_AGENT_DRILL_NO_ANSWER_BUSY"),
        ):
            with self.subTest(variant=variant):
                self.setUp()
                self.agent(variant)
                forward, below = self.signed()
                with self.assertRaisesRegex(host_agent_drill.HostAgentDrillError, "^" + code + "$"):
                    host_agent_drill.cases(forward, below)

    def test_an_answer_that_never_comes_ends_the_case(self):
        self.agent()
        started = time.monotonic()
        with self.assertRaisesRegex(host_agent_drill.HostAgentDrillError, "^HOST_AGENT_DRILL_NO_ANSWER_SILENT$"):
            host_agent_drill.answer("silent", lambda: None, host_agent_drill.finished("x"), "x")
        self.assertLess(time.monotonic() - started, 10)

    def test_only_this_request_s_nonces_are_echoed(self):
        agent = self.agent()
        other = {"request_id": "other", "root_nonce": "f" * 32, "state": "echoing", "code": ""}
        mine = {"request_id": "mine", "root_nonce": "e" * 32, "state": "echoing", "code": ""}
        final = {"request_id": "mine", "root_nonce": "", "state": "converged", "code": "CONVERGED"}
        script = iter([other, mine, mine, final])

        def tick(_seconds: float) -> None:
            value = next(script, None)
            if value is not None:
                agent.publish(value)

        with patch.object(host_agent_drill.time, "sleep", tick):
            found = host_agent_drill.answer(
                "mine", lambda: agent.publish(other), host_agent_drill.finished("mine"), "mine"
            )
        self.assertEqual(found.status["code"], "CONVERGED")
        self.assertEqual(found.echoed, ["echoing"])
        self.assertEqual([(echo["request_id"], echo["nonce"]) for echo in agent.echoes], [("mine", "e" * 32)])

    def test_the_request_and_the_signed_inputs_are_the_contract_s(self):
        forward, below = self.signed()
        self.assertEqual((forward.sequence, below.sequence), (4243, 4242))
        self.assertNotIn(TOKEN, repr(forward))
        raw = host_agent_drill.request(forward, "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f")
        fixture = json.loads((FIXTURES / "request.json").read_bytes())
        value = json.loads(raw)
        self.assertEqual(set(value), set(fixture))
        self.assertEqual(raw, json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n")
        self.assertEqual(value["intent"].encode(), forward.intent)
        (self.inputs / "below.token").write_text("not a token")
        with self.assertRaisesRegex(host_agent_drill.HostAgentDrillError, "HOST_AGENT_DRILL_TOKEN_MISSING"):
            host_agent_drill.signed(self.inputs, "below")
        (self.inputs / "below.audience").write_text("host-converge-v1:" + "0" * 64)
        with self.assertRaisesRegex(host_agent_drill.HostAgentDrillError, "HOST_AGENT_DRILL_AUDIENCE"):
            host_agent_drill.signed(self.inputs, "below")


class ConstantsTests(unittest.TestCase):
    def test_the_drill_s_constants_are_the_agent_s(self):
        """The drill imports nothing from the bundle's code on the host; its paths are the ones converge installs."""
        self.assertEqual(host_agent_drill.AGENT, converge_agent.destination("agent"))
        self.assertEqual(host_agent_drill.POLICY, converge_agent.destination("policy"))
        self.assertEqual(
            {name: host_agent_drill.SYSTEMD / name for name in host_agent_drill.UNITS},
            {
                name: converge_agent.destination(key)
                for key, name in zip(converge_agent.UNIT_COMPONENTS, converge_agent.UNITS, strict=True)
            },
        )
        self.assertEqual(sorted(host_agent_drill.LAYOUT), sorted(converge_agent.LAYOUT))
        self.assertEqual(host_agent_drill.INSTALLED, converge_agent.installed_path())
        self.assertEqual(host_agent_drill.ARMED, converge_agent.armed_path())
        self.assertEqual(host_agent_drill.MARKER, converge_agent.marker_path())
        self.assertEqual(host_agent_drill.CONVERGE_MARKER, recover.CONVERGE_MARKER)
        self.assertEqual(host_agent_drill.DAEMON, converge_agent.DAEMON_UID)
        self.assertEqual(sorted(host_agent_drill.UNITS), sorted(bundle_agent.UNITS))
        self.assertEqual(
            {name: path for name, path in host_agent_drill.INSTALLED_NAMES.items()},
            {name: converge_agent.destination(name) for name in converge_agent.COMPONENTS},
        )
        units = ROOT / "tools/vps-bootstrap/host-agent/units"
        self.assertIn(
            "\nPathChanged=/var/lib/personal-cloud/host-converge/request/request.json\n",
            (units / host_agent_drill.PATH_UNIT).read_text(),
        )
        for name in (host_agent_drill.PATH_UNIT, host_agent_drill.RECOVER):
            self.assertIn("\nWantedBy=multi-user.target\n", (units / name).read_text())
        self.assertNotIn("[Install]", (units / host_agent_drill.SERVICE).read_text())
        for line in ("Environment=HOST_AGENT_ECHO_TIMEOUT=30", "Environment=HOST_AGENT_POLL_INTERVAL=0.2"):
            self.assertIn("\n" + line + "\n", host_agent_drill.DROP_IN_TEXT)


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.path = ROOT / ".github/workflows/vps-drill.yml"
        self.text = self.path.read_text()
        self.workflow = yaml.safe_load(self.text)
        self.job = self.workflow["jobs"]["drill"]

    def test_only_the_drill_job_may_mint_tokens_and_each_permission_says_why(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertEqual(self.job["permissions"], {"contents": "read", "id-token": "write"})
        lines = self.text.splitlines()
        start = lines.index("    permissions:")
        for line in lines[start + 1 : start + 3]:
            self.assertRegex(line, r"^      [a-z-]+: (read|write) # \S")

    def test_the_bundle_is_sequenced_and_the_agent_phase_s_inputs_are_signed_but_never_printed(self):
        steps = {step.get("name"): step.get("run", "") for step in self.job["steps"]}
        self.assertIn('"--define=TODOFY_BUNDLE_SEQUENCE=100"', steps["Render the bootstrap bundle for these images"])
        inputs = steps["Render the host agent phase's bundles and intents"]
        self.assertIn("bazel run //tools/vps-bootstrap/drill:agent_inputs", inputs)
        for flag in ('--repository-id "$GITHUB_REPOSITORY_ID"', '--ref "$GITHUB_REF"', '--source-sha "$GITHUB_SHA"'):
            self.assertIn(flag, inputs)
        sign = steps["Sign the host agent phase's intents with this job's OIDC tokens"]
        self.assertIn("umask 077", sign)
        self.assertIn('echo "::add-mask::$token"', sign)
        self.assertLess(sign.index("::add-mask::"), sign.index("printf '%s' \"$token\""))
        self.assertNotIn("${{", sign)
        self.assertEqual(sign.count("$token"), 3)
        root = [run for name, run in steps.items() if name and name.startswith("Install, restore")]
        self.assertEqual(len(root), 1)
        self.assertIn('--bundle "$RUNNER_TEMP/agent/bundle" --agent-inputs "$RUNNER_TEMP/agent"', root[0])
        names = list(steps)
        self.assertLess(
            names.index("Render the host agent phase's bundles and intents"),
            names.index("Sign the host agent phase's intents with this job's OIDC tokens"),
        )

    def test_a_change_to_the_agent_s_contract_runs_the_drill(self):
        paths = self.workflow[True]["push"]["paths"]
        for path in ("contracts/host-converge-v1/**", "tools/vps-bootstrap/**", "tools/bazel/python/bootstrap_bundle*"):
            self.assertIn(path, paths)
        # The contract's prose alone does not: only its policy and fixtures reach the bundle and its checks.
        self.assertGreater(
            paths.index("!contracts/host-converge-v1/README.md"), paths.index("contracts/host-converge-v1/**")
        )


if __name__ == "__main__":
    unittest.main()
