#!/usr/bin/env python3
"""The owner's side of the GitHub secrets: put values into 1Password, never into GitHub (README.md).

Runs on the owner's machine with `op` signed in through the 1Password app (Touch ID) and `gh` signed in:

  put.py set NAME     one secret's value (hidden prompt, or stdin) into its 1Password item, then starts a sync
  put.py token        the sync's own GitHub token into its item
  put.py root         a new read-only service account for the sync, its token straight into OP_SERVICE_ACCOUNT_TOKEN;
                      `--write` makes it read and write and expire in 2 hours, for the one adopt run
  put.py status       which secrets have an item (reads no value)
  put.py sync         starts the Secrets sync workflow (`--mode full|check|adopt`)

Values move through stdin and memory only. tools/cloud-bootstrap stores a fresh account's secrets through
secrets_store.store().
"""

from __future__ import annotations

import argparse
import getpass
import subprocess
import sys
from typing import TextIO

from secrets_store import (
    ROOT,
    Manifest,
    OnePassword,
    Run,
    SecretsError,
    create_root,
    dispatch,
    load_manifest,
    valid,
)

DEFAULT_REPOSITORY = "ziyixi/todofy"


def read_value(stdin: TextIO | None = None) -> str:
    """A hidden prompt on a terminal, else all of stdin."""
    stdin = sys.stdin if stdin is None else stdin
    if stdin.isatty():
        return valid(getpass.getpass("value (hidden): "))
    return valid(stdin.read())


def put(onepassword: OnePassword, manifest: Manifest, title: str, value: str) -> str:
    found = onepassword.items().get(title, [])
    if len(found) > 1:
        raise SecretsError("SECRETS_ITEM_DUPLICATE")
    return onepassword.put(title, value, found[0] if found else None)


def status(onepassword: OnePassword, manifest: Manifest) -> list[str]:
    items = onepassword.items()
    missing = {name: "unset (optional)" if name in manifest.optional else "MISSING" for name in manifest.secrets}
    lines = [
        f"{name}: {'in 1Password' if items.get(manifest.title(name)) else missing[name]}" for name in manifest.secrets
    ]
    token = "in 1Password" if items.get(manifest.token_item) else "MISSING"
    return [*sorted(lines), f"(sync's GitHub token): {token}"]


def main(argv: list[str] | None = None, *, run: Run = subprocess.run, stdin: TextIO | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--repository", default=DEFAULT_REPOSITORY)
    commands = parser.add_subparsers(dest="command", required=True)
    one = commands.add_parser("set")
    one.add_argument("name")
    one.add_argument("--no-sync", action="store_true", help="leave the copy to the next hourly sync")
    commands.add_parser("token")
    service = commands.add_parser("root")
    service.add_argument("--write", action="store_true")
    commands.add_parser("status")
    start = commands.add_parser("sync")
    start.add_argument("--mode", choices=("sync", "full", "check", "adopt"), default="sync")
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest()
        onepassword = OnePassword(run, manifest)
        if args.command == "set":
            if args.name not in manifest.secrets:
                raise SecretsError("SECRET_NOT_IN_MANIFEST")
            print(f"{args.name}: {put(onepassword, manifest, manifest.title(args.name), read_value(stdin))}")
            if not args.no_sync:
                dispatch(run, args.repository)
                print("sync started")
        elif args.command == "token":
            print(f"sync token: {put(onepassword, manifest, manifest.token_item, read_value(stdin))}")
        elif args.command == "root":
            print(f"{ROOT}: set from service account {create_root(run, manifest, args.repository, write=args.write)}")
        elif args.command == "status":
            print("\n".join(status(onepassword, manifest)))
        else:
            dispatch(run, args.repository, args.mode)
            print(f"sync started ({args.mode})")
    except SecretsError as error:
        print(f"failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
