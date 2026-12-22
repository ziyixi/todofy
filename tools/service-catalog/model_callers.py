"""Which private app each private caller of the Model Router is, for Home's private catalogue.

A private app calls the Router as a generic caller (`props.app` of its `model-router` service binding), so the Router's
own page could only say "private app". The parent's .github/scripts/private_catalog.py adds these rows (`callers`), Home
checks them against its entries (dashboard/worker/src/private-catalog.ts) and names each caller to the Router's Worker
through its `ShellApps` entrypoint, so the page shows the app's own name and this repository never holds it.
"""

from __future__ import annotations

from pathlib import Path

from catalog import private_switcher_places, read_toml
from completeness import platform_block, private_files

ROUTER = "model-router"


def _callers(home: Path) -> set[str]:
    """The callers an app's Workers present to the Router."""
    services = [
        service for path in private_files(home, "wrangler.toml") for service in read_toml(path).get("services", [])
    ]
    names = [service.get("props", {}).get("app") for service in services if service.get("service") == ROUTER]
    return {name for name in names if isinstance(name, str)}


def private_callers(root: Path, entries: list[dict]) -> list[dict]:
    """`{caller, entry}` for each caller that one app of the private checkout `root` alone presents, by caller: `entry`
    is that app's page entry, as its place in the switcher names it. A caller two apps share, or one whose app has no
    place there, gets no row and keeps the Router's own words."""
    pages: dict[str, list[str | None]] = {}
    for path in private_files(root, "app.toml"):
        app = path.parent.name
        own = [entry for entry in entries if entry["id"] == app or entry["id"].startswith(f"{app}-")]
        places = private_switcher_places(platform_block(read_toml(path), app), own)
        for caller in _callers(path.parent):
            pages.setdefault(caller, []).append(places[0]["entry"] if places else None)
    return [
        {"caller": caller, "entry": users[0]}
        for caller, users in sorted(pages.items())
        if len(users) == 1 and users[0] is not None
    ]
