"""Check a Cloudflare Access assertion in a VPS service, with the maintained PyJWT library.

A request that came through Access carries the application's assertion in `Cf-Access-Jwt-Assertion`. A service checks
it again in its own process before it reads anything: RS256 with a key ID, the team's rotating certificates through
PyJWT's cached JWKS client, the exact issuer and audience (both public; an image bakes them at build time from
config/), the lifetime claims with a minute of leeway, a size cap, and the caller's shape:

- `service`: an Access service token (an application assertion with a client name and an empty subject). The Codex
  gateway admits only this.
- `identity`: a person's login (an application assertion with a subject and an email, and no client name). The
  Newsletter console admits only this.

No email comparison: an image is public and a host keeps no personal value, so the owner's address is not here to
compare. Access's own policy decides who may log in; the owner email match lives only in packages/edge-auth, the
Workers' check. A failure is one of two exceptions and never carries the token, a claim or the upstream's text.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Literal

import jwt

Caller = Literal["service", "identity"]

MAX_ASSERTION_BYTES = 16384
# Seconds of clock skew tolerated on exp, iat and nbf between Access and the host.
LEEWAY_SECONDS = 60
MAX_POLICY_BYTES = 1024
ISSUER = re.compile(r"https://[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com")
# config/resources.toml access_audiences: an Access application's AUD tag.
AUDIENCE = re.compile(r"[0-9a-f]{64}")
# The claims each caller's assertion must carry besides the registered ones.
SHAPE_CLAIMS: dict[str, tuple[str, ...]] = {
    "service": ("common_name", "sub"),
    "identity": ("sub", "email"),
}


class InvalidAccessTokenError(Exception):
    """The assertion does not admit this caller."""


class AccessKeysUnavailableError(Exception):
    """The issuer's signing keys could not be fetched."""


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


class AccessVerifier:
    """One fixed issuer, audience and caller shape, and PyJWT's cached, rotating JWKS client."""

    def __init__(
        self,
        issuer: str,
        audience: str,
        *,
        caller: Caller,
        jwks_client: jwt.PyJWKClient | None = None,
    ) -> None:
        if not isinstance(issuer, str) or not ISSUER.fullmatch(issuer):
            raise ValueError("Invalid Access issuer")
        if not isinstance(audience, str) or not AUDIENCE.fullmatch(audience):
            raise ValueError("Invalid Access audience")
        if caller not in SHAPE_CLAIMS:
            raise ValueError("Invalid Access caller")
        self.issuer, self.audience, self.caller = issuer, audience, caller
        self.jwks = jwks_client or jwt.PyJWKClient(
            issuer + "/cdn-cgi/access/certs", timeout=5
        )

    def verify(self, assertion: str) -> None:
        """Checks the signature, registered claims and the caller's shape.

        Raises:
            InvalidAccessTokenError: Not an assertion of this application for this caller.
            AccessKeysUnavailableError: The issuer's keys are unreachable.
        """
        if (
            not isinstance(assertion, str)
            or not assertion
            or len(assertion.encode()) > MAX_ASSERTION_BYTES
        ):
            raise InvalidAccessTokenError from None
        try:
            header = jwt.get_unverified_header(assertion)
            if header.get("alg") != "RS256" or not _text(header.get("kid")):
                raise InvalidAccessTokenError
            key = self.jwks.get_signing_key_from_jwt(assertion)
            claims: dict[str, Any] = jwt.decode(
                assertion,
                key.key,
                algorithms=["RS256"],
                issuer=self.issuer,
                audience=self.audience,
                leeway=LEEWAY_SECONDS,
                options={
                    "require": [
                        "iss",
                        "aud",
                        "exp",
                        "iat",
                        "type",
                        *SHAPE_CLAIMS[self.caller],
                    ]
                },
            )
            if claims["type"] != "app" or not self._shaped(claims):
                raise InvalidAccessTokenError
        except jwt.PyJWKClientConnectionError:
            raise AccessKeysUnavailableError from None
        except (jwt.PyJWTError, ValueError, TypeError, KeyError):
            raise InvalidAccessTokenError from None

    def _shaped(self, claims: dict[str, Any]) -> bool:
        if self.caller == "service":
            # A service token has a client name and no subject.
            return claims["sub"] == "" and _text(claims["common_name"])
        # A login has a subject and an email; a client name means a service token.
        return (
            _text(claims["sub"])
            and _text(claims["email"])
            and not claims.get("common_name")
        )


def policy_verifier(path: Path, *, caller: Caller) -> AccessVerifier | None:
    """The verifier of a policy file an image baked (JSON with `access_issuer` and `access_audience`, at most 1 KiB);
    None when the file is absent, too large or not a policy a verifier accepts."""
    try:
        with path.open("rb") as stream:
            body = stream.read(MAX_POLICY_BYTES + 1)
        if len(body) > MAX_POLICY_BYTES:
            return None
        value = json.loads(body)
        return AccessVerifier(
            value["access_issuer"], value["access_audience"], caller=caller
        )
    except (OSError, ValueError, TypeError, KeyError):
        return None
