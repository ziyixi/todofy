"""Release one application's checked Workers: the steps .github/workflows/worker-release.yml runs once the archive is in
place. There is one release for every application; what differs is read from its own files (release_unit.py).

    python3 tools/cloud-release/release.py plan|secrets|deploy|check --app <app> --source-root .release-source

plan     the environment's URL, its host and account, and the pnpm workspaces to install, as outputs (GITHUB_OUTPUT);
secrets  each Worker's wrapper writes `$RUNNER_TEMP/<worker>-secrets.json` from the GitHub secrets it names, all of them
         before the first change, so a missing or invalid value stops the release while production is as it was;
deploy   every Worker is validated (a dry run and tools/cf-guard) before the first one changes. Then each, a Worker
         after those it binds: apply its D1 migrations, note the version it serves for a rollback (worker_rollback.py),
         deploy, delete its retired secrets (control.RETIRED_SECRETS), and read back that production serves this
         source's build and no migration is pending;
check    Access answers every declared path with its login page, then the application's own deploy/check.sh or .mjs.

The scripts of the application, its wrapper and the Access probe are the selected source's. Each command gets only the
credentials it needs: a wrapper the secrets it names, wrangler and the guard the deploy token, a check none.
Wrangler's JSON answers name the token's account, so they are parsed and never printed. Python 3.11+.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import worker_rollback
from api import ReleaseError
from control import RETIRED_SECRETS
from release_unit import UnitError, Worker, github_secret_names, workers
from worker_release import verify_build

TOOLS = Path(__file__).resolve().parent
WRANGLER = ("npx", "--no-install", "wrangler")
CONFIG = "../wrangler.toml"
# `wrangler deploy` adds the settings of the wrapper: BUILD_SHA and the application's production switches.
WRAPPED = ("node", "../deploy/deploy-vars.mjs", "exec", "--", *WRANGLER)
TOKEN = "CLOUDFLARE_API_TOKEN"
SETTLED = "No migrations to apply"
PROBE = "tools/deploy-probes/access.sh"


def announce(worker: Worker, step: str) -> None:
    print(f"::group::{worker.name}: {step}", flush=True)


@dataclass(frozen=True)
class Release:
    """One unit's release from the checkout `root`, with the job's environment."""

    root: Path
    units: Sequence[Worker]
    environment: Mapping[str, str]

    @property
    def scratch(self) -> Path:
        return Path(self.environment["RUNNER_TEMP"])

    @property
    def public(self) -> dict[str, str]:
        """The job's environment without a secret."""
        secret = github_secret_names(self.root) | {TOKEN}
        return {name: value for name, value in self.environment.items() if name not in secret}

    @property
    def trusted(self) -> dict[str, str]:
        """The environment of what reads or changes production."""
        token = self.environment.get(TOKEN, "")
        if not token:
            raise ReleaseError(f"{TOKEN} is empty")
        return {**self.public, TOKEN: token}

    def code(self, worker: Worker) -> Path:
        return self.root / worker.directory / "worker"

    def secrets_file(self, worker: Worker) -> Path:
        return self.scratch / f"{worker.name}-secrets.json"

    # plan

    def outputs(self) -> dict[str, str]:
        packages = [json.loads((self.code(worker) / "package.json").read_text())["name"] for worker in self.units]
        host = next((worker.host for worker in self.units if worker.host), "")
        return {
            "url": host and f"https://{host}",
            "host": host,
            "account": self.units[0].config["account_id"],
            "filters": " ".join(f"{name}..." for name in packages),
        }

    # secrets

    def write_secrets(self) -> None:
        for worker in self.units:
            announce(worker, "Write the secrets file")
            given = {name: self.environment.get(secret, "") for name, secret in worker.inputs.items()}
            command = ["node", "../deploy/deploy-vars.mjs", "secrets", str(self.secrets_file(worker))]
            run(command, self.code(worker), {**self.public, **given})

    # deploy

    def deploy(self) -> None:
        trusted = self.trusted
        for worker in self.units:
            announce(worker, "Validate the bundle before changing production")
            run(self.deploy_command(worker, "--dry-run"), self.code(worker), self.public)
            announce(worker, "Check the hostnames against production")
            allowed = {
                "CF_GUARD_ALLOW_REMOVE": " ".join(worker.remove_hosts),
                "CF_GUARD_ALLOW_CONFLICT": " ".join(worker.take_hosts),
            }
            guard = ["node", "tools/cf-guard/cf-guard.mjs", "--config", f"{worker.directory}/wrangler.toml"]
            run(guard, self.root, {**trusted, **allowed})
        for worker in self.units:
            self.change(worker, trusted)

    def deploy_command(self, worker: Worker, *options: str) -> list[str]:
        bundle = self.root / worker.directory / ".compiled/worker/index.js"
        arguments = [str(bundle), "--no-bundle", *options, "--config", CONFIG]
        return [*WRAPPED, "deploy", *arguments, "--secrets-file", str(self.secrets_file(worker))]

    def change(self, worker: Worker, trusted: Mapping[str, str]) -> None:
        directory = self.code(worker)
        migrated = False
        if worker.d1:
            announce(worker, "Apply the D1 migrations")
            apply = [*WRANGLER, "d1", "migrations", "apply", worker.d1, "--remote", "--config", CONFIG]
            answer = output(apply, directory, trusted)
            print(answer, end="", flush=True)
            migrated = SETTLED not in answer
        # An application whose tables this release changed is fixed forward: its old code may not read the new schema.
        announce(worker, "Deploy")
        released = worker_rollback.Released(
            worker=worker.name,
            directory=f"{worker.directory}/worker",
            config=CONFIG,
            previous=worker_rollback.serving(directory, CONFIG),
            migrated=migrated,
        )
        print(worker_rollback.note(self.scratch / "released-workers.tsv", released), flush=True)
        # wrangler opens an asset upload session only once: the helper repeats only a deploy that ended there.
        again = ["bash", str(TOOLS / "assets-session-retry.sh")] if worker.assets else []
        run([*again, *self.deploy_command(worker)], directory, trusted)
        self.retire_secrets(worker, trusted)
        announce(worker, "Check that production runs this commit")
        self.read_back(worker, trusted)

    def retire_secrets(self, worker: Worker, trusted: Mapping[str, str]) -> None:
        """A deploy keeps the secrets it does not name, so the retired ones leave the Worker here, in one call that
        changes nothing once they are gone. Nothing reads them: a refused call leaves them for the next release."""
        names = RETIRED_SECRETS.get(worker.name, ())
        if not names:
            return
        announce(worker, "Delete the retired secrets")
        listing = self.scratch / f"{worker.name}-retired.json"
        listing.write_text(json.dumps(dict.fromkeys(names)))
        try:
            bulk = [*WRANGLER, "secret", "bulk", str(listing), "--config", CONFIG]
            output(bulk, self.code(worker), trusted, quiet=True)
        except ReleaseError:
            print(f"::warning::RETIRED_SECRETS_KEPT {worker.name}", flush=True)
        else:
            print(f"The Worker {worker.name} holds none of:", *names, flush=True)

    def read_back(self, worker: Worker, trusted: Mapping[str, str]) -> None:
        directory = self.code(worker)
        source = self.environment.get("BUILD_SOURCE_SHA") or self.environment.get("GITHUB_SHA", "")

        def ask(arguments: Sequence[str], *, capture: bool = False) -> str | None:
            return output(arguments, directory, trusted, quiet=capture)

        verify_build(ask, WRANGLER, CONFIG, source)
        print(f"The Worker {worker.name} serves one version at 100%, built from {source}.", flush=True)
        if worker.d1:
            pending = [*WRANGLER, "d1", "migrations", "list", worker.d1, "--remote", "--config", CONFIG]
            if SETTLED not in output(pending, directory, trusted, quiet=True):
                raise ReleaseError(f"{worker.name}: D1 migrations are still pending")
            print("No D1 migration is pending.", flush=True)

    # check

    def check(self) -> None:
        for worker in self.units:
            directory = self.root / worker.directory
            environment = {**self.public, **worker.variables}
            if worker.access_paths:
                announce(worker, "Check that Access answers unauthenticated requests")
                run(["bash", str(self.root / PROBE), *worker.access_paths], directory, environment)
            if worker.check:
                announce(worker, "Run the application's own check")
                program = "node" if worker.check.endswith(".mjs") else "bash"
                run([program, worker.check], directory, environment)


def run(command: Sequence[str], directory: Path, environment: Mapping[str, str]) -> None:
    """A command whose output is the job's log."""
    done = subprocess.run(command, cwd=directory, env=dict(environment), check=False)
    if done.returncode != 0:
        raise ReleaseError(f"exit code {done.returncode}")


def output(command: Sequence[str], directory: Path, environment: Mapping[str, str], *, quiet: bool = False) -> str:
    """A command's standard output; `quiet` for one whose diagnostics may name the token's account."""
    done = subprocess.run(
        command,
        cwd=directory,
        env=dict(environment),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL if quiet else None,
        text=True,
        check=False,
    )
    if done.returncode != 0:
        raise ReleaseError(f"exit code {done.returncode}")
    return done.stdout


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("step", choices=("plan", "secrets", "deploy", "check"))
    parser.add_argument("--app", required=True)
    parser.add_argument("--source-root", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        root = args.source_root.resolve()
        release = Release(root, workers(root, args.app), os.environ)
        if args.step == "plan":
            with Path(os.environ["GITHUB_OUTPUT"]).open("a") as file:
                file.writelines(f"{name}={value}\n" for name, value in release.outputs().items())
        elif args.step == "secrets":
            release.write_secrets()
        elif args.step == "deploy":
            release.deploy()
        else:
            release.check()
    except (ReleaseError, UnitError, worker_rollback.RollbackError) as error:
        print(f"::endgroup::\n::error::{args.app} {args.step}: {error}", flush=True)
        return 1
    print("::endgroup::", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
