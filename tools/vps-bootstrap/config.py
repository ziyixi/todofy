"""Strict, bounded bootstrap inputs; diagnostics never contain a value or secret."""

import base64
import hashlib
import json
import os
import re
import stat
from pathlib import Path
from typing import NoReturn


class BootstrapError(RuntimeError):
    """A fixed safe error code, without paths, credentials or upstream output."""


def fail(code: str) -> NoReturn:
    raise BootstrapError(code)


def require(condition: object, code: str) -> None:
    """`fail` unless `condition`; where the type checker must learn from the check, `if not ...: fail(...)`."""
    if not condition:
        fail(code)


def read_json(path: str | Path, limit: int = 262144, *, private: bool = False) -> dict:
    path = Path(path)
    require(path.is_file() and not path.is_symlink(), "INPUT_FILE_INVALID")
    attributes = path.stat()
    require(attributes.st_size <= limit, "INPUT_FILE_TOO_LARGE")
    if private:
        owners = {0, os.getuid()}
        sudo_uid = os.environ.get("SUDO_UID", "")
        if sudo_uid.isdigit():
            owners.add(int(sudo_uid))
        require(
            attributes.st_uid in owners and stat.S_IMODE(attributes.st_mode) & 0o077 == 0,
            "CREDENTIAL_FILE_NOT_PRIVATE",
        )
    try:
        value = json.loads(path.read_text())
    except (OSError, UnicodeError, ValueError):
        raise BootstrapError("INPUT_JSON_INVALID") from None
    require(isinstance(value, dict), "INPUT_JSON_INVALID")
    return value


def checksum(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


# The largest file the installer reads from a bundle; the bundle build refuses a larger host agent.
BUNDLE_FILE_BYTES = 16777216


def load_bundle(directory: str | Path) -> dict:
    directory = Path(directory)
    value = read_json(directory / "manifest.json")
    require(
        set(value) == {"schema_version", "source_sha", "profile", "images", "files"},
        "BUNDLE_FIELDS_INVALID",
    )
    require(
        value["schema_version"] == 1 and type(value["schema_version"]) is int,
        "BUNDLE_VERSION_INVALID",
    )
    require(
        isinstance(value["source_sha"], str) and re.fullmatch(r"[0-9a-f]{40}", value["source_sha"]),
        "BUNDLE_SHA_INVALID",
    )
    profile = value["profile"]
    require(
        isinstance(profile, dict)
        and set(profile)
        == {
            "namespace",
            "state_root",
            "observer_node_key",
            "fleet_host",
            "runtime_host",
            "repository",
        },
        "BUNDLE_PROFILE_INVALID",
    )
    for name in ("namespace", "observer_node_key"):
        require(
            isinstance(profile[name], str) and re.fullmatch(r"[a-z][a-z0-9-]{0,62}", profile[name]),
            "BUNDLE_PROFILE_INVALID",
        )
    require(
        isinstance(profile["state_root"], str)
        and re.fullmatch(r"/(srv|var/lib)/[a-z][a-z0-9-]{0,62}", profile["state_root"]),
        "BUNDLE_PROFILE_INVALID",
    )
    for name in ("fleet_host", "runtime_host"):
        require(
            isinstance(profile[name], str) and re.fullmatch(r"[a-z0-9.-]{3,253}", profile[name]),
            "BUNDLE_PROFILE_INVALID",
        )
    require(
        isinstance(profile["repository"], str) and re.fullmatch(r"[a-z0-9-]+/[a-z0-9_.-]+", profile["repository"]),
        "BUNDLE_PROFILE_INVALID",
    )
    files = value["files"]
    # The installer's modules, the units, the pins and, since host-converge-v1, the host agent with its units, trust
    # policy, sequence and arm baseline: well under the cap, which only bounds what the installer reads.
    require(isinstance(files, dict) and 10 <= len(files) <= 64, "BUNDLE_FILES_INVALID")
    for relative, expected in files.items():
        require(
            isinstance(relative, str) and re.fullmatch(r"(?:installer/|units/)?[a-z0-9_@.-]+", relative),
            "BUNDLE_FILES_INVALID",
        )
        require(
            isinstance(expected, str) and re.fullmatch(r"[0-9a-f]{64}", expected),
            "BUNDLE_FILES_INVALID",
        )
        path = directory / relative
        require(
            path.is_file() and not path.is_symlink() and not path.parent.is_symlink(),
            "BUNDLE_FILE_INVALID",
        )
        require(
            path.stat().st_size <= BUNDLE_FILE_BYTES and checksum(path) == expected,
            "BUNDLE_HASH_MISMATCH",
        )
    required = {
        "foundation.json",
        "runtime.json",
        "versions.json",
        "allowedkeys.json",
        "units/k3s.service",
        "units/k3s-config.yaml",
        "units/cloudflared-platform.service",
        "units/firewall.v4",
        "units/firewall.v6",
    }
    require(required <= set(files), "BUNDLE_FILES_MISSING")
    versions = read_json(directory / "versions.json")
    require(
        type(versions.get("version")) is int and versions["version"] == 1,
        "VERSIONS_INVALID",
    )
    pinned = versions.get("k3s", {})
    base_fields = {"version", "linux_amd64_sha256"}
    runtime_fields = {"linux_amd64_data_sha256", "linux_amd64_runtime_sha256"}
    require(
        isinstance(pinned, dict) and set(pinned) in (base_fields, base_fields | runtime_fields),
        "VERSIONS_INVALID",
    )
    require(
        isinstance(pinned["version"], str)
        and re.fullmatch(r"v1\.[0-9]{1,2}\.[0-9]{1,2}\+k3s[0-9]+", pinned.get("version", "")),
        "VERSIONS_INVALID",
    )
    require(
        all(
            isinstance(pinned[name], str) and re.fullmatch(r"[0-9a-f]{64}", pinned[name])
            for name in set(pinned) - {"version"}
        ),
        "VERSIONS_INVALID",
    )
    connector = versions.get("cloudflared", {})
    require(
        isinstance(connector, dict) and set(connector) == {"version", "linux_amd64_sha256"},
        "VERSIONS_INVALID",
    )
    version = connector["version"]
    require(
        isinstance(version, str) and re.fullmatch(r"20[0-9]{2}\.(?:[1-9]|1[0-2])\.[0-9]{1,2}", version),
        "VERSIONS_INVALID",
    )
    require(tuple(map(int, version.split("."))) >= (2025, 4, 0), "VERSIONS_INVALID")
    require(
        isinstance(connector["linux_amd64_sha256"], str)
        and re.fullmatch(r"[0-9a-f]{64}", connector["linux_amd64_sha256"]),
        "VERSIONS_INVALID",
    )
    return value


def operations_keys(text: str) -> bool:
    """PLATFORM_OPS_PUBLIC_KEYS as the daemon reads it: 1 to 4 {key_id: unpadded base64url raw Ed25519 key}."""
    try:
        keys = json.loads(text) if len(text.encode()) <= 4096 else None
    except ValueError:
        return False
    return (
        isinstance(keys, dict)
        and 1 <= len(keys) <= 4
        and all(
            re.fullmatch(r"[a-z][a-z0-9_]{0,47}", key_id)
            and isinstance(encoded, str)
            and re.fullmatch(r"[A-Za-z0-9_-]{43}", encoded)
            and base64.urlsafe_b64encode(base64.urlsafe_b64decode(encoded + "=")).decode().rstrip("=") == encoded
            for key_id, encoded in keys.items()
        )
    )


def credentials(path: str | Path, allowed: dict) -> dict:
    value = read_json(path, private=True)
    # Older recovery artifacts may carry the retired gateway environment; services_connector_token is optional
    # while clusters transition to the in-cluster data-plane tunnel.
    require(
        set(value) - {"codex_gateway_env", "services_connector_token"}
        == {
            "schema_version",
            "newsletter_env",
            "trigger_env",
            "platform_env",
            "fleet_key",
            "connector_token",
            "old_paths",
        },
        "CREDENTIAL_FIELDS_INVALID",
    )
    require(
        type(value["schema_version"]) is int and value["schema_version"] == 1,
        "CREDENTIAL_VERSION_INVALID",
    )
    environments = (
        ("newsletter_env", "newsletter"),
        ("trigger_env", "trigger"),
        ("platform_env", "platform"),
    )
    for field, application in environments:
        variables = value[field]
        require(
            isinstance(variables, dict) and set(variables) <= set(allowed[application]),
            "CREDENTIAL_ENV_INVALID",
        )
        for name, item in variables.items():
            require(
                name not in {"PATH", "HOME", "PYTHONPATH", "PYTHONHOME", "OPENAI_API_KEY"}
                and not name.startswith("LD_")
                and name not in set(allowed["controlled"])
                and isinstance(item, str)
                and len(item) <= 16384
                and "\x00" not in item,
                "CREDENTIAL_ENV_INVALID",
            )
    token = value["platform_env"].get("PLATFORM_DEPLOY_TOKEN", "")
    monitor = value["newsletter_env"].get("NEWSLETTER_MONITOR_TOKEN", "")
    require(
        32 <= len(token) <= 512 and not any(c.isspace() for c in token),
        "PLATFORM_CREDENTIAL_INVALID",
    )
    require(
        32 <= len(monitor) <= 512 and not any(c.isspace() for c in monitor),
        "MONITOR_CREDENTIAL_INVALID",
    )
    require(
        monitor != token
        and monitor
        not in {
            value["newsletter_env"].get("NEWSLETTER_EDITOR_TOKEN"),
            value["newsletter_env"].get("NEWSLETTER_SEND_TOKEN"),
        },
        "MONITOR_IDENTITY_NOT_DISTINCT",
    )
    send = value["newsletter_env"].get("NEWSLETTER_SEND_TOKEN", "")
    require(
        32 <= len(send) <= 512 and not any(c.isspace() for c in send),
        "NEWSLETTER_SEND_CREDENTIAL_INVALID",
    )
    editor = value["newsletter_env"].get("NEWSLETTER_EDITOR_TOKEN", "")
    require(
        24 <= len(editor) <= 512 and not any(c.isspace() for c in editor),
        "NEWSLETTER_EDITOR_CREDENTIAL_INVALID",
    )
    require(editor != send, "NEWSLETTER_EDITOR_IDENTITY_NOT_DISTINCT")
    require(token != send, "PLATFORM_IDENTITY_NOT_DISTINCT")
    # The optional operations channel: Newsletter checks its token whenever it is set, and the daemon
    # (deployment/ops_commands.py) all three settings once PLATFORM_OPS_TOKEN is set; either refuses to start.
    machine = {token, monitor, send, editor}
    operations = value["newsletter_env"].get("NEWSLETTER_OPS_TOKEN", "")
    if operations:
        require(
            24 <= len(operations) <= 512 and not any(c.isspace() for c in operations),
            "NEWSLETTER_OPERATIONS_CREDENTIAL_INVALID",
        )
        require(operations not in machine, "OPERATIONS_IDENTITY_NOT_DISTINCT")
    platform_operations = value["platform_env"].get("PLATFORM_OPS_TOKEN", "")
    if platform_operations:
        require(
            operations and 24 <= len(platform_operations) <= 512 and not any(c.isspace() for c in platform_operations),
            "PLATFORM_OPERATIONS_CREDENTIAL_INVALID",
        )
        require(
            platform_operations not in machine | {operations},
            "OPERATIONS_IDENTITY_NOT_DISTINCT",
        )
        require(
            operations_keys(value["platform_env"].get("PLATFORM_OPS_PUBLIC_KEYS", "")),
            "PLATFORM_OPERATIONS_KEYS_INVALID",
        )
    require(
        value["trigger_env"].get("NEWSLETTER_SEND_TOKEN") == send
        and value["trigger_env"].get("NEWSLETTER_EDITOR_TOKEN")
        == value["newsletter_env"].get("NEWSLETTER_EDITOR_TOKEN"),
        "TRIGGER_CREDENTIAL_MISMATCH",
    )
    require(
        isinstance(value["fleet_key"], str) and re.fullmatch(r"[0-9a-fA-F]{64}", value["fleet_key"]),
        "FLEET_CREDENTIAL_INVALID",
    )
    require(
        isinstance(value["connector_token"], str)
        and 24 <= len(value["connector_token"]) <= 16384
        and not any(c.isspace() for c in value["connector_token"]),
        "CONNECTOR_CREDENTIAL_INVALID",
    )
    if "services_connector_token" in value:
        services_token = value["services_connector_token"]
        require(
            isinstance(services_token, str)
            and 24 <= len(services_token) <= 16384
            and not any(c.isspace() for c in services_token),
            "SERVICES_CONNECTOR_CREDENTIAL_INVALID",
        )
    require(
        isinstance(value["old_paths"], dict) and set(value["old_paths"]) <= {"data", "auth", "config"},
        "OLD_PATHS_INVALID",
    )
    for old_path in value["old_paths"].values():
        require(
            isinstance(old_path, str)
            and old_path.startswith(("/srv/", "/opt/", "/var/lib/", "/home/"))
            and not {"..", ".ssh", ".gnupg"} & set(Path(old_path).parts),
            "OLD_PATHS_INVALID",
        )
    return value
