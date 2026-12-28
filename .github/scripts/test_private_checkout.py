"""The private checkout fetches one pinned commit quietly, over a pinned host, and keeps no credential."""

import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workflow_sources import ROOT, evaluate, workflow_data

ACTION = ROOT / ".github/actions/private-checkout/action.yml"
REPOSITORY = "ziyixi/todofy-private"
# GitHub's published SSH host key fingerprints (https://api.github.com/meta, `ssh_key_fingerprints`).
GITHUB_FINGERPRINTS = {
    "+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
    "p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
    "uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
}
# A scripted failure that never answers, until the limit on the call ends it.
HANG = "hang"
# Records each call, fails the first calls with the scripted messages (null serves the call), then serves the
# synthetic repository the way GitHub's SSH endpoint would. A push finds main at FAKE_SSH_RACE, as if someone had
# merged since the fetch.
FAKE_SSH = """\
import json, os, stat, subprocess, sys, time
args = sys.argv[1:]
key = args[args.index("-i") + 1]
known = next(a.split("=", 1)[1] for a in args if a.startswith("UserKnownHostsFile="))
with open(key) as handle:
    key_text = handle.read()
with open(known) as handle:
    known_text = handle.read()
record = {"args": args, "key": key_text, "key_path": key, "key_mode": stat.S_IMODE(os.stat(key).st_mode),
          "known_hosts": known_text, "key_inherited": "PRIVATE_CHECKOUT_KEY" in os.environ}
with open(os.environ["FAKE_SSH_RECORD"], "a") as handle:
    handle.write(json.dumps(record) + "\\n")
with open(os.environ["FAKE_SSH_RECORD"]) as handle:
    call = len(handle.readlines())
failures = json.loads(os.environ["FAKE_SSH_FAILURES"])
if call <= len(failures) and failures[call - 1] == "hang":
    open(os.environ["FAKE_HANGS"], "w").close()
    time.sleep(10)
if call <= len(failures) and failures[call - 1] is not None:
    print(failures[call - 1], file=sys.stderr)
    sys.exit(255)
repository = os.environ["FAKE_SSH_REPOSITORY"]
service = args[-1].split(" ")[0]
if service not in ("git-upload-pack", "git-receive-pack"):
    sys.exit(254)
if args[-2:] != ["git@github.com", service + " '" + os.environ["FAKE_SSH_EXPECTED"] + ".git'"]:
    sys.exit(254)
if service == "git-receive-pack" and os.environ["FAKE_SSH_RACE"]:
    race = ["git", "-C", repository, "update-ref", "refs/heads/main", os.environ["FAKE_SSH_RACE"]]
    subprocess.run(race, check=True)
os.execvp("git", ["git", service.removeprefix("git-"), repository])
"""
# Records the limit of each call and ends it, with everything it started, only once the fake ssh says that it hangs: no
# test waits for a limit, and a slow machine never reaches one.
FAKE_TIMEOUT = """\
import os, signal, subprocess, sys, time
kill_after, seconds, *command = sys.argv[1:]
with open(os.environ["FAKE_TIMEOUT_RECORD"], "a") as handle:
    handle.write(kill_after + " " + seconds + "\\n")
hangs = os.environ["FAKE_HANGS"]
process = subprocess.Popen(command, start_new_session=True)
while process.poll() is None and not os.path.exists(hangs):
    time.sleep(0.01)
if os.path.exists(hangs):
    os.killpg(process.pid, signal.SIGKILL)
    process.wait()
    os.remove(hangs)
    sys.exit(124)
sys.exit(process.returncode)
"""
# Records each wait. After the FAKE_ARRIVAL_WAITS-th one main holds FAKE_ARRIVAL, as when Settings moved it meanwhile.
FAKE_SLEEP = """\
#!/bin/sh
echo "$@" >> "$FAKE_SLEEP_RECORD"
if [ "$(($(wc -l < "$FAKE_SLEEP_RECORD")))" = "$FAKE_ARRIVAL_WAITS" ]; then
  git -C "$FAKE_SSH_REPOSITORY" update-ref refs/heads/main "$FAKE_ARRIVAL"
fi
"""


def checkout_script():
    steps = workflow_data(ACTION)["runs"]["steps"]
    return next(step["run"] for step in steps if "run" in step)


def base_environment():
    """This process's environment without Git's GIT_CONFIG_* settings: a machine may use them to rewrite GitHub's
    addresses, and then a push below would pass the fake ssh by and reach the real repository."""
    return {name: value for name, value in os.environ.items() if not name.startswith("GIT_CONFIG")}


def git_environment():
    return {
        **base_environment(),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_AUTHOR_NAME": "Synthetic",
        "GIT_COMMITTER_NAME": "Synthetic",
        "GIT_AUTHOR_EMAIL": "synthetic@example.invalid",
        "GIT_COMMITTER_EMAIL": "synthetic@example.invalid",
    }


def git(cwd, *args):
    return subprocess.run(
        ["git", *args], cwd=cwd, env=git_environment(), capture_output=True, text=True, check=True
    ).stdout.strip()


def run_checkout(
    workspace,
    temporary,
    repository,
    *,
    revision,
    path,
    history,
    branch="any",
    key="synthetic-read-only-key\n",
    failures=(),
    race="",
    arrival=(0, ""),
):
    """Run the action's own step against a local repository behind recording stand-ins for ssh, timeout and sleep."""
    tools = Path(temporary) / "fake-ssh"
    tools.mkdir(exist_ok=True)
    (tools / "ssh.py").write_text(FAKE_SSH)
    ssh = tools / "ssh"
    ssh.write_text('#!/bin/sh\nexec "$FAKE_SSH_PYTHON" "$FAKE_SSH_PROGRAM" "$@"\n')
    ssh.chmod(0o755)
    (tools / "timeout.py").write_text(FAKE_TIMEOUT)
    timeout = tools / "timeout"
    timeout.write_text('#!/bin/sh\nexec "$FAKE_SSH_PYTHON" "$FAKE_TIMEOUT_PROGRAM" "$@"\n')
    timeout.chmod(0o755)
    sleep = tools / "sleep"
    sleep.write_text(FAKE_SLEEP)
    sleep.chmod(0o755)
    runner_temp = Path(temporary) / "runner-temp"
    runner_temp.mkdir(exist_ok=True)
    record = Path(temporary) / "ssh-record.jsonl"
    record.unlink(missing_ok=True)
    sleeps(temporary).unlink(missing_ok=True)
    limits = Path(temporary) / "timeout-record.txt"
    limits.unlink(missing_ok=True)
    waits, arrives = arrival
    result = subprocess.run(
        ["bash", "-e", "-c", checkout_script()],
        cwd=workspace,
        env={
            **base_environment(),
            # Should an address be rewritten all the same, Git refuses any transport but the fake ssh.
            "GIT_ALLOW_PROTOCOL": "ssh",
            "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
            "RUNNER_TEMP": str(runner_temp),
            "PRIVATE_CHECKOUT_REVISION": revision,
            "PRIVATE_CHECKOUT_PATH": path,
            "PRIVATE_CHECKOUT_KEY": key,
            "PRIVATE_CHECKOUT_HISTORY": history,
            "PRIVATE_CHECKOUT_BRANCH": branch,
            "FAKE_SSH_PYTHON": sys.executable,
            "FAKE_SSH_PROGRAM": str(tools / "ssh.py"),
            "FAKE_SSH_RECORD": str(record),
            "FAKE_SSH_REPOSITORY": str(repository),
            "FAKE_SSH_EXPECTED": REPOSITORY,
            "FAKE_SSH_FAILURES": json.dumps(list(failures)),
            "FAKE_SSH_RACE": race,
            "FAKE_SLEEP_RECORD": str(sleeps(temporary)),
            "FAKE_ARRIVAL_WAITS": str(waits),
            "FAKE_ARRIVAL": arrives,
            "FAKE_TIMEOUT_PROGRAM": str(tools / "timeout.py"),
            "FAKE_TIMEOUT_RECORD": str(limits),
            "FAKE_HANGS": str(Path(temporary) / "hangs"),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    calls = [json.loads(line) for line in record.read_text().splitlines()] if record.exists() else []
    # Whatever a checkout does, each of its connections has the limit.
    limited = limits.read_text().splitlines() if limits.exists() else []
    if limited != ["--kill-after=10 60"] * len(calls):
        raise AssertionError(f"{len(calls)} connections, limits {limited}")
    return result, calls, runner_temp


def sleeps(temporary):
    return Path(temporary) / "sleep-record.txt"


def slept(temporary):
    path = sleeps(temporary)
    return [int(line) for line in path.read_text().split()] if path.exists() else []


def synthetic_repository(directory):
    """Three commits whose subjects stand for private branch and application names."""
    source = Path(directory) / "source"
    source.mkdir()
    git(source, "init", "--quiet", "-b", "synthetic-private-branch")
    commits = []
    for index in range(3):
        (source / "file.txt").write_text(str(index))
        git(source, "add", "file.txt")
        git(source, "commit", "--quiet", "-m", f"Merge synthetic-private-branch {index}")
        commits.append(git(source, "rev-parse", "HEAD"))
    return source, commits


def commit_on(source, parent, name, text):
    """A commit on `parent` that writes one file."""
    git(source, "checkout", "--quiet", "--detach", parent)
    (source / name).write_text(text)
    git(source, "add", name)
    git(source, "commit", "--quiet", "-m", "synthetic-private-subject")
    return git(source, "rev-parse", "HEAD")


class PrivateCheckout(unittest.TestCase):
    def test_pin_only_changes_still_apply_the_policy_through_settings(self):
        flow = workflow_data(ROOT / ".github/workflows/settings.yml")
        self.assertIn("private", flow["on"]["push"]["paths"])
        home = flow["jobs"]["home"]
        self.assertEqual(home["if"], "github.ref == 'refs/heads/main'")
        step = next(step for step in home["steps"] if "push-settings.ts --policy" in step.get("run", ""))
        self.assertNotIn("if", step)
        self.assertIn("private/ops/generate.py generate", step["run"])
        self.assertIn("steps.pin.outputs.revision", step["env"]["PRIVATE_REVISION"])
        self.assertIn("--revision", step["run"])

    def test_every_private_fetch_uses_the_quiet_action(self):
        sources = sorted((ROOT / ".github/workflows").glob("*.yml")) + sorted(
            (ROOT / ".github/actions").glob("*/action.yml")
        )
        callers = []
        for path in sources:
            if path == ACTION:
                continue
            text = path.read_text()
            # actions/checkout prints the fetched commit's subject; no workflow may fetch the private repository with
            # it, by name or through the public repository's submodule.
            self.assertNotIn(REPOSITORY, text, path)
            document = workflow_data(path)
            jobs = document.get("jobs", {}).values() if "jobs" in document else [document["runs"]]
            for job in jobs:
                for step in job.get("steps", []):
                    if step.get("uses") == "./.github/actions/private-checkout":
                        callers.append((path.name, step["with"]))
                    if step.get("uses", "").startswith("actions/checkout@"):
                        self.assertEqual(step.get("with", {}).get("submodules", "false"), "false", path)
                    self.assertNotRegex(step.get("run", ""), r"submodule\s+update|(?<!no-)recurse-submodules", path)
        self.assertEqual(
            sorted(name for name, _ in callers),
            [
                "action.yml",
                "private-admin.yml",
                "private-check.yml",
                "private-check.yml",
                "private-check.yml",
                "private-release.yml",
                "settings.yml",
            ],
        )
        for name, values in callers:
            with self.subTest(caller=name, path=values["path"]):
                self.assertEqual(set(values), {"revision", "path", "ssh-key", "history", "branch"})
                self.assertIn(values["history"], {"commit", "ancestry"})
                # Production callers (the private release, the administration workflow and the Home registration the
                # release feeds) take only commits already on the private main branch, and so does the plan of a caller
                # that asks for it (the Private lane's, a rehearsal's included). Settings alone moves that branch to the
                # commit first, after the merge. CI's private check, which saves nothing production reads, takes the
                # pinned commit wherever it is, and the baseline is a commit the parent's main has already pinned.
                if name == "settings.yml":
                    expected = "advance"
                elif name != "private-check.yml":
                    expected = "main"
                elif values["path"] == "private" and values["history"] == "ancestry":
                    expected = "${{ inputs.require_on_main && 'main' || 'any' }}"
                else:
                    self.assertIn(values["path"], {"private", ".private-baseline"})
                    expected = "any"
                self.assertEqual(values["branch"], expected)
                # Nothing calls the administration workflow or Settings, so each reads its secret itself; only Settings,
                # which moves the private main, takes the key that may write.
                own = {
                    "private-admin.yml": {"${{ secrets.TODOFY_PRIVATE_SSH_KEY }}"},
                    "settings.yml": {"${{ secrets.TODOFY_PRIVATE_LEDGER_KEY }}"},
                }
                passed = {"${{ secrets.private_ssh_key }}", "${{ inputs.private-ssh-key }}"}
                self.assertIn(values["ssh-key"], own.get(name, passed))
        self.assertIn("git@github.com:" + REPOSITORY + ".git", ACTION.read_text())

    def test_the_plan_takes_only_main_commits_when_its_caller_requires_it(self):
        """The private check's plan job checks out the pinned commit's ancestry; a run whose caller sets
        require_on_main (the Private lane's plan) takes it only from the private main. The input defaults to off, so
        CI's own check, on a branch and on main, takes any pushed commit."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        declared = workflow["on"]["workflow_call"]["inputs"]["require_on_main"]
        self.assertEqual(declared, {"type": "boolean", "required": "false", "default": "false"})
        step = next(
            step
            for step in workflow["jobs"]["plan"]["steps"]
            if step.get("uses") == "./.github/actions/private-checkout" and step["with"]["path"] == "private"
        )
        expression = step["with"]["branch"]
        for required, expected in ((False, "any"), (True, "main")):
            with self.subTest(require_on_main=required):
                self.assertEqual(evaluate(expression, {"inputs.require_on_main": required}), expected)

    def test_known_hosts_are_githubs_published_keys(self):
        lines = [line.strip() for line in checkout_script().splitlines() if line.strip().startswith("github.com ")]
        self.assertEqual([line.split()[1] for line in lines], ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"])
        fingerprints = {
            base64.b64encode(hashlib.sha256(base64.b64decode(line.split()[2])).digest()).decode().rstrip("=")
            for line in lines
        }
        self.assertEqual(fingerprints, GITHUB_FINGERPRINTS)

    def test_fetches_the_pinned_commit_silently_and_keeps_no_credential(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            (workspace / "private").mkdir(parents=True)
            for history, path, shallow in (("commit", "private", "true"), ("ancestry", "./.private-baseline", "false")):
                with self.subTest(history=history):
                    result, calls, runner_temp = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=commits[1],
                        path=path,
                        history=history,
                        key="-----SYNTHETIC KEY-----\r\nbody\r\n\n\n",
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, ""))
                    destination = workspace / path
                    self.assertEqual(git(destination, "rev-parse", "HEAD"), commits[1])
                    self.assertEqual(git(destination, "rev-parse", "--is-shallow-repository"), shallow)
                    present = subprocess.run(
                        ["git", "cat-file", "-e", commits[0] + "^{commit}"],
                        cwd=destination,
                        env=git_environment(),
                        capture_output=True,
                        check=False,
                    )
                    self.assertEqual(present.returncode == 0, history == "ancestry")
                    self.assertEqual(git(destination, "for-each-ref"), "")
                    local = git(destination, "config", "--local", "--list")
                    self.assertNotRegex(local, r"(?im)^(remote|url|core\.sshcommand|http)\.")
                    self.assertFalse((destination / ".git/FETCH_HEAD").exists())
                    self.assertEqual(len(calls), 1)
                    call = calls[0]
                    self.assertEqual(call["key"], "-----SYNTHETIC KEY-----\nbody\n")
                    self.assertEqual(call["key_mode"], 0o600)
                    self.assertFalse(call["key_inherited"])
                    self.assertTrue(call["key_path"].startswith(str(runner_temp)))
                    self.assertFalse(Path(call["key_path"]).exists())
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )
                    self.assertEqual(slept(directory), [])
                    arguments = " ".join(call["args"])
                    for option in (
                        "-F /dev/null",
                        "-o IdentitiesOnly=yes",
                        "-o IdentityAgent=none",
                        "-o BatchMode=yes",
                        "-o StrictHostKeyChecking=yes",
                        "-o GlobalKnownHostsFile=/dev/null",
                    ):
                        self.assertIn(option, arguments)
                    self.assertEqual(
                        [line.split()[:2] for line in call["known_hosts"].splitlines()],
                        [
                            ["github.com", "ssh-ed25519"],
                            ["github.com", "ecdsa-sha2-nistp256"],
                            ["github.com", "ssh-rsa"],
                        ],
                    )

    def test_failures_print_only_a_fixed_code_and_remove_the_key(self):
        transient = "fatal: synthetic-private-subject"
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            cases = (
                # A cause a retry may change is retried twice, 10-20 seconds apart, like actions/checkout.
                (commits[2], [transient] * 3, "PRIVATE_CHECKOUT_FAILED", 3),
                (commits[2], ["git@github.com: Permission denied (publickey)."], "PRIVATE_CHECKOUT_AUTH_FAILED", 1),
                (
                    commits[2],
                    [
                        (
                            "No ED25519 host key is known for github.com and you have requested strict checking.\n"
                            "Host key verification failed."
                        )
                    ],
                    "PRIVATE_CHECKOUT_HOST_KEY_FAILED",
                    1,
                ),
                ("f" * 40, [], "PRIVATE_CHECKOUT_REVISION_MISSING", 1),
            )
            for revision, failures, code, attempts in cases:
                with self.subTest(code=code):
                    path = "failed-" + code.lower()
                    result, calls, runner_temp = run_checkout(
                        workspace, directory, source, revision=revision, path=path, history="commit", failures=failures
                    )
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout + result.stderr, f"::error::{code}\n")
                    self.assertEqual(len(calls), attempts)
                    delays = slept(directory)
                    self.assertEqual(len(delays), attempts - 1)
                    self.assertTrue(all(10 <= delay <= 20 for delay in delays), delays)
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )

    def test_a_transient_fetch_failure_is_retried(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            result, calls, _ = run_checkout(
                workspace,
                directory,
                source,
                revision=commits[2],
                path="private",
                history="commit",
                failures=["kex_exchange_identification: Connection closed by remote host"],
            )
            self.assertEqual((result.returncode, result.stdout + result.stderr), (0, ""))
            self.assertEqual((len(calls), len(slept(directory))), (2, 1))
            self.assertEqual(git(workspace / "private", "rev-parse", "HEAD"), commits[2])

    def test_a_connection_that_hangs_is_ended_and_retried(self):
        """On 2026-12-27 one connection of Settings hung until the job's five minutes were over: the private main stayed
        behind the pin, the Private lane refused the pinned commit and Home reported the reconcile after it."""
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            advanced = "::notice::PRIVATE_MAIN_ADVANCED\n"
            # The calls of an advance: main, the pinned commit, the push, main again, and the checkout's own fetch.
            for index, hanging in enumerate(([HANG], [None, HANG], [None, None, HANG], [None] * 3 + [HANG])):
                with self.subTest(hanging=index):
                    git(source, "update-ref", "refs/heads/main", commits[0])
                    result, calls, _ = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=commits[2],
                        path=f"hung-{index}",
                        history="commit",
                        branch="advance",
                        failures=hanging,
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, advanced))
                    self.assertEqual(git(source, "rev-parse", "main"), commits[2])
                    self.assertEqual(git(workspace / f"hung-{index}", "rev-parse", "HEAD"), commits[2])
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
            result, calls, _ = run_checkout(
                workspace, directory, source, revision=commits[2], path="gone", history="commit", failures=[HANG] * 3
            )
            self.assertEqual((result.returncode, result.stdout), (1, "::error::PRIVATE_CHECKOUT_FAILED\n"))
            self.assertEqual(len(calls), 3)

    def test_a_production_checkout_waits_for_settings_to_move_the_private_main(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            for waits in (1, 12):
                with self.subTest(waits=waits):
                    git(source, "update-ref", "refs/heads/main", commits[0])
                    result, calls, _ = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=commits[1],
                        path=f"waited-{waits}",
                        history="ancestry",
                        branch="main",
                        arrival=(waits, commits[2]),
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, ""))
                    self.assertEqual(slept(directory), [15] * waits)
                    # Main, main again after each wait, and the pinned commit.
                    self.assertEqual(len(calls), waits + 2)
                    self.assertEqual(git(workspace / f"waited-{waits}", "rev-parse", "HEAD"), commits[1])

    def test_invalid_inputs_are_refused_before_any_fetch(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            (workspace / "occupied").mkdir(parents=True)
            (workspace / "occupied/file").write_text("existing")
            (workspace / "file").write_text("existing")
            valid = {"revision": commits[0], "path": "private", "history": "commit", "branch": "main"}
            for change in (
                {"revision": commits[0][:12]},
                {"revision": "HEAD"},
                {"revision": commits[0].upper()},
                {"history": "full"},
                {"branch": ""},
                {"branch": "release"},
                {"path": ""},
                {"path": "/private"},
                {"path": "../private"},
                {"path": "a/../../private"},
                {"path": "occupied"},
                {"path": "file"},
            ):
                with self.subTest(change=change):
                    result, calls, _ = run_checkout(workspace, directory, source, **{**valid, **change})
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout + result.stderr, "::error::PRIVATE_CHECKOUT_INPUT_INVALID\n")
                    self.assertEqual(calls, [])
            result, calls, _ = run_checkout(workspace, directory, source, key="", **valid)
            self.assertEqual(result.stdout + result.stderr, "::error::PRIVATE_CHECKOUT_INPUT_INVALID\n")
            self.assertEqual(calls, [])
            self.assertFalse((workspace / "private").exists())

    def test_production_checkouts_take_only_commits_on_the_private_main_branch(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            # main holds the first two commits; the third exists only on another branch.
            git(source, "branch", "main", commits[1])
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            for revision, history in ((commits[1], "commit"), (commits[0], "ancestry")):
                with self.subTest(revision=revision):
                    path = "on-main-" + history
                    result, calls, runner_temp = run_checkout(
                        workspace, directory, source, revision=revision, path=path, history=history, branch="main"
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, ""))
                    # One fetch of main's history into the step's scratch repository, one of the pinned commit.
                    self.assertEqual(len(calls), 2)
                    destination = workspace / path
                    self.assertEqual(git(destination, "rev-parse", "HEAD"), revision)
                    self.assertEqual(
                        git(destination, "rev-parse", "--is-shallow-repository"),
                        "true" if history == "commit" else "false",
                    )
                    self.assertEqual(git(destination, "for-each-ref"), "")
                    self.assertFalse((destination / ".git/FETCH_HEAD").exists())
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )
            with self.subTest(case="main fetch retried"):
                # A transient failure of the first main fetch is retried like any fetch: main's history arrives on the
                # second attempt, then the pinned commit, and the log stays empty.
                result, calls, runner_temp = run_checkout(
                    workspace,
                    directory,
                    source,
                    revision=commits[1],
                    path="main-retried",
                    history="commit",
                    branch="main",
                    failures=["kex_exchange_identification: Connection closed by remote host"],
                )
                self.assertEqual((result.returncode, result.stdout + result.stderr), (0, ""))
                self.assertEqual((len(calls), len(slept(directory))), (3, 1))
                self.assertEqual(git(workspace / "main-retried", "rev-parse", "HEAD"), commits[1])
                self.assertEqual(
                    [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                )
            with self.subTest(case="any fetches no main history"):
                # 'any' fetches no main history: one fetch, even of a commit that is not on main.
                result, calls, _ = run_checkout(
                    workspace, directory, source, revision=commits[2], path="off-main", history="commit", branch="any"
                )
                self.assertEqual((result.returncode, result.stdout + result.stderr, len(calls)), (0, "", 1))
                self.assertEqual(git(workspace / "off-main", "rev-parse", "HEAD"), commits[2])
            cases = (
                # A commit on another branch, and one the repository does not have, are refused before any checkout,
                # after main was read again twelve times without it.
                (commits[2], [], "PRIVATE_CHECKOUT_NOT_ON_MAIN", 13, "commit"),
                (commits[2], [], "PRIVATE_CHECKOUT_NOT_ON_MAIN", 13, "ancestry"),
                ("f" * 40, [], "PRIVATE_CHECKOUT_NOT_ON_MAIN", 13, "commit"),
                # The main-branch fetch reports the same fixed causes as the commit fetch.
                (
                    commits[1],
                    ["git@github.com: Permission denied (publickey)."],
                    "PRIVATE_CHECKOUT_AUTH_FAILED",
                    1,
                    "commit",
                ),
            )
            for index, (revision, failures, code, attempts, history) in enumerate(cases):
                with self.subTest(code=code, revision=revision, history=history):
                    path = f"refused-{index}"
                    result, calls, runner_temp = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=revision,
                        path=path,
                        history=history,
                        branch="main",
                        failures=failures,
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (1, f"::error::{code}\n"))
                    self.assertEqual(len(calls), attempts)
                    self.assertEqual(slept(directory), [15] * (attempts - 1))
                    self.assertFalse((workspace / path).exists())
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )

    def test_advance_moves_the_private_main_to_hold_the_commit_without_dropping_its_own(self):
        """Settings moves the private main itself: to the pinned commit, or to a merge when main has commits of its own,
        those that arrived just before the push included."""
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            own = commit_on(source, commits[0], "own.txt", "own")
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            cases = (
                # Main before, the pinned commit, where main moves to meanwhile, how often the step pushes, and the
                # parents of the merge it pushes, if any.
                ("already there", commits[2], commits[1], "", 0, []),
                ("forward", commits[0], commits[2], "", 1, []),
                ("diverged", own, commits[2], "", 1, [own, commits[2]]),
                ("lost race", commits[0], commits[2], own, 2, [own, commits[2]]),
            )
            for index, (case, before, revision, race, pushes, parents) in enumerate(cases):
                with self.subTest(case=case):
                    git(source, "update-ref", "refs/heads/main", before)
                    result, calls, runner_temp = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=revision,
                        path=f"advanced-{index}",
                        history="commit",
                        branch="advance",
                        race=race,
                    )
                    notice = "::notice::PRIVATE_MAIN_ADVANCED\n" if pushes else ""
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, notice))
                    self.assertEqual(sum("git-receive-pack" in call["args"][-1] for call in calls), pushes)
                    self.assertEqual(git(workspace / f"advanced-{index}", "rev-parse", "HEAD"), revision)
                    if parents:
                        self.assertEqual(git(source, "show", "-s", "--format=%P", "main").split(), parents)
                        files = {name: git(source, "show", f"main:{name}") for name in ("file.txt", "own.txt")}
                        self.assertEqual(files, {"file.txt": "2", "own.txt": "own"})
                        self.assertEqual(
                            git(source, "show", "-s", "--format=%an|%cn|%s", "main"),
                            "github-actions[bot]|github-actions[bot]|Merge the commit that the public main pins",
                        )
                    else:
                        self.assertEqual(git(source, "rev-parse", "main"), revision if pushes else before)
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )

    def test_an_advance_that_cannot_land_leaves_the_private_main_as_it_was(self):
        with tempfile.TemporaryDirectory() as directory:
            source, commits = synthetic_repository(directory)
            clash = commit_on(source, commits[0], "file.txt", "clash")
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            read_only = "ERROR: The key you are authenticating with has been marked as read only."
            denied = "git@github.com: Permission denied (publickey)."
            cases = (
                (clash, commits[2], [], "PRIVATE_MAIN_CONFLICT", 0),
                # The two fetches before the first push succeed, and so does the one after each refused push.
                (commits[0], commits[2], [None, None, *[read_only, None] * 3], "PRIVATE_MAIN_PUSH_FAILED", 3),
                (commits[0], commits[2], [None, None, denied], "PRIVATE_CHECKOUT_AUTH_FAILED", 1),
                (commits[0], "f" * 40, [], "PRIVATE_CHECKOUT_REVISION_MISSING", 0),
            )
            for before, revision, failures, code, pushes in cases:
                with self.subTest(code=code):
                    git(source, "update-ref", "refs/heads/main", before)
                    result, calls, runner_temp = run_checkout(
                        workspace,
                        directory,
                        source,
                        revision=revision,
                        path="private",
                        history="commit",
                        branch="advance",
                        failures=failures,
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (1, f"::error::{code}\n"))
                    self.assertEqual(sum("git-receive-pack" in call["args"][-1] for call in calls), pushes)
                    self.assertEqual(git(source, "rev-parse", "main"), before)
                    self.assertFalse((workspace / "private").exists())
                    self.assertFalse(any(Path(call["key_path"]).exists() for call in calls))
                    self.assertEqual(
                        [path.name for path in runner_temp.iterdir() if path.name.startswith("private-checkout")], []
                    )

    def test_a_machines_address_rewrite_does_not_carry_these_tests_past_the_fake_ssh(self):
        rewrite = {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "url.file:///nonexistent/.insteadOf",
            "GIT_CONFIG_VALUE_0": "git@github.com:",
        }
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, rewrite):
            source, commits = synthetic_repository(directory)
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            result, calls, _ = run_checkout(
                workspace, directory, source, revision=commits[2], path="private", history="commit"
            )
            self.assertEqual((result.returncode, result.stdout + result.stderr, len(calls)), (0, "", 1))

    def test_the_key_is_only_tested_and_written_to_its_file_without_tracing(self):
        script = checkout_script()
        self.assertNotRegex(script, r"set -[a-z]*x")
        self.assertEqual(
            re.findall(r"^.*PRIVATE_CHECKOUT_KEY.*$", script, re.MULTILINE),
            [
                '[ -n "$PRIVATE_CHECKOUT_KEY" ] || refuse PRIVATE_CHECKOUT_INPUT_INVALID',
                (
                    "(umask 077 && printf '%s\\n' \"$(printf '%s' \"$PRIVATE_CHECKOUT_KEY\" | tr -d '\\r')\""
                    ' > "$credentials/key")'
                ),
                # Git, ssh and upload-pack do not inherit the key.
                "unset PRIVATE_CHECKOUT_KEY",
            ],
        )

    def test_private_check_fix_gate_cli_stays_backward_compatible_with_base_pin(self):
        """G6: private-check.yml executes `.private-baseline/ops/fix_gate.py` from main's pinned revision; new optional
        configuration must be passed via `env:`, never by adding CLI flags that older pinned scripts reject."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        step = next(
            entry
            for entry in workflow["jobs"]["plan"]["steps"]
            if entry.get("name") == "Check a fix run's change against the guarded paths and its size bounds"
        )
        invocations = [
            line.strip()
            for line in step["run"].splitlines()
            if "ops/fix_gate.py" in line and line.strip().startswith("python3 ")
        ]
        self.assertEqual(
            invocations,
            ['python3 "$gate/ops/fix_gate.py" --parent . --base "$BASE_SHA" --branch "$BRANCH"'],
            "private-check.yml must keep the fix_gate.py CLI arguments fixed for older .private-baseline pins; "
            "pass new optional configuration through the step's `env:` block instead.",
        )


if __name__ == "__main__":
    unittest.main()
