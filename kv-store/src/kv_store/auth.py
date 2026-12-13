"""Dual-ingress authentication: Cloudflare Access JWT (public) + constant-time Bearer token -> namespace isolation."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import pathlib
import re
from dataclasses import dataclass

from fastapi import Request
from ziyixi_access import (
    AccessKeysUnavailableError,
    AccessVerifier,
    InvalidAccessTokenError,
    policy_verifier,
)
from ziyixi_proto.rpc_status import RpcError

NAMESPACE_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
TOKEN_PREFIX = "kv_"
BUILD_INFO_FILE = pathlib.Path(__file__).with_name("build-info.json")


@dataclass(frozen=True)
class NamespaceGrant:
    namespace: str
    token_sha256s: tuple[str, ...]
    quota_bytes: int | None = None


class TokenPolicy:
    """Constant-time Bearer token verifier mapping each `kv_<secret>` strictly to one namespace."""

    def __init__(self, grants: list[NamespaceGrant]) -> None:
        self._pairs: list[tuple[str, str]] = []
        self.quotas: dict[str, int] = {}
        seen_digests: set[str] = set()
        for grant in grants:
            if not NAMESPACE_RE.fullmatch(grant.namespace):
                raise ValueError(f"Invalid namespace: {grant.namespace!r}")
            if grant.quota_bytes is not None:
                self.quotas[grant.namespace] = grant.quota_bytes
            for digest in grant.token_sha256s:
                normalized = digest.lower()
                if not SHA256_RE.fullmatch(normalized):
                    raise ValueError(f"Invalid token SHA-256 for namespace {grant.namespace!r}")
                if normalized in seen_digests:
                    raise ValueError("Duplicate token SHA-256 across namespaces")
                seen_digests.add(normalized)
                self._pairs.append((normalized, grant.namespace))

    @classmethod
    def from_json(cls, raw: str) -> TokenPolicy:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict) or not isinstance(parsed.get("namespaces"), dict):
            raise TypeError("Token policy must be a JSON object with a 'namespaces' mapping")
        grants: list[NamespaceGrant] = []
        for ns, cfg in parsed["namespaces"].items():
            if not isinstance(cfg, dict):
                raise TypeError(f"Invalid namespace config for {ns!r}")
            digests: list[str] = []
            single = cfg.get("token_sha256")
            if isinstance(single, str) and single:
                digests.append(single)
            many = cfg.get("token_sha256s")
            if isinstance(many, list):
                digests.extend(str(item) for item in many if isinstance(item, str) and item)
            if not digests:
                raise ValueError(f"Namespace {ns!r} has no token_sha256")
            quota = cfg.get("quota_bytes")
            grants.append(
                NamespaceGrant(
                    namespace=str(ns),
                    token_sha256s=tuple(digests),
                    quota_bytes=int(quota) if isinstance(quota, int) else None,
                )
            )
        return cls(grants)

    @classmethod
    def from_file(cls, path: pathlib.Path) -> TokenPolicy:
        return cls.from_json(path.read_text(encoding="utf-8"))

    def authenticate_bearer(self, authorization: str | None) -> str:
        """Verifies `Bearer kv_<token>` in constant time across all configured digests and returns namespace."""
        if not authorization:
            raise RpcError("UNAUTHENTICATED", "KV_AUTH_REQUIRED", "Bearer token required")
        parts = authorization.split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            raise RpcError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Use Bearer authentication")
        token = parts[1].strip()
        if not token.startswith(TOKEN_PREFIX) or len(token) < len(TOKEN_PREFIX) + 16:
            raise RpcError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Invalid KV token format")
        candidate = hashlib.sha256(token.encode("utf-8")).hexdigest()
        matched_ns: str | None = None
        # Compare every configured digest to avoid leaking namespace existence via timing.
        for digest, namespace in self._pairs:
            if hmac.compare_digest(candidate, digest):
                matched_ns = namespace
        if matched_ns is None:
            raise RpcError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Invalid KV token")
        return matched_ns


def baked_source_sha(info_file: pathlib.Path = BUILD_INFO_FILE) -> str | None:
    try:
        value = json.loads(info_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    sha = value.get("source_sha") if isinstance(value, dict) else None
    return sha if isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) else None


def baked_access_verifier(info_file: pathlib.Path = BUILD_INFO_FILE) -> AccessVerifier:
    verifier = policy_verifier(info_file, caller="service")
    if verifier is None:
        raise RpcError("UNAVAILABLE", "KV_ACCESS_NOT_CONFIGURED", "Public Access policy is not configured")
    return verifier


async def verify_access_header(request: Request) -> None:
    """Verifies Cloudflare Access service-token JWT BEFORE any request body byte is read."""
    headers = request.headers.getlist("cf-access-jwt-assertion")
    if len(headers) != 1 or not headers[0]:
        raise RpcError("UNAUTHENTICATED", "KV_ACCESS_REQUIRED", "Access assertion required")
    verifier: AccessVerifier | None = request.app.state.access_verifier
    if verifier is None:
        verifier = baked_access_verifier()
        request.app.state.access_verifier = verifier
    try:
        await asyncio.to_thread(verifier.verify, headers[0])
    except InvalidAccessTokenError:
        raise RpcError("UNAUTHENTICATED", "KV_ACCESS_INVALID", "Access assertion invalid") from None
    except AccessKeysUnavailableError:
        raise RpcError("UNAVAILABLE", "ACCESS_KEYS_UNAVAILABLE", "Access signing keys unavailable") from None
