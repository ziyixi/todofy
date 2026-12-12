"""The shared synthetic Access issuer (packages/py-access/testing), as the gateway's service-token caller."""

from typing import Any

import ziyixi_access_testing as access_fixtures
from ziyixi_access import AccessVerifier
from ziyixi_access_testing import AUDIENCE, ISSUER, JWK, KEY, client_digest

__all__ = [
    "AUDIENCE",
    "ISSUER",
    "JWK",
    "access_headers",
    "assertion",
    "client_digest",
    "local_jwks",
    "verifier",
]


def assertion(*, signing_key: Any = KEY, **changes: Any) -> str:
    return access_fixtures.assertion(caller="service", key=signing_key, **changes)


def access_headers(**changes: Any) -> dict[str, str]:
    return {"cf-access-jwt-assertion": assertion(**changes)}


def local_jwks() -> Any:
    """PyJWT's certificate fetch answering the synthetic key set."""
    return access_fixtures.patched_jwks()


def verifier() -> AccessVerifier:
    """A verifier that fetches the synthetic key set through PyJWT (patch it with local_jwks)."""
    return AccessVerifier(ISSUER, AUDIENCE, caller="service")
