"""The data stores an application's files configure: what `[[platform.data]]` in its app.toml must name, each exactly
once (docs/service-catalog.md "Data stores"). catalog.py reads the declarations; completeness.py compares the two.

A store is written `<type>:<name>`: `d1:<binding>` and `r2:<binding>` of its Workers' wrangler.toml, `do:<class>` for
each Durable Object class its Workers still hold after their migrations, and `volume:<claim>` for a k3s volume claim.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass


@dataclass(frozen=True)
class StoreType:
    label: str
    name: re.Pattern[str]
    kinds: frozenset[str]
    # The most one store of the type may declare: Cloudflare's own limit for a D1 database and for one Durable Object's
    # SQLite, a sanity bound for the others.
    max_gb: int


BINDING = re.compile(r"[A-Z][A-Z0-9_]*")
STORE_TYPES = {
    "d1": StoreType("D1", BINDING, frozenset({"table"}), 10),
    "do": StoreType("Durable Object", re.compile(r"[A-Z][A-Za-z0-9]*"), frozenset({"table"}), 10),
    "r2": StoreType("R2", BINDING, frozenset({"files"}), 1000),
    "volume": StoreType("volume", re.compile(r"[a-z][a-z0-9-]{0,63}"), frozenset({"table", "files"}), 1000),
}
# What losing the store costs: nothing else holds the data; it is written again from another source; or it is deleted
# on its own after a while and nobody misses it.
LOSSES = ("irreplaceable", "rebuildable", "expires")


def store_type(where: str) -> StoreType | None:
    """The type of a well-formed `<type>:<name>`, None for anything else."""
    prefix, _, name = where.partition(":")
    kind = STORE_TYPES.get(prefix)
    return kind if kind is not None and kind.name.fullmatch(name) else None


def live_classes(config: dict) -> set[str]:
    """The Durable Object classes a Worker holds after every migration. A class it only binds from another Worker
    (`script_name`) is that Worker's."""
    classes: set[str] = set()
    for step in config.get("migrations", []):
        classes |= {*step.get("new_classes", []), *step.get("new_sqlite_classes", [])}
        classes |= {moved["to"] for moved in step.get("transferred_classes", [])}
        for renamed in step.get("renamed_classes", []):
            classes.discard(renamed["from"])
            classes.add(renamed["to"])
        classes -= set(step.get("deleted_classes", []))
    return classes


def configured_stores(configs: Iterable[dict], volumes: Iterable[str]) -> dict[str, str]:
    """Each store as a declaration names it → the resource behind it, `<type>:<resource name>`. Two bindings of one
    bucket or database are two keys with the same resource."""
    found = {f"volume:{claim}": f"volume:{claim}" for claim in volumes}
    for config in configs:
        for item in config.get("d1_databases", []):
            found[f"d1:{item['binding']}"] = f"d1:{item.get('database_name', item['binding'])}"
        for item in config.get("r2_buckets", []):
            found[f"r2:{item['binding']}"] = f"r2:{item.get('bucket_name', item['binding'])}"
        for name in live_classes(config):
            found[f"do:{name}"] = f"do:{config.get('name', '')}/{name}"
    return found
