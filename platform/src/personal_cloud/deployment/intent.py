"""The VPS runtime's declared desired state (platform/intent.toml), which the release daemon converges toward."""

import tomllib
from dataclasses import dataclass
from importlib.resources import files

# The Deployments a convergence remedy may restart: the daemon's own namespace, never the daemon itself.
RESTARTABLE = frozenset({"codex-gateway", "newsletter"})


@dataclass(frozen=True)
class Intent:
    retry_seconds: int
    rollback_after: int
    drain_wait_seconds: int
    drain_stale_seconds: int
    drain_restart: tuple[str, ...]
    rollout_poll_seconds: int
    # Whether StartHostConverge starts attempts (host_converge.py); off only by declaration.
    host_converge: bool = False


def _table(value: object, keys: set[str]) -> dict:
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError("invalid_intent")
    return value


def _bounded(value: object, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError("invalid_intent")
    return value


def parse(text: str) -> Intent:
    """The intent, or ValueError("invalid_intent") for anything but the exact declared shape."""
    if len(text) > 16 * 1024:
        raise ValueError("invalid_intent")
    try:
        value = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        raise ValueError("invalid_intent") from None
    _table(value, {"version", "release", "drain", "rollout", "host_converge"})
    if value["version"] != 1 or type(value["version"]) is not int:
        raise ValueError("invalid_intent")
    release = _table(value["release"], {"retry_seconds", "rollback_after"})
    drain = _table(value["drain"], {"wait_seconds", "stale_seconds", "restart"})
    rollout = _table(value["rollout"], {"poll_seconds"})
    host = _table(value["host_converge"], {"enabled"})
    if type(host["enabled"]) is not bool:
        raise ValueError("invalid_intent")
    restart = drain["restart"]
    if (
        not isinstance(restart, list)
        or not 1 <= len(restart) <= len(RESTARTABLE)
        or len(set(restart)) != len(restart)
        or not all(isinstance(name, str) and name in RESTARTABLE for name in restart)
    ):
        raise ValueError("invalid_intent")
    wait = _bounded(drain["wait_seconds"], 60, 7200)
    stale = _bounded(drain["stale_seconds"], 60, 7200)
    # A remedy that waited longer than the drain itself would never run before the release stops.
    if stale >= wait:
        raise ValueError("invalid_intent")
    return Intent(
        retry_seconds=_bounded(release["retry_seconds"], 60, 86400),
        rollback_after=_bounded(release["rollback_after"], 1, 10),
        drain_wait_seconds=wait,
        drain_stale_seconds=stale,
        drain_restart=tuple(restart),
        rollout_poll_seconds=_bounded(rollout["poll_seconds"], 30, 3600),
        host_converge=host["enabled"],
    )


def load() -> Intent:
    """The intent the image bakes beside the package."""
    return parse(files("personal_cloud").joinpath("intent.toml").read_text())
