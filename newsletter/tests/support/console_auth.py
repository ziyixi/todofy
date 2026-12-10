"""The shared synthetic Access issuer as the console's owner login."""

from __future__ import annotations

from typing import Any

import ziyixi_access as access
import ziyixi_access_testing as access_fixtures

ISSUER = access_fixtures.ISSUER
AUDIENCE = access_fixtures.AUDIENCE
KID = access_fixtures.KID
JWK = access_fixtures.JWK


def assertion(**changes: Any) -> str:
    """An owner's identity assertion for the console's application."""
    return access_fixtures.assertion(caller="identity", **changes)


def verifier(*, down: bool = False) -> access.AccessVerifier:
    """A verifier of the synthetic issuer and the console's audience."""
    return access_fixtures.verifier(caller="identity", down=down)
