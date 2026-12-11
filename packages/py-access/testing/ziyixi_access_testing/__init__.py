"""A synthetic Access issuer for tests: real RS256 signatures, an in-memory key set and a patched JWKS fetch."""

from __future__ import annotations

import hashlib
import io
import json
import time
from typing import Any
from unittest import mock

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from ziyixi_access import AccessVerifier, Caller

ISSUER = "https://synthetic.cloudflareaccess.com"
AUDIENCE = "c" * 64
CERTS = ISSUER + "/cdn-cgi/access/certs"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "synthetic-key"
JWK: dict[str, Any] = {
    **jwt.algorithms.RSAAlgorithm.to_jwk(KEY.public_key(), as_dict=True),
    "kid": KID,
    "alg": "RS256",
    "use": "sig",
}
# Each caller's own claims: a service token's client name, or a login's subject and email.
SHAPES: dict[str, dict[str, str]] = {
    "service": {"common_name": "synthetic-client.access", "sub": ""},
    "identity": {
        "sub": "00000000-0000-4000-8000-0000000000aa",
        "email": "owner@example.invalid",
    },
}


class LocalKeys:
    """The issuer's key set without a network; `down` fails as an unreachable issuer."""

    def __init__(self, *, down: bool = False) -> None:
        self.down = down

    def get_signing_key_from_jwt(self, token: str) -> jwt.PyJWK:
        """The signing key the token's key ID names."""
        if self.down:
            raise jwt.PyJWKClientConnectionError("synthetic outage")
        if jwt.get_unverified_header(token).get("kid") != KID:
            raise jwt.PyJWKClientError("unknown key")
        return jwt.PyJWK(JWK)


def assertion(
    *,
    caller: Caller = "identity",
    key: Any = KEY,
    headers: dict[str, Any] | None = None,
    algorithm: str = "RS256",
    drop: tuple[str, ...] = (),
    **changes: Any,
) -> str:
    """A valid assertion of the synthetic application for `caller`, with `changes` applied and `drop` removed."""
    now = int(time.time())
    claims: dict[str, Any] = {
        "iss": ISSUER,
        "aud": [AUDIENCE],
        "iat": now,
        "nbf": now,
        "exp": now + 3600,
        "type": "app",
        **SHAPES[caller],
        **changes,
    }
    for name in drop:
        claims.pop(name)
    return jwt.encode(
        claims,
        key,
        algorithm=algorithm,
        headers={"kid": KID} if headers is None else headers,
    )


def verifier(*, caller: Caller = "identity", down: bool = False, client_digest: str | None = None) -> AccessVerifier:
    """A verifier of the synthetic issuer and audience over the in-memory key set."""
    return AccessVerifier(
        ISSUER,
        AUDIENCE,
        caller=caller,
        client_digest=client_digest,
        jwks_client=LocalKeys(down=down),  # type: ignore[arg-type]
    )


def client_digest(name: str = SHAPES["service"]["common_name"]) -> str:
    """The SHA-256 of a service token's client ID in lowercase hex (config/resources.toml access_client_digests)."""
    return hashlib.sha256(name.encode()).hexdigest()


def patched_jwks() -> Any:
    """Patches PyJWT's certificate fetch to answer the synthetic key set; start() returns the mock, which counts
    the fetches and records each request."""

    def read(_request: Any, **_kwargs: Any) -> io.BytesIO:
        return io.BytesIO(json.dumps({"keys": [JWK]}).encode())

    return mock.patch("jwt.jwks_client.urllib.request.OpenerDirector.open", side_effect=read)
