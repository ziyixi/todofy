"""Versioned editorial data, validated before activation and frozen per run.

No provider clients, secrets, storage access or business operations belong here.
A bundle is bounded UTF-8 data for registered engine capabilities,
not a way to add Python, shell commands, recipients or permissions.
"""

from __future__ import annotations

from collections.abc import Mapping
import dataclasses
import json
import logging
import pathlib
import re
import sqlite3
from typing import Any, cast, Literal, TYPE_CHECKING

import yaml

import newsletter.collection.instructions as newsletter_collection_instructions
import newsletter.contracts as contracts
import newsletter.email_templates as email_templates
import newsletter.files as newsletter_files
import newsletter.settings as newsletter_settings
import newsletter.types as types
import newsletter.workflow.definition as newsletter_workflow_definition
import newsletter.workflow.researcher as researcher
import newsletter.workflow.story_recipe as story_recipe

if TYPE_CHECKING:
    import newsletter.store as newsletter_store

_LOGGER = logging.getLogger(__name__)
BUNDLE_FILE = "bundle.json"
_FALLBACK_SCAN_LIMIT = 20

CONFIG_API = 1
MAX_BUNDLE_BYTES = 768_000
MAX_FILE_BYTES = 100_000
MAX_FILES = 24
# The models and efforts of the next run. Every value is data the Router and
# the engine already accept: an unknown job or effort is refused here, and the
# repository's check holds each model to Newsletter's own list in the Router
# (tests/test_config_values.py).
MODELS_FILE = "models.yaml"
REQUIRED_FILES = frozenset(
    {
        "editorial.yaml",
        MODELS_FILE,
        "workflow.yaml",
        "policy/editorial.md",
        "policy/reader-profile.md",
        "prompts/discovery.md",
        "prompts/selection.md",
        "templates/edition.html.j2",
    }
)
EDITORIAL_KEYS = frozenset(
    {
        "max_public_items",
        "max_research_items",
        "max_deep",
        "max_research_candidates",
    }
)
MODELS_KEYS = frozenset({"model", "writing_model", "efforts"})
_MODEL = re.compile(r"[a-z0-9@][a-z0-9._/-]{0,79}\Z")
_DIRECTION = re.compile(r"discovery/([a-z0-9][a-z0-9_-]{0,63})\.md\Z")
_DIGEST = re.compile(r"[0-9a-f]{64}\Z")
_REVISION = re.compile(r"[0-9a-f]{40}\Z")


class ContentConfigError(ValueError):
    """Reject invalid content configuration without exposing its contents."""

    def __init__(self) -> None:
        super().__init__("CONTENT_CONFIG_INVALID")


@dataclasses.dataclass(frozen=True)
class RunModels:
    """The models and per-job efforts one run is frozen with."""

    model: str
    writing_model: str
    efforts: tuple[tuple[str, str], ...]


def _plain_yaml(text: str) -> yaml.Node:
    """Read a small YAML document without aliases, anchors or tags."""
    if len(text.encode()) > 4096:
        raise ContentConfigError()
    for token in yaml.scan(text):
        if isinstance(
            token, (yaml.AliasToken, yaml.AnchorToken, yaml.TagToken)
        ):
            raise ContentConfigError()
    node = yaml.compose(text, Loader=yaml.SafeLoader)
    if node is None:
        raise ContentConfigError()
    return node


def _scalars(node: yaml.Node) -> dict[str, str]:
    """A mapping of unique plain keys to plain values, as written."""
    if not isinstance(node, yaml.MappingNode):
        raise ContentConfigError()
    result: dict[str, str] = {}
    for key, value in node.value:
        if (
            not isinstance(key, yaml.ScalarNode)
            or not isinstance(value, yaml.ScalarNode)
            or key.value in result
        ):
            raise ContentConfigError()
        result[key.value] = value.value
    return result


def _models(text: str) -> RunModels:
    node = _plain_yaml(text)
    if not isinstance(node, yaml.MappingNode):
        raise ContentConfigError()
    # The efforts are the one nested mapping; the rest are plain names.
    nested = [
        value
        for key, value in node.value
        if isinstance(key, yaml.ScalarNode) and key.value == "efforts"
    ]
    if len(nested) != 1:
        raise ContentConfigError()
    names = _scalars(
        yaml.MappingNode(
            node.tag, [item for item in node.value if item[1] is not nested[0]]
        )
    )
    efforts = tuple(sorted(_scalars(nested[0]).items()))
    if (
        set(names) != MODELS_KEYS - {"efforts"}
        or not all(_MODEL.fullmatch(name) for name in names.values())
        or not newsletter_settings.efforts_valid(efforts)
    ):
        raise ContentConfigError()
    return RunModels(names["model"], names["writing_model"], efforts)


def run_models(snapshot: types.Payload) -> RunModels:
    """The models and efforts one validated snapshot names."""
    return _models(snapshot["files"][MODELS_FILE])


def _editorial(text: str) -> dict[str, int]:
    if len(_scalars(_plain_yaml(text))) != len(EDITORIAL_KEYS):
        raise ContentConfigError()
    result = yaml.safe_load(text)
    if not isinstance(result, dict) or set(result) != EDITORIAL_KEYS:
        raise ContentConfigError()
    if any(type(value) is not int for value in result.values()):
        raise ContentConfigError()
    if not (
        1 <= result["max_public_items"] <= contracts.MAX_SECTIONS
        and 0 <= result["max_research_items"] <= result["max_public_items"]
        and 0 <= result["max_deep"] <= min(2, result["max_public_items"])
        and 0 <= result["max_research_candidates"] <= 60
    ):
        raise ContentConfigError()
    return cast(dict[str, int], result)


def config_instructions(
    files: Mapping[str, str],
) -> list[newsletter_collection_instructions.Instruction]:
    """Build instructions from the frozen bundle without rereading files."""
    result = []
    for name in sorted(files):
        match = _DIRECTION.fullmatch(name)
        if not match:
            continue
        identifier = match[1]
        text = files[name]
        if identifier == "01-ai-ml" and "discovery/_sources/ai-ml.md" in files:
            text += (
                "\n\n## Frozen public source guide\n\n"
                + files["discovery/_sources/ai-ml.md"]
            )
        if (
            not text.strip()
            or len(text.encode())
            > newsletter_collection_instructions.MAX_INSTRUCTION_BYTES
        ):
            raise ContentConfigError()
        result.append(
            newsletter_collection_instructions.Instruction(
                identifier, text, contracts.content_hash(text)
            )
        )
    if not 1 <= len(result) <= 8:
        raise ContentConfigError()
    return result


def config_definition(
    snapshot: types.Payload,
) -> newsletter_workflow_definition.WorkflowDefinition:
    """Read the workflow definition from one validated snapshot."""
    return newsletter_workflow_definition.load_definition(
        snapshot["files"]["workflow.yaml"]
    )


def _validate_files(files: object) -> tuple[dict[str, str], dict[str, int]]:
    if (
        not isinstance(files, dict)
        or not len(REQUIRED_FILES) < len(files) <= MAX_FILES
    ):
        raise ContentConfigError()
    if not files.keys() >= REQUIRED_FILES:
        raise ContentConfigError()
    for name, value in files.items():
        if not isinstance(name, str) or not (
            name in REQUIRED_FILES
            or _DIRECTION.fullmatch(name)
            or name in {"discovery/_sources/ai-ml.md", researcher.REGISTRY_FILE}
        ):
            raise ContentConfigError()
        if (
            not isinstance(value, str)
            or not value.strip()
            or "\x00" in value
            or len(value.encode("utf-8")) > MAX_FILE_BYTES
        ):
            raise ContentConfigError()
    selected = cast(dict[str, str], files)
    editorial = _editorial(selected["editorial.yaml"])
    instructions = config_instructions(selected)
    if researcher.REGISTRY_FILE in selected:
        # Optional: without it the researcher node supplies no seeds.
        researcher.validate_registry(
            selected[researcher.REGISTRY_FILE], {i.id for i in instructions}
        )
    _models(selected[MODELS_FILE])
    definition = newsletter_workflow_definition.load_definition(
        selected["workflow.yaml"]
    )
    story_recipe.validate_story_recipe(definition)
    roles = {node.type: node for node in definition.nodes}
    if (
        editorial["max_research_candidates"]
        > roles["deduplicate"].params.get("max_candidates", 30)
        or editorial["max_public_items"]
        > roles["selection"].params.get("max_tasks", 8)
        or editorial["max_deep"] > roles["story_plan"].params.get("max_deep", 4)
    ):
        raise ContentConfigError()
    for node in definition.nodes:
        if node.type == "discovery" and (
            node.map is None or len(instructions) > node.map.max_items
        ):
            raise ContentConfigError()
    email_templates.validate_template(selected["templates/edition.html.j2"])
    return selected, editorial


def build_snapshot(files: Mapping[str, str], revision: str) -> types.Payload:
    """Construct and validate an owned configuration bundle and digest."""
    body: types.Payload = {
        "schema_version": CONFIG_API,
        "revision": revision,
        "files": dict(files),
    }
    body["digest"] = contracts.content_hash(body)
    try:
        body["editorial"] = _editorial(body["files"]["editorial.yaml"])
        return validate_snapshot(body)
    except (KeyError, TypeError, ValueError, yaml.YAMLError, RecursionError):
        raise ContentConfigError() from None


def validate_snapshot(value: object) -> types.Payload:
    """Validate integrity and engine compatibility; return an owned copy."""
    try:
        if not isinstance(value, dict) or set(value) != {
            "schema_version",
            "revision",
            "digest",
            "files",
            "editorial",
        }:
            raise ContentConfigError()
        if (
            type(value["schema_version"]) is not int
            or value["schema_version"] != CONFIG_API
        ):
            raise ContentConfigError()
        if not isinstance(value["revision"], str) or not _REVISION.fullmatch(
            value["revision"]
        ):
            raise ContentConfigError()
        if not isinstance(value["digest"], str) or not _DIGEST.fullmatch(
            value["digest"]
        ):
            raise ContentConfigError()
        encoded = contracts.canonical_json(value)
        if len(encoded.encode()) > MAX_BUNDLE_BYTES:
            raise ContentConfigError()
        expected = contracts.content_hash(
            {key: value[key] for key in ("schema_version", "revision", "files")}
        )
        if expected != value["digest"]:
            raise ContentConfigError()
        _, editorial = _validate_files(value["files"])
        if (
            not isinstance(value["editorial"], dict)
            or value["editorial"] != editorial
        ):
            raise ContentConfigError()
        if any(type(item) is not int for item in value["editorial"].values()):
            raise ContentConfigError()
        return cast(types.Payload, json.loads(encoded))
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        yaml.YAMLError,
        RecursionError,
        OverflowError,
    ):
        raise ContentConfigError() from None


@dataclasses.dataclass(frozen=True)
class LoadedConfig:
    """One validated bundle and where the engine read it from."""

    snapshot: types.Payload
    source: Literal["configmap", "fallback"]


def _real_directory(
    path: pathlib.Path, *, create: bool = False
) -> pathlib.Path:
    path = path.absolute()
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise ContentConfigError()
    if create:
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
    if not path.is_dir():
        raise ContentConfigError()
    return path


def _read_json(path: pathlib.Path, maximum: int = MAX_BUNDLE_BYTES) -> Any:
    if path.is_symlink() or not path.is_file():
        raise ContentConfigError()
    return newsletter_files.read_json(path, maximum)


def _read_mounted_json(
    root: pathlib.Path, name: str, maximum: int = MAX_BUNDLE_BYTES
) -> Any:
    """Read one JSON file under ``root``, allowing in-tree ConfigMap symlinks.

    Kubernetes projects ConfigMap keys as symlinks into ``..data/<key>`` inside
    the mount root. Symlinks that stay strictly inside ``root`` are allowed;
    symlinks escaping ``root`` are rejected.
    """
    candidate = root / name
    resolved = candidate.resolve(strict=True)
    if (
        resolved == root
        or not resolved.is_relative_to(root)
        or not resolved.is_file()
    ):
        raise ContentConfigError()
    return newsletter_files.read_json(resolved, maximum)


def read_snapshot(path: pathlib.Path) -> types.Payload:
    """Read and validate one bounded bundle, rejecting malformed file data."""
    try:
        return validate_snapshot(_read_json(path))
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise ContentConfigError() from None


def load_active(root: pathlib.Path) -> types.Payload:
    """Read and validate ``bundle.json`` from the mounted settings ConfigMap."""
    try:
        real_root = _real_directory(root)
        return validate_snapshot(_read_mounted_json(real_root, BUNDLE_FILE))
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        raise ContentConfigError() from None


def _read_fallback_rows(db: sqlite3.Connection) -> list[str]:
    exists = db.execute(
        "SELECT 1 FROM sqlite_master "
        "WHERE type='table' AND name='collection_workflow_snapshots'"
    ).fetchone()
    if exists is None:
        return []
    rows = db.execute(
        "SELECT json_extract(body, '$.inputs.content_config') "
        "FROM collection_workflow_snapshots ORDER BY rowid DESC LIMIT ?",
        (_FALLBACK_SCAN_LIMIT,),
    ).fetchall()
    return [row[0] for row in rows if isinstance(row[0], str)]


def load_fallback(
    *,
    store: newsletter_store.Store | None = None,
    db: sqlite3.Connection | None = None,
) -> types.Payload:
    """Read the newest valid bundle frozen into a prior workflow run."""
    try:
        if store is not None:
            with store.lock:
                candidates = _read_fallback_rows(store.db)
        elif db is not None:
            candidates = _read_fallback_rows(db)
        else:
            candidates = []
    except sqlite3.DatabaseError:
        raise ContentConfigError() from None
    for raw in candidates:
        try:
            return validate_snapshot(json.loads(raw))
        except (ContentConfigError, ValueError, TypeError, RecursionError):
            continue
    raise ContentConfigError()


def load_with_fallback(
    root: pathlib.Path | None,
    *,
    store: newsletter_store.Store | None = None,
    db: sqlite3.Connection | None = None,
    log: bool = True,
) -> LoadedConfig:
    """Load from the mounted ConfigMap, falling back to the last frozen run."""
    loaded: LoadedConfig | None = None
    if root is not None:
        try:
            loaded = LoadedConfig(load_active(root), "configmap")
        except ContentConfigError:
            loaded = None
    if loaded is None:
        loaded = LoadedConfig(load_fallback(store=store, db=db), "fallback")
    if log:
        record = json.dumps(
            {
                "event": "content_config_loaded",
                "source": loaded.source,
                "revision": loaded.snapshot["revision"],
                "digest": loaded.snapshot["digest"],
            },
            separators=(",", ":"),
        )
        if loaded.source == "fallback":
            _LOGGER.warning(record)
        else:
            _LOGGER.info(record)
    return loaded


def _atomic_json(path: pathlib.Path, value: types.Payload) -> None:
    if path.is_symlink():
        raise ContentConfigError()
    newsletter_files.atomic_write_text(path, contracts.canonical_json(value))


def write_snapshot(path: pathlib.Path, snapshot: types.Payload) -> None:
    """Write a validated bundle to a real existing output directory.

    This authoring operation rejects symlinks anywhere in the output path. It
    does not install or activate the bundle in a service configuration store.
    """
    path = path.absolute()
    _real_directory(path.parent)
    _atomic_json(path, validate_snapshot(snapshot))


def install_snapshot(root: pathlib.Path, snapshot: types.Payload) -> None:
    """Write one validated ``bundle.json`` into a local configuration folder."""
    checked = validate_snapshot(snapshot)
    real_root = _real_directory(root, create=True)
    target = real_root / BUNDLE_FILE
    if target.exists() and not target.is_symlink():
        try:
            if read_snapshot(target) == checked:
                return
        except ContentConfigError:
            pass
    _atomic_json(target, checked)


def build_directory(folder: pathlib.Path, revision: str) -> types.Payload:
    """Read authored configuration, rejecting extra files and symlinks."""
    folder = _real_directory(folder)
    files: dict[str, str] = {}
    for path in folder.rglob("*"):
        if path.is_symlink():
            raise ContentConfigError()
        if path.is_dir():
            continue
        if not path.is_file() or len(files) >= MAX_FILES:
            raise ContentConfigError()
        with path.open("rb") as stream:
            raw = stream.read(MAX_FILE_BYTES + 1)
        if len(raw) > MAX_FILE_BYTES:
            raise ContentConfigError()
        files[path.relative_to(folder).as_posix()] = raw.decode("utf-8")
    return build_snapshot(files, revision)
