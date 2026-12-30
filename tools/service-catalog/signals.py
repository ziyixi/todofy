"""The signal cards (docs/service-catalog.md "Signals"): one `[[signals]]` card for every error an app can report.

A card says once what the error is called, what the owner loses, how long Home waits, who repairs it and which test
proves it. An app's own cards are in its app.toml, a plugin's in the plugin.toml beside its code; an app gets the cards
of every plugin its `[plugins]` names, and takes another's with `from`. This module reads and checks the cards and
writes them out for Home (dashboard/worker/src/registry-signals.ts).

A private app writes its cards in its own app.toml. They reach Home as its setting `private_signals` (docs/ci-cd.md
"Settings"), which the Settings workflow writes from the private commit main pins:

    python3 tools/service-catalog/signals.py --private private --output "$RUNNER_TEMP/private-signals.json"

A card is a closed table; an error names the card and the field, never a value. With --private it names nothing: the
logs are public.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tomllib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from pathlib import Path

CODE = re.compile(r"[a-z][a-z0-9_]{0,47}")
SOURCE = re.compile(r"\*|[a-z][a-z0-9-]{0,31}")
PLUGIN = re.compile(r"[a-z][a-z0-9_]{0,39}")
DEPENDENCY = re.compile(r"[a-z][a-z0-9-]{0,31}/[a-z][a-z0-9_]{0,39}")
STAGE = re.compile(r"[a-z][a-z0-9-]*/[a-z][a-z0-9-]*")
CHINESE = re.compile(r"[\u4e00-\u9fff]")
UNSAFE = re.compile(r"[\x00-\x1f\x7f@]|\$\{|%\{|(?<![a-z0-9])[0-9a-fA-F]{24,}(?![a-z0-9])|\b(?:\d{1,3}\.){3}\d{1,3}\b")
# An app's fault test, or the suite every app with a plugin runs as one (tools/<area>/testing).
TEST = re.compile(r"[a-z][a-z0-9-]*(?:/[A-Za-z0-9_.-]+)*/(?:[A-Za-z0-9_-]+\.fault\.test\.ts|testing/index\.ts)")
# A plugin's card may also name the plugin's own test: the code that reports the error is the same in every app.
PLUGIN_TEST = re.compile(TEST.pattern + r"|(?:packages|tools)/[a-z][a-z0-9-]*/tests?/[A-Za-z0-9_.-]+")

# What the owner is missing: something now, something once it lasts, or nothing they would notice.
LOSS = ("now", "later", "nothing")
# Who repairs it: it passes by itself, a ready operation, the repair run, or a step only the owner can take.
REPAIR = ("self", "op", "claude", "owner")
NAME_MAX, LOSS_TEXT_MAX, STEP_MAX, NOTE_MAX = 32, 60, 80, 300
WAIT_MAX, WAIT_DEFAULT = 7 * 24 * 60, 30
# How long a repair may take to show: past a monthly workflow's own limit (config/github-workflows.toml).
PROOF_MAX_HOURS = 40 * 24
HOME_APP, HOME_SOURCES = "dashboard", ("*", "cloudflare", "dashboard")
ANY = "*"

CARD = {
    "name",
    "loss",
    "loss_text",
    "wait_minutes",
    "proof_hours",
    "fails_again",
    "repair",
    "op",
    "op_app",
    "owner_step",
    "caused_by",
    "dependencies",
    "stage",
    "held",
    "note",
    "test",
}
# `extra`: a plugin's card that only an app which takes it with `from` has.
FIELDS = CARD | {"code", "codes", "from", "source", "extra"}
# A private app's card also names the public cards that follow from it, since those cannot name it as a cause.
EXPLAINS = "explains"
PRIVATE_TEST = re.compile(r"[a-z][a-z0-9-]*(?:/[A-Za-z0-9_.-]+)+")


class SignalError(ValueError):
    """A card that is not as docs/service-catalog.md describes it."""


@dataclass(frozen=True)
class Card:
    """One code of one source, every field resolved."""

    source: str
    code: str
    name: str
    loss: str
    repair: str
    loss_text: str | None = None
    wait_minutes: int = WAIT_DEFAULT
    # Both or neither: how long a repair may take to show, and the metrics that rise only when it fails again.
    proof_hours: int | None = None
    fails_again: tuple[str, ...] = ()
    op: str | None = None
    op_app: str | None = None
    owner_step: str | None = None
    caused_by: tuple[tuple[str, str], ...] = ()
    # The `[[dependencies]]` whose failure this card reports, `<app>/<id>`.
    dependencies: tuple[str, ...] = ()
    stage: str | None = None
    held: bool = False
    note: str | None = None
    test: str | None = None
    # A private card's: the public cards that follow from it.
    explains: tuple[tuple[str, str], ...] = ()

    @property
    def key(self) -> str:
        return f"{self.source}/{self.code}"


@dataclass(frozen=True)
class Signals:
    """Every public card: by the app that emits it (its codes) and by the source Home files it under."""

    # The app whose status carries the code → its cards, plugins' included, in code order.
    emitted: Mapping[str, tuple[Card, ...]]
    # Home's own findings about any app, the account and itself.
    home: tuple[Card, ...] = ()
    # An app or a plugin that reports nothing → why.
    none: Mapping[str, str] = dataclass_field(default_factory=dict)

    def of(self, app: str) -> tuple[Card, ...]:
        """The cards of the app's own codes; Home's are its findings about itself."""
        if app == HOME_APP:
            return tuple(card for card in self.home if card.source == HOME_APP)
        return self.emitted.get(app, ())

    def all(self) -> list[Card]:
        cards = [card for app in self.emitted.values() for card in app] + list(self.home)
        return sorted(cards, key=lambda card: (card.source, card.code))

    def find(self, source: str, code: str) -> Card | None:
        """The card of a source's code: the source's own, else Home's for any app."""
        own = [card for card in self.all() if card.code == code and card.source in (source, ANY)]
        return min(own, key=lambda card: card.source == ANY, default=None)

    def causes(self, source: str, code: str) -> list[Card]:
        """The cards a cause names. Of a card about any app (source `*`), it is the same app's code."""
        if source == ANY:
            return [card for card in self.all() if card.code == code]
        found = self.find(source, code)
        return [] if found is None else [found]


def need(condition: bool, where: str) -> None:
    if not condition:
        raise SignalError(where)


def _line(value: object, limit: int, where: str) -> str:
    """One bounded line with Chinese in it, free of anything an identifier or an address could hide in."""
    if not (isinstance(value, str) and 0 < len(value) <= limit):
        raise SignalError(where)
    need(CHINESE.search(value) is not None and UNSAFE.search(value) is None, where)
    return value


def _match(pattern: re.Pattern[str], value: object, where: str) -> str:
    if not (isinstance(value, str) and pattern.fullmatch(value)):
        raise SignalError(where)
    return value


def _codes(raw: dict, where: str) -> dict[str, str | None]:
    """The codes of one row: `code`, a list `codes`, or a table `codes` with what fills `{}` in each one's texts."""
    need(("code" in raw) != ("codes" in raw), f"{where} (code or codes)")
    if "code" in raw:
        return {_match(CODE, raw["code"], f"{where}.code"): None}
    codes = raw["codes"]
    if isinstance(codes, dict):
        need(bool(codes), f"{where}.codes")
        return {_match(CODE, code, f"{where}.codes"): _fill(part, where) for code, part in codes.items()}
    if not (isinstance(codes, list) and codes):
        raise SignalError(f"{where}.codes")
    need(len(set(map(str, codes))) == len(codes), f"{where}.codes")
    return {_match(CODE, code, f"{where}.codes"): None for code in codes}


def _fill(value: object, where: str) -> str:
    if not (isinstance(value, str) and 0 < len(value) <= NAME_MAX and UNSAFE.search(value) is None):
        raise SignalError(f"{where}.codes")
    return value


def _causes(value: object, source: str, where: str) -> tuple[tuple[str, str], ...]:
    if not isinstance(value, list):
        raise SignalError(where)
    causes = []
    for item in value:
        if not (isinstance(item, dict) and {"code"} <= set(item) <= {"source", "code"}):
            raise SignalError(where)
        causes.append((_match(SOURCE, item.get("source", source), where), _match(CODE, item["code"], where)))
    need(len(set(causes)) == len(causes), where)
    return tuple(causes)


def _names(value: object, pattern: re.Pattern[str], where: str) -> tuple[str, ...]:
    if not isinstance(value, list):
        raise SignalError(where)
    return tuple(_match(pattern, item, where) for item in value)


def _card(source: str, code: str, raw: dict, fill: str | None, where: str) -> Card:
    """One card from its merged fields; what a repair or a loss needs is there, and nothing it does not."""

    def filled(value: object) -> object:
        return value.replace("{}", fill) if isinstance(value, str) and fill is not None else value

    where = f"{where} {code}"
    loss, repair = raw.get("loss"), raw.get("repair")
    if loss not in LOSS:
        raise SignalError(f"{where}.loss (one of {', '.join(LOSS)})")
    if repair not in REPAIR:
        raise SignalError(f"{where}.repair (one of {', '.join(REPAIR)})")
    need(loss != "nothing" or repair == "self", f"{where}.repair (nothing is lost: self)")
    need((loss == "nothing") == ("loss_text" not in raw), f"{where}.loss_text (when something is lost)")
    need((repair == "op") == ("op" in raw), f"{where}.op (when an operation repairs it)")
    need(repair == "op" or "op_app" not in raw, f"{where}.op_app")
    need((repair == "owner") == ("owner_step" in raw), f"{where}.owner_step (when only the owner can)")
    need(repair != "self" or "wait_minutes" not in raw, f"{where}.wait_minutes (nobody is waiting)")
    need("extra" not in raw, f"{where}.extra (a plugin's)")
    wait = raw.get("wait_minutes", WAIT_DEFAULT)
    need(type(wait) is int and 0 <= wait <= WAIT_MAX, f"{where}.wait_minutes")
    proof, again = raw.get("proof_hours"), _names(raw.get("fails_again", []), CODE, f"{where}.fails_again")
    need(proof is None or (type(proof) is int and 0 < proof <= PROOF_MAX_HOURS), f"{where}.proof_hours")
    need((proof is None) == (not again), f"{where}.proof_hours (with fails_again: what shows a new failure sooner)")
    need(repair != "self" or proof is None, f"{where}.proof_hours (nobody repairs it)")
    held = raw.get("held", False)
    need(type(held) is bool and (not held or repair == "self"), f"{where}.held (a switch someone set: self)")
    return Card(
        source=source,
        code=code,
        name=_line(filled(raw.get("name")), NAME_MAX, f"{where}.name"),
        loss=loss,
        repair=repair,
        loss_text=_line(filled(raw["loss_text"]), LOSS_TEXT_MAX, f"{where}.loss_text") if "loss_text" in raw else None,
        wait_minutes=wait,
        proof_hours=proof,
        fails_again=again,
        op=_match(CODE, raw["op"], f"{where}.op") if "op" in raw else None,
        op_app=_match(SOURCE, raw["op_app"], f"{where}.op_app") if "op_app" in raw else None,
        owner_step=_line(raw["owner_step"], STEP_MAX, f"{where}.owner_step") if "owner_step" in raw else None,
        caused_by=_causes(raw.get("caused_by", []), source, f"{where}.caused_by"),
        dependencies=_names(raw.get("dependencies", []), DEPENDENCY, f"{where}.dependencies"),
        stage=_match(STAGE, raw["stage"], f"{where}.stage") if "stage" in raw else None,
        held=held,
        note=_line(raw["note"], NOTE_MAX, f"{where}.note") if "note" in raw else None,
        test=raw.get("test"),
        explains=_causes(raw.get(EXPLAINS, []), source, f"{where}.{EXPLAINS}"),
    )


def _rows(manifest: dict, where: str, fields: set[str] = FIELDS) -> list[dict]:
    """The `[[signals]]` rows of a manifest, or none with the reason in `signals_none`."""
    rows = manifest.get("signals", [])
    if not isinstance(rows, list):
        raise SignalError(where)
    for row in rows:
        if not isinstance(row, dict) or not set(row) <= fields:
            unknown = sorted(set(row) - fields) if isinstance(row, dict) else []
            raise SignalError(f"{where} (unknown fields {unknown})")
    if "signals_none" in manifest:
        need(not rows, f"{where} (cards beside signals_none)")
        _line(manifest["signals_none"], NOTE_MAX, f"{where}_none")
    return rows


def _own(row: dict) -> dict:
    """What a row says of the card itself."""
    return {name: value for name, value in row.items() if name in CARD or name == EXPLAINS}


@dataclass
class _Merged:
    """An app's cards while they are put together: the fields of each code, and what fills their texts."""

    fields: dict[str, dict] = dataclass_field(default_factory=dict)
    fills: dict[str, str | None] = dataclass_field(default_factory=dict)
    # The codes only an app that asks for them has.
    extra: set[str] = dataclass_field(default_factory=set)

    def take(self, rows: Iterable[dict], where: str) -> None:
        for row in rows:
            if "test" in row:
                _match(PLUGIN_TEST, row["test"], f"{where}.test")
            for code, fill in _codes(row, where).items():
                need(code not in self.fields, f"{where} {code} (twice)")
                self.fields[code] = _own(row)
                self.fills[code] = fill
                need(row.get("extra", True) is True, f"{where} {code}.extra (true, or left out)")
                if "extra" in row:
                    self.extra.add(code)


def _adopt(row: dict, shared: Mapping[str, _Merged], where: str) -> dict[str, tuple[dict, str | None]]:
    """The cards a `from` row takes, with its own fields over theirs."""
    origin = shared.get(row["from"]) if isinstance(row["from"], str) else None
    if origin is None:
        raise SignalError(f"{where}.from (a plugin, or an app whose cards others use)")
    codes = _codes(row, where)
    need(set(codes) <= set(origin.fields), f"{where}.from (no such card there)")
    changes = _own(row)
    taken = {}
    for code in codes:
        merged = {**origin.fields[code], **changes}
        # A row that changes who repairs it drops what the old way needed.
        if "repair" in changes:
            for name, kind in (("op", "op"), ("op_app", "op"), ("owner_step", "owner")):
                if changes["repair"] != kind and name not in changes:
                    merged.pop(name, None)
            if changes["repair"] == "self" and "wait_minutes" not in changes:
                merged.pop("wait_minutes", None)
        if changes.get("loss") == "nothing" and "loss_text" not in changes:
            merged.pop("loss_text", None)
        taken[code] = (merged, origin.fills[code])
    return taken


def _app_cards(
    app: str, manifest: dict, shared: Mapping[str, _Merged], source: str, *, private: bool = False
) -> list[Card]:
    """An app's cards: its plugins', then its own rows over them."""
    where = f"{app}.signals"
    found: dict[tuple[str, str], tuple[dict, str | None]] = {}
    for plugin in manifest.get("plugins", {}):
        for code, fields in shared[plugin].fields.items():
            if code in shared[plugin].extra:
                continue
            need((source, code) not in found, f"{where} {code} (two plugins)")
            found[source, code] = (fields, shared[plugin].fills[code])
    own: set[tuple[str, str]] = set()
    named_op: set[tuple[str, str]] = set()
    for row in _rows(manifest, where, FIELDS | {EXPLAINS} if private else FIELDS):
        placed = row.get("source", source)
        own_entry = private and isinstance(placed, str) and re.fullmatch(rf"{app}(?:-[a-z0-9]+)*", placed) is not None
        need(placed == source or own_entry or (app == HOME_APP and placed in HOME_SOURCES), f"{where}.source")
        need("extra" not in row, f"{where}.extra (a plugin's)")
        if "test" in row:
            _match(PRIVATE_TEST if private else TEST, row["test"], f"{where}.test (a fault test)")
        taken = (
            _adopt(row, shared, where)
            if "from" in row
            else {code: (_own(row), fill) for code, fill in _codes(row, where).items()}
        )
        for code, card in taken.items():
            key = (placed, code)
            need(key not in own, f"{where} {code} (twice)")
            need("from" in row or key not in found, f"{where} {code} (a plugin's card: say from)")
            own.add(key)
            if "op" in row:
                named_op.add(key)
            found[key] = card
    ops = {op["id"] for op in manifest.get("operations", []) if op.get("tier") == "T1"}
    cards = []
    for (placed, code), (fields, fill) in found.items():
        # A shared card's operation is for the apps that have it; the others' repair is the run's.
        lacks = fields.get("repair") == "op" and "op_app" not in fields and "op" in fields and fields["op"] not in ops
        if lacks and (placed, code) not in named_op:
            fields = {**{name: value for name, value in fields.items() if name != "op"}, "repair": "claude"}
        cards.append(_card(placed, code, fields, fill, where))
    return sorted(cards, key=lambda card: (card.source, card.code))


def plugin_files(root: Path) -> list[Path]:
    """Every plugin.toml: beside the code of a package, or of a tool that writes the plugin."""
    return sorted([*root.glob("packages/*/plugin.toml"), *root.glob("tools/*/plugin.toml")])


def plugin_manifests(root: Path) -> dict[str, dict]:
    """Every plugin.toml by its plugin's id."""
    found: dict[str, dict] = {}
    for path in plugin_files(root):
        where = path.relative_to(root).as_posix()
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8"))
        except (UnicodeError, tomllib.TOMLDecodeError) as error:
            raise SignalError(f"{where} cannot be read") from error
        need({"id"} <= set(data) <= {"id", "signals", "signals_none"}, f"{where} (id and signals or signals_none)")
        plugin = _match(PLUGIN, data["id"], f"{where}.id")
        need(plugin not in found, f"{where}.id (twice)")
        need(bool(data.get("signals")) != ("signals_none" in data), f"{where} (cards, or signals_none with the reason)")
        found[plugin] = data
    return found


def _known_plugins(plugins: Mapping[str, dict], apps: Mapping[str, dict]) -> None:
    used = {plugin for manifest in apps.values() for plugin in manifest.get("plugins", {})}
    need(used <= set(plugins), f"plugins without a plugin.toml: {', '.join(sorted(used - set(plugins)))}")


def _shared(plugins: Mapping[str, dict], apps: Mapping[str, dict]) -> dict[str, _Merged]:
    """The cards an app can take from elsewhere: each plugin's, and each public app's own."""
    shared: dict[str, _Merged] = {}
    for plugin, data in plugins.items():
        shared[plugin] = _Merged()
        shared[plugin].take(_rows(data, f"plugin {plugin}.signals"), f"plugin {plugin}.signals")
        for code, fields in shared[plugin].fields.items():
            _card(ANY, code, fields, shared[plugin].fills[code], f"plugin {plugin}.signals")
    for app, manifest in apps.items():
        if app not in shared:
            shared[app] = _Merged()
            own = [row for row in _rows(manifest, f"{app}.signals") if not {"from", "source"} & set(row)]
            shared[app].take(own, f"{app}.signals")
    return shared


def _silent(app: str, manifest: dict, shared: Mapping[str, _Merged]) -> str:
    """Why the app reports nothing; not one whose plugins do."""
    _rows(manifest, f"{app}.signals")
    given = [plugin for plugin in manifest.get("plugins", {}) if set(shared[plugin].fields) - shared[plugin].extra]
    need(not given, f"{app}.signals_none (its plugins have cards: {', '.join(given)})")
    return manifest["signals_none"]


def load(root: Path, apps: Mapping[str, dict]) -> Signals:
    """Every public card, resolved and checked. `apps` are the manifests by app id (catalog.load_catalog's)."""
    plugins = plugin_manifests(root)
    _known_plugins(plugins, apps)
    shared = _shared(plugins, apps)
    none = {plugin: data["signals_none"] for plugin, data in plugins.items() if "signals_none" in data}
    emitted, home = {}, []
    for app, manifest in apps.items():
        if "signals_none" in manifest:
            none[app] = _silent(app, manifest, shared)
            continue
        status = manifest["entries"][0]["status"]
        need(
            status["type"] == ("self" if app == HOME_APP else "ops_v1") or status.get("reason") == "binding_pending",
            f'{app}.signals (a status of type "{status["type"]}" carries no error: give it type = "ops_v1" first, with '
            'provider = "fleet" for a service on the VPS, or signals_none with the reason)',
        )
        cards = _app_cards(app, manifest, shared, HOME_APP if app == HOME_APP else manifest["entries"][0]["id"])
        need(bool(cards), f"{app}.signals (no card: write one for each error, or signals_none with the reason)")
        if app == HOME_APP:
            home = cards
        else:
            emitted[app] = tuple(cards)
    found = Signals(emitted, tuple(home), none)
    _check_references(found, apps)
    return found


def load_private(root: Path, apps: Mapping[str, dict], private: Mapping[str, dict]) -> Signals:
    """The cards of the private apps (`private`, their manifests by directory), checked beside the public ones. Home
    reads a private app's status under its entry `<app>-ops`, so that is its cards' source; a card of another of its
    entries (a probe's `x-probe-reason`) says which, and Home refuses one it does not have. Once one private app has
    cards, each of them needs its own or a reason for none."""
    if not any("signals" in manifest or "signals_none" in manifest for manifest in private.values()):
        return Signals({}, none={})
    plugins = plugin_manifests(root)
    _known_plugins(plugins, private)
    shared = _shared(plugins, apps)
    public = load(root, apps)
    emitted, none = {}, {}
    for app, manifest in private.items():
        need(app not in apps, f"{app}.id (a public app's)")
        if "signals_none" in manifest:
            none[app] = _silent(app, manifest, shared)
            continue
        emitted[app] = tuple(_app_cards(app, manifest, shared, f"{app}-ops", private=True))
        need(bool(emitted[app]), f"{app}.signals (no card: write one for each error, or signals_none with the reason)")
    _check_references(Signals({**public.emitted, **emitted}, public.home), {**apps, **private})
    known = {card.key for card in public.all()}
    for card in (card for cards in emitted.values() for card in cards):
        unknown = {f"{source}/{code}" for source, code in card.explains} - known
        need(not unknown, f"{card.key}.explains (no public card {', '.join(sorted(unknown))})")
    return Signals(emitted, none=none)


def _check_references(signals: Signals, apps: Mapping[str, dict]) -> None:
    """What a card names exists: its causes, its operation, its dependencies. The causes lead nowhere back."""
    operations = {
        (app, op["id"]) for app, manifest in apps.items() for op in manifest.get("operations", []) if op["tier"] == "T1"
    }
    declared = {f"{app}/{item['id']}" for app, data in apps.items() for item in data.get("dependencies", [])}
    owner = {card.key: app for app, cards in signals.emitted.items() for card in cards}
    edges: dict[str, list[str]] = {}
    for card in signals.all():
        for source, code in card.caused_by:
            causes = signals.causes(source, code)
            need(bool(causes), f"{card.key}.caused_by (no card {source}/{code})")
            edges.setdefault(card.key, []).extend(cause.key for cause in causes)
        for source, code in card.explains:
            edges.setdefault(f"{source}/{code}", []).append(card.key)
        if card.op is not None:
            app = card.op_app or owner.get(card.key, HOME_APP)
            need((app, card.op) in operations, f"{card.key}.op (no T1 operation {app}/{card.op})")
        unknown = set(card.dependencies) - declared
        need(not unknown, f"{card.key}.dependencies (not declared: {', '.join(sorted(unknown))})")
    _acyclic(edges)


def _acyclic(edges: Mapping[str, list[str]]) -> None:
    done: set[str] = set()

    def visit(key: str, path: tuple[str, ...]) -> None:
        if key in path:
            raise SignalError(f"{key}.caused_by (a circle)")
        if key in done:
            return
        for cause in edges.get(key, []):
            visit(cause, (*path, key))
        done.add(key)

    for key in edges:
        visit(key, ())


# ---- what the repository test asks beyond the format -----------------------------------------------------------------


def read_by_home(apps: Mapping[str, dict]) -> set[str]:
    """The public apps whose failure somebody reports for whoever calls them: those Home checks itself (its own cards
    about any app: app_unreachable, app_down), and a VPS service without a status, whose process Fleet reports."""
    checked = ("ops_v1", "public_http", "self")
    return {
        app
        for app, data in apps.items()
        if data["entries"][0]["status"]["type"] in checked or {"signals_none", "deployment"} <= set(data)
    }


def uncovered_dependencies(signals: Signals, apps: Mapping[str, dict], read: set[str]) -> list[str]:
    """`<app>/<dependency>` whose failure no card reports: not one of an app Home reads (`read`), and named in no
    card's `dependencies`."""
    named = {name for card in signals.all() for name in card.dependencies}
    return [
        f"{app}/{item['id']}"
        for app, data in apps.items()
        for item in data.get("dependencies", [])
        if item["app"] not in read and f"{app}/{item['id']}" not in named
    ]


def idle_operations(root: Path, apps: Mapping[str, dict]) -> list[tuple[str, str]]:
    """(plugin, code) of each shared card whose operation no app with the plugin has: the repair would be the run's
    everywhere, which a misspelt name does without a word."""
    found = []
    for plugin, data in plugin_manifests(root).items():
        users = [manifest for manifest in apps.values() if plugin in manifest.get("plugins", {})]
        ready = {op["id"] for manifest in users for op in manifest.get("operations", []) if op["tier"] == "T1"}
        for row in data.get("signals", []):
            if users and "op" in row and "op_app" not in row and row["op"] not in ready:
                found += [(plugin, code) for code in _codes(row, plugin)]
    return found


def unproven(signals: Signals) -> set[str]:
    """`<source>/<code>` of every card without a test."""
    return {card.key for card in signals.all() if card.test is None}


def missing_tests(signals: Signals, root: Path) -> list[str]:
    """`<source>/<code>` of every card whose test is not a file of the repository that names the code."""

    def names(test: str, code: str) -> bool:
        path = root / test
        return path.is_file() and re.search(rf"\b{code}\b", path.read_text(encoding="utf-8")) is not None

    return [card.key for card in signals.all() if card.test is not None and not names(card.test, card.code)]


# ---- what is written from the cards ----------------------------------------------------------------------------------

HEADER = "// Written by tools/service-catalog/catalog.py from the [[signals]] cards of {source}. Do not edit."


def _quoted(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _held(card: Card) -> dict[str, object]:
    """A card as Home holds it: what is at its default is left out."""
    parts: list[tuple[str, object]] = [
        ("source", card.source),
        ("code", card.code),
        ("name", card.name),
        ("loss", card.loss),
    ]
    parts += [("loss_text", card.loss_text), ("repair", card.repair)]
    if card.repair != "self":
        parts.append(("wait_minutes", card.wait_minutes))
    parts += [("proof_hours", card.proof_hours), ("fails_again", list(card.fails_again) or None)]
    parts += [("op", card.op), ("op_app", card.op_app), ("owner_step", card.owner_step)]
    for name, keys in (("caused_by", card.caused_by), (EXPLAINS, card.explains)):
        if keys:
            parts.append((name, [{"source": source, "code": code} for source, code in keys]))
    parts += [("stage", card.stage), ("held", card.held or None), ("note", card.note)]
    return {name: value for name, value in parts if value is not None}


def _row(card: Card) -> str:
    return "  { " + ", ".join(f"{name}: {_value(value)}" for name, value in _held(card).items()) + " },"


def _value(value: object) -> str:
    if isinstance(value, str):
        return _quoted(value)
    if isinstance(value, list):
        return "[" + ", ".join(_value(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{name}: {_value(item)}" for name, item in value.items()) + " }"
    return json.dumps(value)


def status_files(signals: Signals, apps: Mapping[str, dict]) -> dict[str, str]:
    """`<app>/worker/src/signals.ts`: every code the app's status may carry, each with what it costs the owner. An app
    whose status another one answers has none: its cards stand by its name in that app's file."""
    provider = {app: data["entries"][0]["status"].get("provider") for app, data in apps.items()}
    files = {}
    for app, cards in signals.emitted.items():
        if provider[app] is not None:
            continue
        behind = sorted(other for other, by in provider.items() if by == app)
        if behind:
            body = "".join(
                f"  {name if '-' not in name else _quoted(name)}: {{\n{_losses(signals.emitted[name], '    ')}  }},\n"
                for name in sorted([app, *behind])
            )
        else:
            body = _losses(cards, "  ")
        head = HEADER.format(source="app.toml and its plugins")
        files[f"{app}/worker/src/signals.ts"] = f"{head}\nexport const SIGNALS = {{\n{body}}} as const;\n"
    return files


def _losses(cards: Iterable[Card], indent: str) -> str:
    return "".join(f"{indent}{card.code}: '{card.loss}',\n" for card in cards)


HOME_FILE = "dashboard/worker/src/registry-signals.ts"


def home_file(signals: Signals) -> str:
    rows = "\n".join(_row(card) for card in signals.all())
    return (
        HEADER.format(source="every app.toml and plugin.toml")
        + "\nimport type { SignalCard } from './signal-cards.ts';\n\n"
        + "/** Every public card, by source and code. A private app's come with its registration. */\n"
        + "// prettier-ignore\n"
        + f"export const SIGNAL_CARDS = [\n{rows}\n] as const satisfies readonly SignalCard[];\n"
    )


# ---- the private apps' cards, as Home's setting ----------------------------------------------------------------------

PRIVATE_ERROR = "PRIVATE_SIGNALS_FAILED"
# Home's bound of the text (dashboard/worker/src/private-signals.ts PRIVATE_SIGNALS_MAX_BYTES).
PRIVATE_MAX_BYTES = 256 * 1024


def manifests(root: Path) -> dict[str, dict]:
    """The app.toml of each directory in `root`, by the directory's name."""
    return {
        path.parent.name: tomllib.loads(path.read_text(encoding="utf-8")) for path in sorted(root.glob("*/app.toml"))
    }


def private_text(root: Path, private: Path) -> str:
    """The setting's text; the same trees always give the same bytes."""
    cards = load_private(root, manifests(root), manifests(private)).all()
    value = json.dumps({"cards": [_held(card) for card in cards], "version": 1}, ensure_ascii=False, sort_keys=True)
    need(len(value.encode()) <= PRIVATE_MAX_BYTES, PRIVATE_ERROR)
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private", type=Path, required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    value = private_text(Path(__file__).resolve().parents[2], args.private)
    with os.fdopen(os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as handle:
        handle.write(value)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001  # any failure maps to one code, so no private name reaches the log
        sys.exit(PRIVATE_ERROR)
