"""Owner-only local bootstrap inputs. No secret is accepted through CLI arguments."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import tempfile
from pathlib import Path

_ED_P = (1 << 255) - 19
_ED_D = (-121665 * pow(121666, _ED_P - 2, _ED_P)) % _ED_P
_ED_I = pow(2, (_ED_P - 1) // 4, _ED_P)
_ED_BY = (4 * pow(5, _ED_P - 2, _ED_P)) % _ED_P
_HEX64 = re.compile(r"[0-9a-f]{64}")
_EXAMPLE = Path(__file__).with_name("example.private.json")
# The Newsletter's login for Todofy: its settings and their fields in `integration_credentials`.
REPORT_LOGIN = {"TODO_API_USER": "report_user", "TODO_API_PASSWORD": "report_password"}


def _ed_base_point() -> tuple[int, int, int, int]:
    xx = ((_ED_BY * _ED_BY - 1) * pow(_ED_D * _ED_BY * _ED_BY + 1, _ED_P - 2, _ED_P)) % _ED_P
    x = pow(xx, (_ED_P + 3) // 8, _ED_P)
    if (x * x - xx) % _ED_P != 0:
        x = (x * _ED_I) % _ED_P
    bx = _ED_P - x if x & 1 else x
    return (bx, _ED_BY, 1, (bx * _ED_BY) % _ED_P)


_ED_B = _ed_base_point()


def _ed_add(p1: tuple[int, int, int, int], p2: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _ED_P
    b = ((y1 + x1) * (y2 + x2)) % _ED_P
    c = (2 * _ED_D * t1 * t2) % _ED_P
    d = (2 * z1 * z2) % _ED_P
    e, f, g, h = (b - a) % _ED_P, (d - c) % _ED_P, (d + c) % _ED_P, (b + a) % _ED_P
    return ((e * f) % _ED_P, (g * h) % _ED_P, (f * g) % _ED_P, (e * h) % _ED_P)


def ed25519_public_key(seed_hex: str) -> str:
    """Derive the 32-byte RFC 8032 Ed25519 public key (unpadded base64url) from a 64-hex seed."""
    if not isinstance(seed_hex, str) or _HEX64.fullmatch(seed_hex) is None:
        raise BootstrapError("OPS_FIX_GRANT_KEY_INVALID")
    digest = bytearray(hashlib.sha512(bytes.fromhex(seed_hex)).digest()[:32])
    digest[0] &= 248
    digest[31] &= 63
    digest[31] |= 64
    scalar = int.from_bytes(digest, "little")
    result = (0, 1, 1, 0)
    acc = _ED_B
    while scalar > 0:
        if scalar & 1:
            result = _ed_add(result, acc)
        acc = _ed_add(acc, acc)
        scalar >>= 1
    x, y, z, _ = result
    zi = pow(z, _ED_P - 2, _ED_P)
    rx, ry = (x * zi) % _ED_P, (y * zi) % _ED_P
    encoded = (ry | ((rx & 1) << 255)).to_bytes(32, "little")
    return base64.urlsafe_b64encode(encoded).rstrip(b"=").decode("ascii")


def derived_variables(configured: dict[str, str]) -> dict[str, str]:
    """Non-secret repository variables derived from generated production secrets."""
    seed = configured.get("DASHBOARD_OPS_FIX_GRANT_KEY")
    if not seed:
        return {}
    return {"OPS_FIX_GRANT_PUBLIC_KEY": ed25519_public_key(seed)}


class BootstrapError(ValueError):
    """A fixed diagnostic safe for public logs."""

    def __init__(self, code: str, details: dict | None = None):
        super().__init__(code)
        self.details = details or {}


def placeholders(value: object, path: tuple[str, ...] = ()) -> list[str]:
    """The names of the fields that still hold a `<...>` of the example, whole or as a part of what was filled in."""
    if isinstance(value, dict):
        return [name for key, item in value.items() for name in placeholders(item, (*path, str(key)))]
    if isinstance(value, list):
        return sorted({name for item in value for name in placeholders(item, path)})
    # Only the example's own texts count: a password may well have angle brackets.
    texts = re.findall(r"<[^<>]+>", _EXAMPLE.read_text()) if isinstance(value, str) and "<" in value else []
    return [".".join(path)] if any(text in str(value) for text in texts) else []


def read_document(path: Path, repository: Path) -> dict:
    resolved = path.expanduser().resolve()
    if repository.resolve() == resolved or repository.resolve() in resolved.parents or path.is_symlink():
        raise BootstrapError("PRIVATE_INPUT_PATH_INVALID")
    try:
        info = resolved.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 65536:
            raise BootstrapError("PRIVATE_INPUT_PERMISSIONS_INVALID")
        value = json.loads(resolved.read_text())
    except (OSError, ValueError) as error:
        if isinstance(error, BootstrapError):
            raise
        raise BootstrapError("PRIVATE_INPUT_UNREADABLE") from None
    return value


def read_private(path: Path, repository: Path) -> dict:
    value = read_document(path, repository)
    if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1:
        raise BootstrapError("PRIVATE_INPUT_VERSION_INVALID")
    token_path = value.get("cloudflare_api_token_file")
    if token_path:
        if value.get("cloudflare_api_token") or not isinstance(token_path, str):
            raise BootstrapError("CLOUDFLARE_TOKEN_INPUT_INVALID")
        token_file = Path(token_path).expanduser()
        # API tokens use the existing normal credential file, not a second authentication flow.
        resolved = token_file.resolve()
        if repository.resolve() in resolved.parents or token_file.is_symlink():
            raise BootstrapError("CLOUDFLARE_TOKEN_PATH_INVALID")
        try:
            info = resolved.stat()
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
                or info.st_size > 16384
            ):
                raise BootstrapError("CLOUDFLARE_TOKEN_PERMISSIONS_INVALID")
            token = resolved.read_text().strip()
        except OSError:
            raise BootstrapError("CLOUDFLARE_TOKEN_UNREADABLE") from None
        if not token or any(c.isspace() for c in token):
            raise BootstrapError("CLOUDFLARE_TOKEN_INPUT_INVALID")
        value["cloudflare_api_token"] = token
        # Persisted prepared JSON may contain the token itself, owner-only, never both sources.
        value.pop("cloudflare_api_token_file")
    return value


def write_private(path: Path, value: dict, repository: Path) -> None:
    resolved = path.expanduser().resolve()
    if repository.resolve() == resolved or repository.resolve() in resolved.parents or path.is_symlink():
        raise BootstrapError("PRIVATE_OUTPUT_PATH_INVALID")
    resolved.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(resolved, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        json.dump(value, handle, sort_keys=True)
        handle.write("\n")


def update_private(path: Path, value: dict, repository: Path) -> None:
    """Persist an initialized secret before using it; retries read this same file."""
    read_private(path, repository)
    resolved = path.expanduser().resolve()
    descriptor, temporary = tempfile.mkstemp(prefix=".bootstrap-", dir=resolved.parent)
    try:
        with os.fdopen(descriptor, "w") as handle:
            json.dump(value, handle, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, resolved)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def generated_secrets(value: dict, *, generate: bool = True) -> dict:
    """Reuse persisted keys, including old application keys; generate only missing ones."""
    configured = value.get("github_secrets", {})
    if not isinstance(configured, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in configured.items()
    ):
        raise BootstrapError("GITHUB_SECRETS_INVALID")
    retired = {
        prefix + "_CSRF_SIGNING_KEY"
        for prefix in ("DASHBOARD", "LINKS", "WATCH", "MAILSORT", "RECALL", "BRIEF", "TASKS", "TODOFY", "MODEL_ROUTER")
    }
    result = {name: value for name, value in configured.items() if name not in retired}
    reuse_worker_secrets(value, result)
    reuse_vps_secrets(value, result)
    if generate:
        generate_missing(value, result)
    owner_identity(value, result, generate=generate)
    if value.get("cloudflare_api_token"):
        result["CF_API_TOKEN"] = value["cloudflare_api_token"]
    if value.get("infra_state_passphrase"):
        result["INFRA_STATE_PASSPHRASE"] = value["infra_state_passphrase"]
    if value.get("infra_values"):
        result["INFRA_TFVARS"] = json.dumps(value["infra_values"], separators=(",", ":"))
    return result


def reuse_worker_secrets(value: dict, result: dict[str, str]) -> None:
    """Keys a Worker binding already holds become their <PREFIX>_<NAME> GitHub secret."""
    worker_values = value.get("worker_secrets", {})
    if not isinstance(worker_values, dict):
        raise BootstrapError("WORKER_SECRETS_INVALID")
    for worker, bindings in worker_values.items():
        if not isinstance(bindings, dict):
            raise BootstrapError("WORKER_SECRETS_INVALID")
        if not isinstance(worker, str):
            raise BootstrapError("WORKER_SECRETS_INVALID")
        prefix = {"home": "DASHBOARD", "ziyixi-website": "WEBSITE", "ziyixi-notion-publish": "WEBSITE_RELAY"}.get(
            worker, worker.upper().replace("-", "_")
        )
        for name, item in bindings.items():
            if name in {
                "CREDENTIAL_KEY",
                "BACKUP_TOKEN",
                "BACKUP_RECEIPT_KEY",
                "REPORT_HMAC_KEY",
                "CF_ANALYTICS_TOKEN",
                "RECEIVE_ADDRESS",
                "MAIL_WEBHOOK_TOKEN_SHA256",
                "OPS_FIX_GRANT_KEY",
                "REPAIR_WAKE_TOKEN",
            }:
                source = prefix + "_" + name
                if source in result and result[source] != item:
                    raise BootstrapError("WORKER_SECRET_CONSUMER_MISMATCH")
                result.setdefault(source, item)


def reuse_vps_secrets(value: dict, result: dict[str, str]) -> None:
    """Tokens the VPS environments already hold, and the fleet's report key."""
    previous = value.get("vps", {})
    if not isinstance(previous, dict):
        raise BootstrapError("VPS_PRIVATE_INPUT_INVALID")
    for field in ("newsletter_env", "trigger_env"):
        existing = previous.get(field, {})
        if not isinstance(existing, dict) or any(
            not isinstance(k, str) or not isinstance(v, str) for k, v in existing.items()
        ):
            raise BootstrapError("VPS_PRIVATE_INPUT_INVALID")
        for name in (
            "NEWSLETTER_EDITOR_TOKEN",
            "NEWSLETTER_SEND_TOKEN",
            "NEWSLETTER_MONITOR_TOKEN",
        ):
            if name in existing:
                result.setdefault(name, existing[name])
    if previous.get("fleet_key"):
        result.setdefault("FLEET_REPORT_HMAC_KEY", previous["fleet_key"])


def generate_missing(value: dict, result: dict[str, str]) -> None:
    """The integration credentials (kept in `value`) with their digests, and every missing token and key."""
    integration = value.setdefault("integration_credentials", {})
    if not isinstance(integration, dict):
        raise BootstrapError("INTEGRATION_CREDENTIALS_INVALID")
    # A digest taken over is of the token the restored Mail Hero sends: another token beside it would open nothing.
    if "TODOFY_MAIL_WEBHOOK_TOKEN_SHA256" not in result:
        integration.setdefault("mail_webhook_token", secrets.token_urlsafe(32))
    newsletter = value.get("vps", {}).get("newsletter_env", {})
    for name, field in REPORT_LOGIN.items():
        if name in newsletter and integration.setdefault(field, newsletter[name]) != newsletter[name]:
            raise BootstrapError("INTEGRATION_CREDENTIAL_MISMATCH", {"name": name})
    integration.setdefault("report_user", "newsletter")
    integration.setdefault("report_password", secrets.token_urlsafe(32))
    if any(not isinstance(item, str) or not item for item in integration.values()):
        raise BootstrapError("INTEGRATION_CREDENTIALS_INVALID")
    held = {"TODOFY_REPORT_BASIC_AUTH_SHA256": integration["report_user"] + ":" + integration["report_password"]}
    if "mail_webhook_token" in integration:
        held["TODOFY_MAIL_WEBHOOK_TOKEN_SHA256"] = integration["mail_webhook_token"]
    for name, item in held.items():
        digest = hashlib.sha256(item.encode()).hexdigest()
        # Todofy may accept several (its env.ts `csv`); a login or token it accepts none of would open nothing.
        if digest not in [accepted.strip().lower() for accepted in result.setdefault(name, digest).split(",")]:
            raise BootstrapError("INTEGRATION_CREDENTIAL_MISMATCH", {"name": name})
    for name in (
        "NEWSLETTER_EDITOR_TOKEN",
        "NEWSLETTER_SEND_TOKEN",
        "NEWSLETTER_MONITOR_TOKEN",
        "MAIL_HERO_BACKUP_TOKEN",
    ):
        if not result.get(name):
            result[name] = secrets.token_urlsafe(32)
    for name in (
        "FLEET_REPORT_HMAC_KEY",
        "MAIL_HERO_CREDENTIAL_KEY",
        "MAIL_HERO_BACKUP_RECEIPT_KEY",
        "DASHBOARD_OPS_FIX_GRANT_KEY",
    ):
        if not result.get(name):
            result[name] = secrets.token_hex(32)


def owner_identity(value: dict, result: dict[str, str], *, generate: bool) -> None:
    """The owner's Access identity and the mail receive address, from the infra values, when generating."""
    owner = value.get("infra_values", {}).get("access_owner_emails", [])
    if generate and isinstance(owner, list) and owner:
        for prefix in ("DASHBOARD", "FLEET", "MAIL_HERO", "TODOFY"):
            result.setdefault(prefix + "_ACCESS_OWNER", owner[0])
            if len(owner) > 1:
                result.setdefault(prefix + "_ACCESS_OWNER_ALIASES", ",".join(owner[1:]))
    receive = value.get("infra_values", {}).get("mail_receive_address")
    if generate and receive:
        if result.get("MAIL_HERO_RECEIVE_ADDRESS", receive) != receive:
            raise BootstrapError("RECEIVE_ADDRESS_CONSUMER_MISMATCH")
        result.setdefault("MAIL_HERO_RECEIVE_ADDRESS", receive)


def vps_credentials(value: dict, configured: dict[str, str], services_connector: str) -> dict:
    previous = value.get("vps", {})
    if not isinstance(previous, dict):
        raise BootstrapError("VPS_PRIVATE_INPUT_INVALID")
    required = {
        "NEWSLETTER_EDITOR_TOKEN",
        "NEWSLETTER_SEND_TOKEN",
        "NEWSLETTER_MONITOR_TOKEN",
        "FLEET_REPORT_HMAC_KEY",
    }
    if required - set(configured):
        raise BootstrapError("VPS_EXISTING_KEYS_REQUIRED")
    # Read the installer’s current allowlist before copying settings from an older input.
    root = Path(__file__).resolve().parents[2]
    sys.path.insert(0, str(root / "tools/vps-bootstrap"))
    from prepare import allowed_keys

    allowed = allowed_keys(root)
    newsletter = {
        name: item for name, item in previous.get("newsletter_env", {}).items() if name in allowed["newsletter"]
    }
    integration = value.get("integration_credentials", {})
    for name, field in REPORT_LOGIN.items():
        if field in integration and newsletter.setdefault(name, integration[field]) != integration[field]:
            raise BootstrapError("VPS_SECRET_CONSUMER_MISMATCH")
    for variable in ("NEWSLETTER_EDITOR_TOKEN", "NEWSLETTER_SEND_TOKEN", "NEWSLETTER_MONITOR_TOKEN"):
        newsletter.setdefault(variable, configured[variable])
        if newsletter[variable] != configured[variable]:
            raise BootstrapError("VPS_SECRET_CONSUMER_MISMATCH")
    trigger = {
        **{name: item for name, item in previous.get("trigger_env", {}).items() if name in allowed["trigger"]},
        "NEWSLETTER_EDITOR_TOKEN": newsletter["NEWSLETTER_EDITOR_TOKEN"],
        "NEWSLETTER_SEND_TOKEN": newsletter["NEWSLETTER_SEND_TOKEN"],
    }
    fleet_key = previous.get("fleet_key", configured["FLEET_REPORT_HMAC_KEY"])
    if fleet_key != configured["FLEET_REPORT_HMAC_KEY"]:
        raise BootstrapError("VPS_SECRET_CONSUMER_MISMATCH")
    return {
        "schema_version": 1,
        "newsletter_env": newsletter,
        "trigger_env": trigger,
        "fleet_key": fleet_key,
        "services_connector_token": services_connector,
        "old_paths": previous.get("old_paths", {}),
    }
