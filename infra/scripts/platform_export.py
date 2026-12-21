"""Encrypt the new platform credentials to an owner-held HPKE (MLKEM768-X25519) recipient.

Only the encrypted artifact leaves the runner. This module never emits a secret or a raw
provider response, and does not need a GitHub token with permission to write secrets.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from infra_state import Session


class ExportFailed(RuntimeError):
    """The export failed without revealing credentials."""


# Each sensitive output's encrypted artifact (infra-apply.yml uploads each one). Every output but platform_bootstrap is
# one machine identity: its service token with the Access application that admits it.
ARTIFACTS = {
    "platform_bootstrap": "platform-bootstrap.hpke",
    "platform_services_bootstrap": "platform-services-bootstrap.hpke",
    "codex_gateway_bootstrap": "codex-gateway-bootstrap.hpke",
    "k3s_api_bootstrap": "k3s-api-bootstrap.hpke",
    "kv_store_bootstrap": "kv-store-bootstrap.hpke",
    "personal_mcp_automation_bootstrap": "personal-mcp-automation-bootstrap.hpke",
    "personal_mcp_ops_bootstrap": "personal-mcp-ops-bootstrap.hpke",
    "platform_ops_bootstrap": "platform-ops-bootstrap.hpke",
    "tasks_mac_bootstrap": "tasks-mac-bootstrap.hpke",
}

RECIPIENT_HEADER = "-----BEGIN TODOFY HPKE MLKEM768-X25519 PUBLIC KEY-----"
RECIPIENT_FOOTER = "-----END TODOFY HPKE MLKEM768-X25519 PUBLIC KEY-----"
RECIPIENT_KEY_BYTES = 1216
ENVELOPE_MAGIC = b"TODOFY-HPKE-V1\n"
REPO = Path(__file__).resolve().parents[2]
_HPKE_TOOL_CACHE: dict[str, str] = {}

# The dispatch's export_handoff input ("true" or "false"; infra-apply.yml passes it as is). Anything but empty or
# "false" asks for an export, so an unexpected value fails closed.
EXPORT_ENV = "INFRA_EXPORT_HANDOFF"
# The dispatch's expected SHA-256 fingerprint of the raw HPKE public key bytes (as `hpke-tool fingerprint` or
# `hpke-tool public` prints it, colons optional). Every export needs it: without one, without a recipient key, or with
# a key of another fingerprint, the export is refused before anything is read.
FINGERPRINT_ENV = "VPS_BOOTSTRAP_CERT_SHA256"
RECIPIENT_SHA256_REQUIRED = "PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED"
RECIPIENT_MISSING = "PLATFORM_EXPORT_RECIPIENT_MISSING"
RECIPIENT_MISMATCH = "PLATFORM_EXPORT_RECIPIENT_MISMATCH"


def decode_recipient(pem_text: str) -> bytes:
    """Strictly decode a PEM-framed MLKEM768-X25519 public key into its 1216 raw bytes."""
    if not isinstance(pem_text, str) or len(pem_text) > 8192:
        raise ValueError("invalid recipient size")
    lines = [line.strip() for line in pem_text.strip().splitlines()]
    if len(lines) < 3 or lines[0] != RECIPIENT_HEADER or lines[-1] != RECIPIENT_FOOTER:
        raise ValueError("invalid recipient PEM framing")
    body = "".join(lines[1:-1])
    if not body or ":" in body:
        raise ValueError("invalid recipient PEM body")
    try:
        raw = base64.b64decode(body.encode("ascii"), validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as error:
        raise ValueError("invalid recipient base64") from error
    if len(raw) != RECIPIENT_KEY_BYTES:
        raise ValueError("invalid recipient key length")
    return raw


def recipient_fingerprint(pem_text: str) -> str:
    """Lowercase SHA-256 hex digest of the recipient's raw MLKEM768-X25519 public key bytes."""
    return hashlib.sha256(decode_recipient(pem_text)).hexdigest()


def export_requested(env: dict[str, str]) -> bool:
    """Whether this run asks for the handoff: the dispatch's export_handoff, or a recipient key in the environment
    (infra-apply.yml passes VPS_BOOTSTRAP_CERT only for export_handoff)."""
    flag = env.get(EXPORT_ENV, "").strip().lower()
    return flag not in ("", "false") or bool(env.get("VPS_BOOTSTRAP_CERT", ""))


def recipient_problem(env: dict[str, str]) -> str | None:
    """The fixed code that stops a requested export, or None.

    A requested export must name the fingerprint it expects (PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED when it names
    none) and have a recipient key in VPS_BOOTSTRAP_CERT (PLATFORM_EXPORT_RECIPIENT_MISSING when the production
    variable is empty, as after a fresh rebuild until the owner sets it); PLATFORM_EXPORT_RECIPIENT_MISMATCH when the
    key is not a recipient key with that fingerprint."""
    if not export_requested(env):
        return None
    expected = env.get(FINGERPRINT_ENV, "").replace(":", "").strip().lower()
    if not expected:
        return RECIPIENT_SHA256_REQUIRED
    recipient = env.get("VPS_BOOTSTRAP_CERT", "")
    if not recipient.strip():
        return RECIPIENT_MISSING
    try:
        actual = recipient_fingerprint(recipient)
    except ValueError:
        return RECIPIENT_MISMATCH
    return None if actual == expected else RECIPIENT_MISMATCH


def _hpke_tool_binary(env: dict[str, str]) -> str:
    """Resolve `//tools/hpke-tool:hpke-tool` from env override or a single Bazel build."""
    override = env.get("HPKE_TOOL_BIN") or os.environ.get("HPKE_TOOL_BIN", "")
    if override:
        return override
    cached = _HPKE_TOOL_CACHE.get(str(REPO))
    if cached and Path(cached).is_file():
        return cached
    built = subprocess.run(
        ["bazel", "build", "--noshow_progress", "//tools/hpke-tool:hpke-tool"],
        cwd=REPO,
        capture_output=True,
        timeout=300,
        check=False,
    )
    if built.returncode != 0:
        raise ExportFailed("Credential encryption tool unavailable")
    queried = subprocess.run(
        ["bazel", "cquery", "--noshow_progress", "--output=files", "//tools/hpke-tool:hpke-tool"],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    paths = [line.strip() for line in queried.stdout.splitlines() if line.strip()]
    if queried.returncode != 0 or len(paths) != 1:
        raise ExportFailed("Credential encryption tool unavailable")
    binary = str((REPO / paths[0]).resolve())
    _HPKE_TOOL_CACHE[str(REPO)] = binary
    return binary


def _read_bootstrap_output(
    session: Session,
    fetch: Callable[[str], object],
    directory: Path,
    output_name: str,
) -> dict[str, object]:
    result = subprocess.run(
        [session.tofu.binary, "output", "-json", output_name],
        cwd=directory,
        env=session.tofu.env,
        capture_output=True,
        timeout=60,
        check=False,
    )
    if result.returncode != 0 or len(result.stdout) > 8192:
        raise ExportFailed("Bootstrap output unavailable")
    try:
        value = json.loads(result.stdout)
        is_tunnel = output_name in {"platform_bootstrap", "platform_services_bootstrap"}
        expected = (
            {"tunnel_id"}
            if output_name == "platform_services_bootstrap"
            else {"client_id", "client_secret", "tunnel_id"}
            if output_name == "platform_bootstrap"
            else {"client_id", "client_secret", "app_id", "audience"}
        )
        if set(value) != expected:
            raise ValueError
        identifier = value["tunnel_id"] if is_tunnel else value["app_id"]
        if not isinstance(identifier, str) or not re.fullmatch(r"[0-9a-f-]{36}", identifier):
            raise ValueError
        if not is_tunnel and (
            not isinstance(value["audience"], str) or not re.fullmatch(r"[0-9a-f]{64}", value["audience"])
        ):
            raise ValueError
        if output_name != "platform_services_bootstrap":
            for name in ("client_id", "client_secret"):
                if not isinstance(value[name], str) or not re.fullmatch(r"[\x21-\x7e]{24,512}", value[name]):
                    raise ValueError
    except (TypeError, ValueError, KeyError):
        raise ExportFailed("Invalid bootstrap output") from None
    if is_tunnel:
        account = session.values["account_id"]
        connector = fetch(f"/accounts/{account}/cfd_tunnel/{value['tunnel_id']}/token")
        if not isinstance(connector, str) or not re.fullmatch(r"[A-Za-z0-9+/=_-]{32,2048}", connector):
            raise ExportFailed("Tunnel connector credential unavailable")
        value["connector_token"] = connector
    value["version"] = 1
    return value


def encrypted_export(
    session: Session,
    env: dict[str, str],
    fetch: Callable[[str], object],
    directory: Path,
    *,
    output_name: str = "platform_bootstrap",
) -> None:
    """Read only the managed bootstrap output and seal it to the owner's HPKE recipient."""
    recipient = env.get("VPS_BOOTSTRAP_CERT", "")
    if not recipient:
        return
    if output_name not in ARTIFACTS:
        raise ExportFailed("Invalid bootstrap output selection")
    try:
        decode_recipient(recipient)
    except ValueError:
        raise ExportFailed("Invalid bootstrap recipient") from None
    problem = recipient_problem(env)
    if problem:
        raise ExportFailed(problem)
    target = Path(env["RUNNER_TEMP"]) / ARTIFACTS[output_name]
    if target.exists():
        raise FileExistsError(str(target))
    value = _read_bootstrap_output(session, fetch, directory, output_name)
    pub_path = session.work / "bootstrap-recipient.pem"
    pub_path.write_text(recipient.strip() + "\n", encoding="utf-8")
    pub_path.chmod(0o600)
    encrypted_tmp = session.work / f"{output_name}.hpke.tmp"
    encrypted_tmp.unlink(missing_ok=True)
    binary = _hpke_tool_binary(env)
    encrypted = subprocess.run(
        [binary, "encrypt", "--pub", str(pub_path), "--out", str(encrypted_tmp)],
        input=json.dumps(value).encode(),
        capture_output=True,
        timeout=60,
        check=False,
    )
    try:
        if encrypted.returncode != 0 or not encrypted_tmp.is_file():
            raise ExportFailed("Credential encryption failed")
        ciphertext = encrypted_tmp.read_bytes()
    finally:
        encrypted_tmp.unlink(missing_ok=True)
    if not ciphertext.startswith(ENVELOPE_MAGIC) or len(ciphertext) <= len(ENVELOPE_MAGIC):
        raise ExportFailed("Credential encryption failed")
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(ciphertext)
