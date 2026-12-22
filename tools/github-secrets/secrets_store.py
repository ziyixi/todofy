"""The GitHub Actions secrets' source in 1Password and their copies on GitHub (README.md).

config/github-secrets.toml names every secret, its scope and its 1Password item. This module reads that file and wraps
the two command-line tools: `op` (1Password) and `gh` (GitHub). Values move only through stdin and memory: never an
argument, a file or output. Errors are fixed codes that name no value.
"""

from __future__ import annotations

import datetime
import json
import os
import re
import subprocess
import tomllib
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MANIFEST = REPO / "config" / "github-secrets.toml"
# The sync's own 1Password token: a production secret on GitHub only, never an item (put.py root sets it).
ROOT = "OP_SERVICE_ACCOUNT_TOKEN"
ENVIRONMENT = "production"
SCOPES = ("production", "repository")
FIELD = "password"
# GitHub's limit for one secret.
MAX_VALUE = 48 * 1024
NAME = re.compile(r"[A-Z][A-Z0-9_]*")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
TIMEOUT = 60
# An `op` without a service account's token asks the owner's app, which waits for Touch ID: give them time to answer.
APPROVAL_TIMEOUT = 600
WORKFLOW = "secrets-sync.yml"
ADOPT_LIFETIME = "2h"

Run = Callable[..., subprocess.CompletedProcess]


class SecretsError(Exception):
    """A fixed error code; never a value."""


@dataclass(frozen=True)
class Manifest:
    vault: str
    tag: str
    prefix: str
    token_item: str
    secrets: Mapping[str, str]
    # Names a workflow reads that may hold no value: no item and no GitHub copy is fine.
    optional: frozenset[str]
    retired: frozenset[str]

    def title(self, name: str) -> str:
        return self.prefix + name


@dataclass(frozen=True)
class Item:
    id: str
    title: str
    vault_id: str
    # Changes whenever the item's value can have changed: its version and edit time.
    stamp: str


def load_manifest(path: Path = MANIFEST) -> Manifest:
    try:
        data = tomllib.loads(path.read_text())
        onepassword, secrets = data["onepassword"], data["secrets"]
        optional, retired = data["optional"]["names"], data["retired"]["names"]
        manifest = Manifest(
            vault=onepassword["vault"],
            tag=onepassword["tag"],
            prefix=onepassword["prefix"],
            token_item=onepassword["token_item"],
            secrets=dict(secrets),
            optional=frozenset(optional),
            retired=frozenset(retired),
        )
    except (OSError, ValueError, KeyError, TypeError):
        raise SecretsError("SECRETS_MANIFEST_INVALID") from None
    names = set(manifest.secrets) | set(manifest.retired)
    if (
        not all(isinstance(value, str) and value for value in (manifest.vault, manifest.tag, manifest.prefix))
        or manifest.token_item.startswith(manifest.prefix)
        or any(not isinstance(name, str) or NAME.fullmatch(name) is None for name in names)
        or any(name == ROOT or name.startswith("GITHUB_") for name in names)
        or set(manifest.secrets) & manifest.retired
        or not manifest.optional <= set(manifest.secrets)
        or any(scope not in SCOPES for scope in manifest.secrets.values())
    ):
        raise SecretsError("SECRETS_MANIFEST_INVALID")
    return manifest


def valid(value: str) -> str:
    """A value GitHub keeps as given: `gh secret set` drops trailing line breaks, so they are dropped here too."""
    value = value.rstrip("\r\n")
    if not value or len(value.encode()) > MAX_VALUE or "\x00" in value:
        raise SecretsError("SECRET_VALUE_INVALID")
    return value


def call(
    run: Run,
    argv: list[str],
    *,
    data: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: int = TIMEOUT,
) -> bytes:
    """Runs one command with its input on stdin and answers its stdout. A failure names the tool, never its output."""
    try:
        result = run(
            argv,
            input=None if data is None else data.encode(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=None if env is None else dict(env),
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise SecretsError(f"{argv[0].upper()}_UNAVAILABLE") from None
    if result.returncode != 0:
        raise SecretsError(f"{argv[0].upper()}_FAILED")
    return result.stdout


def without(environ: Mapping[str, str], *names: str) -> dict[str, str]:
    """The environment less the other tool's token: `op` never sees GitHub's, `gh` never sees 1Password's."""
    return {key: value for key, value in environ.items() if key not in names}


class OnePassword:
    """The vault through `op`: a service account's token in OP_SERVICE_ACCOUNT_TOKEN, or the owner's signed-in app."""

    def __init__(self, run: Run, manifest: Manifest, environ: Mapping[str, str] | None = None) -> None:
        self.run = run
        self.manifest = manifest
        self.env = without(os.environ if environ is None else environ, "GH_TOKEN", "GITHUB_TOKEN")
        self.timeout = TIMEOUT if self.env.get(ROOT) else APPROVAL_TIMEOUT

    def call(self, argv: list[str], data: str | None = None) -> bytes:
        return call(self.run, argv, data=data, env=self.env, timeout=self.timeout)

    def items(self) -> dict[str, list[Item]]:
        """The vault's tagged items by title (more than one under a title is the caller's error). Reads no value."""
        argv = ["op", "item", "list", "--vault", self.manifest.vault, "--tags", self.manifest.tag, "--format", "json"]
        try:
            listed = json.loads(self.call(argv) or b"[]")
        except ValueError:
            raise SecretsError("OP_ANSWER_INVALID") from None
        if not isinstance(listed, list):
            raise SecretsError("OP_ANSWER_INVALID")
        found: dict[str, list[Item]] = {}
        for entry in listed:
            if not isinstance(entry, dict) or not all(isinstance(entry.get(key), str) for key in ("id", "title")):
                raise SecretsError("OP_ANSWER_INVALID")
            vault = entry.get("vault")
            vault_id = str(vault.get("id", "")) if isinstance(vault, dict) else ""
            stamp = f"{entry.get('version', '')}@{entry.get('updated_at', '')}"
            item = Item(entry["id"], entry["title"], vault_id, stamp)
            found.setdefault(item.title, []).append(item)
        return found

    def read(self, item: Item) -> str:
        """One item's value into memory: by vault and item id, one request."""
        if not re.fullmatch(r"[a-z0-9]+", item.id) or not re.fullmatch(r"[a-z0-9]+", item.vault_id):
            raise SecretsError("OP_ANSWER_INVALID")
        reference = f"op://{item.vault_id}/{item.id}/{FIELD}"
        answer = self.call(["op", "read", "--no-newline", reference])
        return valid(answer.decode())

    def put(self, title: str, value: str, existing: Item | None) -> str:
        """Creates the item, or replaces the value of the one given, from a template on stdin."""
        template = json.dumps(
            {
                "title": title,
                "category": "PASSWORD",
                "tags": [self.manifest.tag],
                "fields": [
                    {"id": FIELD, "type": "CONCEALED", "purpose": "PASSWORD", "label": FIELD, "value": valid(value)}
                ],
            }
        )
        if existing is None:
            self.call(["op", "item", "create", "--vault", self.manifest.vault, "-"], template)
            return "created"
        argv = ["op", "item", "edit", existing.id, "--vault", self.manifest.vault]
        self.call(argv, template)
        return "replaced"


class GitHub:
    """This repository's Actions secrets through `gh`, with the token given (never the job's own)."""

    def __init__(self, run: Run, repository: str, token: str, environ: Mapping[str, str] | None = None) -> None:
        if REPOSITORY.fullmatch(repository) is None:
            raise SecretsError("GITHUB_REPOSITORY_INVALID")
        self.run = run
        self.repository = repository
        base = without(os.environ if environ is None else environ, ROOT, "GITHUB_TOKEN", "GH_TOKEN")
        self.env = base | ({"GH_TOKEN": token} if token else {})

    def _path(self, scope: str) -> str:
        root = "repos/" + self.repository
        return root + "/actions/secrets" if scope == "repository" else root + f"/environments/{ENVIRONMENT}/secrets"

    def secrets(self) -> dict[tuple[str, str], str]:
        """Every secret's (scope, name) and when GitHub last changed it. GitHub never answers a value."""
        found: dict[tuple[str, str], str] = {}
        for scope in SCOPES:
            for page in range(1, 11):
                answer = call(self.run, ["gh", "api", f"{self._path(scope)}?per_page=100&page={page}"], env=self.env)
                try:
                    listed = json.loads(answer)["secrets"]
                except (ValueError, KeyError, TypeError):
                    raise SecretsError("GITHUB_ANSWER_INVALID") from None
                for entry in listed:
                    if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
                        raise SecretsError("GITHUB_ANSWER_INVALID")
                    found[(scope, entry["name"])] = str(entry.get("updated_at", ""))
                if len(listed) < 100:
                    break
        return found

    def _scope(self, scope: str) -> list[str]:
        return ["--repo", self.repository] + (["--env", ENVIRONMENT] if scope == "production" else [])

    def set(self, name: str, scope: str, value: str) -> None:
        if NAME.fullmatch(name) is None or scope not in SCOPES:
            raise SecretsError("SECRET_NAME_INVALID")
        call(self.run, ["gh", "secret", "set", name, *self._scope(scope)], data=valid(value), env=self.env)

    def delete(self, name: str, scope: str) -> None:
        if NAME.fullmatch(name) is None or scope not in SCOPES:
            raise SecretsError("SECRET_NAME_INVALID")
        call(self.run, ["gh", "secret", "delete", name, *self._scope(scope)], env=self.env)


def dispatch(run: Run, repository: str, mode: str = "sync") -> None:
    """Starts the Secrets sync on main with the owner's own `gh` sign-in."""
    if REPOSITORY.fullmatch(repository) is None or mode not in {"sync", "full", "check", "adopt"}:
        raise SecretsError("SYNC_DISPATCH_INVALID")
    call(run, ["gh", "workflow", "run", WORKFLOW, "--repo", repository, "--ref", "main", "-f", f"mode={mode}"])


def create_root(run: Run, manifest: Manifest, repository: str, *, write: bool = False) -> str:
    """A new service account on the vault: read-only, or read-write for 2 hours. Its token goes from `op` to `gh`
    in memory and replaces OP_SERVICE_ACCOUNT_TOKEN."""
    stamp = datetime.datetime.now(datetime.UTC).strftime("%Y%m%d%H%M")
    permissions = "read_items,write_items" if write else "read_items"
    argv = ["op", "service-account", "create", f"todofy-github-{'adopt' if write else 'sync'}-{stamp}"]
    argv += ["--vault", f"{manifest.vault}:{permissions}", "--raw"]
    if write:
        argv += ["--expires-in", ADOPT_LIFETIME]
    environ = without(os.environ, ROOT, "GH_TOKEN", "GITHUB_TOKEN")
    secret = call(run, argv, env=environ, timeout=APPROVAL_TIMEOUT).decode()
    GitHub(run, repository, "").set(ROOT, "production", secret.strip())
    return argv[3]


def store(
    values: Mapping[str, str],
    repository: str,
    run: Run = subprocess.run,
    manifest: Manifest | None = None,
    *,
    keep: frozenset[str] = frozenset(),
) -> list[str]:
    """A fresh account's secrets (tools/cloud-bootstrap): each named one into its item (a name in `keep` only when it
    has none), a read-only service account when GitHub has none, then a sync. Answers the names it skipped because the
    manifest does not list them."""
    manifest = manifest or load_manifest()
    onepassword = OnePassword(run, manifest)
    items = onepassword.items()
    if len(items.get(manifest.token_item, [])) != 1:
        raise SecretsError("SECRETS_SYNC_TOKEN_ITEM_MISSING")
    skipped = []
    for name, value in sorted(values.items()):
        if name not in manifest.secrets:
            skipped.append(name)
            continue
        found = items.get(manifest.title(name), [])
        if len(found) > 1:
            raise SecretsError("SECRETS_ITEM_DUPLICATE")
        if found and name in keep:
            continue
        onepassword.put(manifest.title(name), value, found[0] if found else None)
    github = GitHub(run, repository, "")
    if ("production", ROOT) not in github.secrets():
        create_root(run, manifest, repository)
    dispatch(run, repository)
    return skipped
