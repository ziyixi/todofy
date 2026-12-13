"""Encrypt the new platform credentials to an owner-held, one-time CMS recipient.

Only the encrypted artifact leaves the runner. This module never emits a secret or a raw
provider response, and does not need a GitHub token with permission to write secrets.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import ssl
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
    "platform_bootstrap": "platform-bootstrap.cms",
    "codex_gateway_bootstrap": "codex-gateway-bootstrap.cms",
    "k3s_api_bootstrap": "k3s-api-bootstrap.cms",
    "kv_store_bootstrap": "kv-store-bootstrap.cms",
    "personal_mcp_ops_bootstrap": "personal-mcp-ops-bootstrap.cms",
    "platform_ops_bootstrap": "platform-ops-bootstrap.cms",
    "tasks_mac_bootstrap": "tasks-mac-bootstrap.cms",
}


# The dispatch's expected SHA-256 fingerprint of the recipient certificate (DER, as `openssl x509 -fingerprint -sha256`
# prints it, colons optional); when set, a certificate with another fingerprint is refused before anything is read.
FINGERPRINT_ENV = "VPS_BOOTSTRAP_CERT_SHA256"


def recipient_problem(env: dict[str, str]) -> str | None:
    """PLATFORM_EXPORT_RECIPIENT_MISMATCH when an expected fingerprint is set and the certificate has another one."""
    expected = env.get(FINGERPRINT_ENV, "").replace(":", "").strip().lower()
    certificate = env.get("VPS_BOOTSTRAP_CERT", "")
    if not expected or not certificate:
        return None
    try:
        actual = hashlib.sha256(ssl.PEM_cert_to_DER_cert(certificate.strip() + "\n")).hexdigest()
    except ValueError:
        return "PLATFORM_EXPORT_RECIPIENT_MISMATCH"
    return None if actual == expected else "PLATFORM_EXPORT_RECIPIENT_MISMATCH"


def encrypted_export(
    session: Session,
    env: dict[str, str],
    fetch: Callable[[str], object],
    directory: Path,
    *,
    output_name: str = "platform_bootstrap",
) -> None:
    """Read only the managed bootstrap output and this tunnel's connector token."""
    certificate = env.get("VPS_BOOTSTRAP_CERT", "")
    if not certificate:
        return
    if output_name not in ARTIFACTS:
        raise ExportFailed("Invalid bootstrap output selection")
    if (
        len(certificate) > 8192
        or not certificate.startswith("-----BEGIN CERTIFICATE-----\n")
        or not certificate.rstrip().endswith("-----END CERTIFICATE-----")
    ):
        raise ExportFailed("Invalid bootstrap recipient")
    if recipient_problem(env):
        raise ExportFailed("PLATFORM_EXPORT_RECIPIENT_MISMATCH")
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
        expected = (
            {"client_id", "client_secret", "tunnel_id"}
            if output_name == "platform_bootstrap"
            else {"client_id", "client_secret", "app_id", "audience"}
        )
        if set(value) != expected:
            raise ValueError
        identifier = value["tunnel_id"] if output_name == "platform_bootstrap" else value["app_id"]
        if not isinstance(identifier, str) or not re.fullmatch(r"[0-9a-f-]{36}", identifier):
            raise ValueError
        if output_name != "platform_bootstrap" and (
            not isinstance(value["audience"], str) or not re.fullmatch(r"[0-9a-f]{64}", value["audience"])
        ):
            raise ValueError
        for name in ("client_id", "client_secret"):
            if not isinstance(value[name], str) or not re.fullmatch(r"[\x21-\x7e]{24,512}", value[name]):
                raise ValueError
    except (TypeError, ValueError, KeyError):
        raise ExportFailed("Invalid bootstrap output") from None
    if output_name == "platform_bootstrap":
        account = session.values["account_id"]
        connector = fetch(f"/accounts/{account}/cfd_tunnel/{value['tunnel_id']}/token")
        if not isinstance(connector, str) or not re.fullmatch(r"[A-Za-z0-9+/=_-]{32,2048}", connector):
            raise ExportFailed("Tunnel connector credential unavailable")
        value["connector_token"] = connector
    value["version"] = 1
    cert_path = session.work / "bootstrap-recipient.pem"
    cert_path.write_text(certificate)
    cert_path.chmod(0o600)
    target = Path(env["RUNNER_TEMP"]) / ARTIFACTS[output_name]
    encrypted = subprocess.run(
        [
            "openssl",
            "cms",
            "-encrypt",
            "-aes-256-gcm",
            "-binary",
            "-outform",
            "DER",
            "-recip",
            str(cert_path),
            "-keyopt",
            "rsa_padding_mode:oaep",
            "-keyopt",
            "rsa_oaep_md:sha256",
        ],
        input=json.dumps(value).encode(),
        capture_output=True,
        timeout=60,
        check=False,
    )
    if encrypted.returncode != 0 or not encrypted.stdout:
        raise ExportFailed("Credential encryption failed")
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(encrypted.stdout)
