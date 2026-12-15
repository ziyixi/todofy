"""Content-free host converge observation from root's status directory (contracts/host-converge-v1).

Reads only `status/protocol`, `status/status.json`, `status/arm.json` and `status/arm-refusal.json`
through the read-only mount of `/var/lib/personal-cloud/host-converge`, without following symlinks or
exceeding the contract caps. Never reads `request/` or `state/` and never transmits `root_nonce`."""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..deployment import host_files, host_protocol

MOUNT_DIRECTORY = Path("/host-converge")
PROTOCOL_LIMIT = 64
ARM_LIMIT = 16 * 1024

ARM_KEYS = frozenset(
    {
        "cleared",
        "epoch",
        "floor_epoch",
        "floor_sequence",
        "mode",
        "protocol",
        "sequence",
        "source_sha",
        "unverified",
        "updated",
    }
)
ARM_MODES = frozenset({"first", "repair"})
ARM_CLEARED = frozenset({"CONVERGE_ROLLBACK_INCOMPLETE", "HOST_STATE_INVALID", "STAGE_MISSING"})
ARM_FIELD = re.compile(r"[a-z_]{1,32}")

ARM_REFUSAL_KEYS = frozenset({"code", "protocol", "refused", "sequence", "source_sha", "updated"})
ARM_REFUSAL_CODES = frozenset(
    {
        "ARM_BASELINE_UNKNOWN",
        "ARM_BOOTSTRAP_STATE_INVALID",
        "ARM_COMPLETION_MARKER_INVALID",
        "ARM_CONFIG_MISMATCH",
        "ARM_CONVERGE_STATE_PRESENT",
        "ARM_NODE_ADDRESS_REVIEW_REQUIRED",
        "ARM_NODE_MISMATCH",
        "ARM_OS_UNSUPPORTED",
    }
)
ARM_REFUSAL_CATEGORIES = frozenset(
    {
        "agent_binary",
        "connector_copy",
        "k3s_binary",
        "k3s_config",
        "k3s_unit",
        "legacy_unit",
        "observer_profile",
        "slot_unit",
        "upgrade_path_unit",
        "upgrade_service_unit",
    }
)


def _natural(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def _valid_updated(value: object) -> str | None:
    if not isinstance(value, str) or host_protocol.UPDATED.fullmatch(value) is None:
        return None
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except ValueError:
        return None
    return parsed.isoformat().replace("+00:00", "Z")


def _agent_wire(raw: bytes | None) -> dict[str, Any] | None:
    status = host_protocol.parse_status(raw)
    if status is None or max(status.epoch, status.sequence, status.retry_streak) > host_protocol.INT32:
        return None
    out: dict[str, Any] = {
        "state": status.state,
        "retry_streak": status.retry_streak,
        "update_time": status.updated.isoformat().replace("+00:00", "Z"),
    }
    for key, val in (
        ("code", status.code),
        ("detail", status.detail),
        ("lockout", status.lockout),
        ("request_id", status.request_id),
        ("target", status.target),
        ("source_sha", status.source_sha),
    ):
        if val:
            out[key] = val
    if status.epoch:
        out["epoch"] = status.epoch
    if status.sequence:
        out["sequence"] = status.sequence
    return out


def _unique_strings(value: object, *, limit: int, check: Any) -> list[str] | None:
    if not isinstance(value, list) or len(value) > limit:
        return None
    seen: set[str] = set()
    out: list[str] = []
    for item in value:
        if not isinstance(item, str) or item in seen or not check(item):
            return None
        seen.add(item)
        out.append(item)
    return out


def _arm_wire(raw: bytes | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != ARM_KEYS or value["protocol"] != host_protocol.PROTOCOL:
        return None
    if value["mode"] not in ARM_MODES:
        return None
    if not all(
        _natural(value[k], 1, host_protocol.INT32) for k in ("epoch", "sequence", "floor_epoch", "floor_sequence")
    ):
        return None
    if not isinstance(value["source_sha"], str) or host_protocol.SHA.fullmatch(value["source_sha"]) is None:
        return None
    cleared = _unique_strings(value["cleared"], limit=3, check=lambda s: s in ARM_CLEARED)
    unverified = _unique_strings(value["unverified"], limit=16, check=lambda s: ARM_FIELD.fullmatch(s) is not None)
    updated = _valid_updated(value["updated"])
    if cleared is None or unverified is None or updated is None:
        return None
    out: dict[str, Any] = {
        "mode": value["mode"],
        "epoch": value["epoch"],
        "sequence": value["sequence"],
        "source_sha": value["source_sha"],
        "floor_epoch": value["floor_epoch"],
        "floor_sequence": value["floor_sequence"],
        "update_time": updated,
    }
    if cleared:
        out["cleared"] = cleared
    if unverified:
        out["unverified"] = unverified
    return out


def _refused_items(value: object) -> list[dict[str, str]] | None:
    if not isinstance(value, list) or len(value) > 16:
        return None
    items: list[dict[str, str]] = []
    for entry in value:
        if not isinstance(entry, dict) or set(entry) != {"category", "sha256"}:
            return None
        category, digest = entry["category"], entry["sha256"]
        if category not in ARM_REFUSAL_CATEGORIES or not isinstance(digest, str):
            return None
        if digest != "" and host_protocol.SHA256.fullmatch(digest) is None:
            return None
        row: dict[str, str] = {"category": category}
        if digest:
            row["sha256"] = digest
        items.append(row)
    return items


def _arm_refusal_wire(raw: bytes | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != ARM_REFUSAL_KEYS or value["protocol"] != host_protocol.PROTOCOL:
        return None
    if value["code"] not in ARM_REFUSAL_CODES:
        return None
    if not _natural(value["sequence"], 1, host_protocol.INT32):
        return None
    if not isinstance(value["source_sha"], str) or host_protocol.SHA.fullmatch(value["source_sha"]) is None:
        return None
    refused = _refused_items(value["refused"])
    updated = _valid_updated(value["updated"])
    if refused is None or updated is None:
        return None
    out: dict[str, Any] = {
        "code": value["code"],
        "sequence": value["sequence"],
        "source_sha": value["source_sha"],
        "update_time": updated,
    }
    if refused:
        out["refused"] = refused
    return out


def host_converge_status(mount: Path = MOUNT_DIRECTORY) -> dict[str, Any] | None:
    """Bounded host converge observation from `mount/status/`, or None when `mount` is absent."""
    if not mount.is_dir():
        return None
    status_dir = mount / "status"
    armed = host_files.read(status_dir / "protocol", PROTOCOL_LIMIT) == host_protocol.MARKER
    out: dict[str, Any] = {"armed": armed}
    if (agent := _agent_wire(host_files.read(status_dir / "status.json", host_protocol.STATUS_LIMIT))) is not None:
        out["agent"] = agent
    if (arm := _arm_wire(host_files.read(status_dir / "arm.json", ARM_LIMIT))) is not None:
        out["arm"] = arm
    if (refusal := _arm_refusal_wire(host_files.read(status_dir / "arm-refusal.json", ARM_LIMIT))) is not None:
        out["arm_refusal"] = refusal
    return out
