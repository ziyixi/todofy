"""What releasing an application's Workers takes, read from the application's own files in a source checkout.

The shared release (release.py, which .github/workflows/worker-release.yml runs) has no code or step for one
application. For each `[[workers]]` row of `<app>/app.toml` it reads:

- `<directory>/wrangler.toml`: the Worker's name, whether it has D1 and static assets, its public `[vars]` and the
  Workers it binds. A Worker's code is in `worker/`, its wrapper in `deploy/deploy-vars.mjs` and its built files in
  `.compiled/`, all beside that file;
- the wrapper's `// deploy-vars-inputs secrets:` lines and `tools/cloud-config/secrets/<worker>.json`: which GitHub
  secrets the wrapper builds the Worker's secrets file from (`secret_inputs`);
- the row's optional `[workers.release]`, for what no other file says:

      [workers.release]
      # What Access must answer with its login page; the default is `/` for a Worker whose whole host it guards.
      access_paths = ["/_", "/_/"]
      # Hostnames this release may detach from the Worker, or take from another Worker, route or DNS record
      # (tools/cf-guard/README.md). They stay harmless once the change is live; remove them with the next change.
      remove_hosts = ["old.example.com"]
      take_hosts = ["worker:moved.example.com"]

An application's own check of its public address after a release is the script `deploy/check.sh` or `deploy/check.mjs`
beside wrangler.toml, if there is one: it runs in that directory with the Worker's `[vars]` as its environment and no
secret.

catalog.py checks the table (`release_table`) and generates which secrets the workflows pass (`secret_inputs`).
Python 3.11+, standard library only.
"""

from __future__ import annotations

import graphlib
import json
import re
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

WRAPPER = "deploy/deploy-vars.mjs"
CHECKS = ("deploy/check.sh", "deploy/check.mjs")
RELEASE_FIELDS = frozenset({"access_paths", "remove_hosts", "take_hosts"})
WORKER = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
PATH = re.compile(r"(?:/[A-Za-z0-9_.~-]+)*/?")
HOST = re.compile(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\*)?")
TAKEN = re.compile(rf"(?:worker|route|dns):{HOST.pattern}")
INPUTS = re.compile(r"^// deploy-vars-inputs (\w+): (.+)$", re.MULTILINE)
# The owner's identity: an application with no GitHub secret of its own for it has the owner of Home.
OWNER_INPUT = re.compile(r"[A-Z][A-Z0-9_]*_(ACCESS_OWNER(?:_ALIASES)?)")
OWNER_OF = "DASHBOARD_"


class UnitError(ValueError):
    """A safe diagnostic: it names an application and a field, never a value."""


@dataclass(frozen=True)
class Worker:
    """One Worker of a release unit."""

    name: str
    # Beside the root of the source: the directory of its wrangler.toml ("links", "todofy/gateway").
    directory: str
    config: dict
    # The wrapper's secret inputs, each with the GitHub secret it gets.
    inputs: Mapping[str, str]
    access_paths: tuple[str, ...] = ()
    check: str | None = None
    remove_hosts: tuple[str, ...] = ()
    take_hosts: tuple[str, ...] = ()
    variables: Mapping[str, str] = field(default_factory=dict)

    @property
    def d1(self) -> str | None:
        """The binding of its D1 database, whose migrations the release applies first."""
        databases = self.config.get("d1_databases") or []
        return databases[0]["binding"] if databases else None

    @property
    def assets(self) -> bool:
        return "assets" in self.config

    @property
    def host(self) -> str:
        """Its public host; none for a Worker that others only call through a binding."""
        return self.variables.get("PUBLIC_HOST", "")


def wrapper_inputs(text: str) -> dict[str, list[str]]:
    """A wrapper's `// deploy-vars-inputs <mode>: NAMES` lines, by mode."""
    found: dict[str, list[str]] = {}
    for mode, names in INPUTS.findall(text):
        found.setdefault(mode, []).extend(names.split())
    return found


def github_secret_names(root: Path) -> frozenset[str]:
    """Every GitHub secret of the repository."""
    return frozenset(read(root / "config/github-secrets.toml")["secrets"])


def secret_inputs(root: Path, directory: str, worker: str) -> dict[str, str]:
    """The inputs a Worker's wrapper builds its secrets file from, each with the GitHub secret that holds it.

    An input is the GitHub secret of the same name (config/github-secrets.toml); the owner's address and aliases of an
    application without its own are Home's. The Worker's secrets map (`<WORKER>_WORKER_SECRETS`, or the one its identity
    comes from) is an input too when there is one.
    """
    wrapper = root / directory / WRAPPER
    github = github_secret_names(root)
    names = wrapper_inputs(wrapper.read_text()).get("secrets", [])
    spec = json.loads((root / f"tools/cloud-config/secrets/{worker}.json").read_text())
    if spec["required"] or spec["github_secret"] in github:
        names.append(spec["github_secret"])
    found: dict[str, str] = {}
    for name in names:
        owner = OWNER_INPUT.fullmatch(name)
        if name in github:
            found[name] = name
        elif owner:
            found[name] = OWNER_OF + owner[1]
        else:
            raise UnitError(f"{directory}: no GitHub secret holds the input {name} (config/github-secrets.toml)")
    return found


def release_table(app: str, row: dict, manifest: dict, config: dict) -> dict:
    """A `[[workers]]` row's `[workers.release]`, checked, with the default of what it leaves out."""
    table = row.get("release", {})
    where = f"{app}.worker release"
    if not isinstance(table, dict) or not set(table) <= RELEASE_FIELDS:
        raise UnitError(where)
    for name, pattern in (("access_paths", PATH), ("remove_hosts", HOST), ("take_hosts", TAKEN)):
        values = table.get(name, [])
        if (
            not isinstance(values, list)
            or len(values) != len(set(map(str, values)))
            or not all(isinstance(value, str) and value and pattern.fullmatch(value) for value in values)
        ):
            raise UnitError(f"{where} {name}")
    guarded = [
        path
        for rule in manifest.get("access", [])
        if rule.get("kind") == "owner" and rule.get("worker") == config["name"]
        for path in rule.get("paths", [])
    ]
    paths = table.get("access_paths")
    if paths is None:
        if guarded and "" not in guarded:
            raise UnitError(f"{where} access_paths: Access guards only a part of the host, so name what it must answer")
        paths = ["/"] if guarded else []
    elif paths and not guarded:
        raise UnitError(f"{where} access_paths: no [[access]] rule of kind owner guards this Worker")
    return {**table, "access_paths": paths}


def read(path: Path) -> dict:
    return tomllib.loads(path.read_text())


def workers(root: Path, app: str) -> list[Worker]:
    """The unit's Workers in the order they deploy: a Worker after those of the unit it binds, since the entrypoint or
    Durable Object class it calls must exist first."""
    manifest = read(root / app / "app.toml")
    found: dict[str, Worker] = {}
    for row in manifest["workers"]:
        path = PurePosixPath(row["config"])
        directory = path.parent.as_posix()
        config = read(root / path)
        name = config["name"]
        if not WORKER.fullmatch(name):
            raise UnitError(f"{app}.worker name")
        table = release_table(app, row, manifest, config)
        variables = {key: value for key, value in config.get("vars", {}).items() if isinstance(value, str)}
        found[name] = Worker(
            name=name,
            directory=directory,
            config=config,
            inputs=secret_inputs(root, directory, name),
            # Before "Infra apply" made the Access application and its audience was recorded, nothing can answer; the
            # Worker refuses every owner request until then.
            access_paths=tuple(table["access_paths"]) if variables.get("ACCESS_AUDIENCE") else (),
            check=next((check for check in CHECKS if (root / directory / check).is_file()), None),
            remove_hosts=tuple(table.get("remove_hosts", [])),
            take_hosts=tuple(table.get("take_hosts", [])),
            variables=variables,
        )
    graph = {name: bound(worker.config) & (found.keys() - {name}) for name, worker in found.items()}
    try:
        return [found[name] for name in graphlib.TopologicalSorter(graph).static_order()]
    except graphlib.CycleError:
        raise UnitError(f"{app}: its Workers bind each other") from None


def bound(config: dict) -> set[str]:
    """The Workers a configuration's service and Durable Object bindings name."""
    objects = config.get("durable_objects", {}).get("bindings", [])
    return {
        name
        for name in (
            *(binding.get("service") for binding in config.get("services", [])),
            *(binding.get("script_name") for binding in objects),
        )
        if name
    }


def github_secrets(root: Path, app: str) -> list[str]:
    """The GitHub secrets the unit's wrappers read."""
    return sorted({secret for worker in workers(root, app) for secret in worker.inputs.values()})
