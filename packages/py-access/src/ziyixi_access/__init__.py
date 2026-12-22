"""Check a Cloudflare Access assertion in a VPS service, with the maintained PyJWT library.

A request that came through Access carries the application's assertion in `Cf-Access-Jwt-Assertion`. A service checks
it again in its own process before it reads anything: RS256 with a key ID, the team's rotating certificates through
PyJWT's cached JWKS client, the exact issuer and audience (both public; an image bakes them at build time from
config/), the lifetime claims with a minute of leeway, a size cap, and the caller's shape:

- `service`: an Access service token (an application assertion with a client name and an empty subject). The Codex
  gateway admits only this. With a client digest (the SHA-256 of one token's client ID, which Access writes as the
  client name), only that token: another service token on the same application is refused.
- `identity`: a person's login (an application assertion with a subject and an email, and no client name). The
  Newsletter console admits only this.

No email comparison: an image is public and a host keeps no personal value, so the owner's address is not here to
compare. Access's own policy decides who may log in; the owner email match lives only in packages/edge-auth, the
Workers' check. A failure is one of two exceptions and never carries the token, a claim or the upstream's text.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import queue
import re
import threading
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
# config/resources.toml access_client_digests: the SHA-256 of a service token's client ID, in lowercase hex.
CLIENT_DIGEST = re.compile(r"[0-9a-f]{64}")
# The claims each caller's assertion must carry besides the registered ones.
SHAPE_CLAIMS: dict[str, tuple[str, ...]] = {
    "service": ("common_name", "sub"),
    "identity": ("sub", "email"),
}


class InvalidAccessTokenError(Exception):
    """The assertion does not admit this caller."""


class AccessKeysUnavailableError(Exception):
    """The issuer's signing keys could not be fetched."""


class AccessKeys(jwt.PyJWKClient):
    """PyJWT's cached client of the issuer's certificates, whose download takes `timeout` at most in all.

    urllib's own timeout counts anew from every piece of the answer, and the client downloads under its lock: an answer
    that drips would keep every login waiting. So the download has a thread, which is left alone when it is late.
    """

    def __init__(self, issuer: str, timeout: float = 5) -> None:
        super().__init__(issuer + "/cdn-cgi/access/certs", timeout=timeout)

    def fetch_data(self) -> Any:
        answers: queue.SimpleQueue[tuple[Any, Exception | None]] = queue.SimpleQueue()
        fetch = super().fetch_data

        def download() -> None:
            try:
                answers.put((fetch(), None))
            except Exception as error:  # noqa: BLE001  # whatever it was, the caller raises it
                answers.put((None, error))

        threading.Thread(target=download, name="access-keys", daemon=True).start()
        try:
            keys, error = answers.get(timeout=self.timeout)
        except queue.Empty:
            raise jwt.PyJWKClientConnectionError("The certificates did not arrive in time") from None
        if error is not None:
            raise error
        return keys


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


class AccessVerifier:
    """One fixed issuer, audience and caller shape (for a service token, optionally one client), and PyJWT's cached,
    rotating JWKS client."""

    def __init__(
        self,
        issuer: str,
        audience: str,
        *,
        caller: Caller,
        client_digest: str | None = None,
        jwks_client: jwt.PyJWKClient | None = None,
    ) -> None:
        if not isinstance(issuer, str) or not ISSUER.fullmatch(issuer):
            raise ValueError("Invalid Access issuer")
        if not isinstance(audience, str) or not AUDIENCE.fullmatch(audience):
            raise ValueError("Invalid Access audience")
        if caller not in SHAPE_CLAIMS:
            raise ValueError("Invalid Access caller")
        if client_digest is not None and (
            caller != "service" or not isinstance(client_digest, str) or not CLIENT_DIGEST.fullmatch(client_digest)
        ):
            raise ValueError("Invalid Access client digest")
        self.issuer, self.audience, self.caller = issuer, audience, caller
        self.client_digest = client_digest
        self.jwks = jwks_client or AccessKeys(issuer)

    def verify(self, assertion: str) -> None:
        """Checks the signature, registered claims and the caller's shape.

        Raises:
            InvalidAccessTokenError: Not an assertion of this application for this caller.
            AccessKeysUnavailableError: The issuer's keys are unreachable.
        """
        if not isinstance(assertion, str) or not assertion or len(assertion.encode()) > MAX_ASSERTION_BYTES:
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
            # A service token has a client name and no subject; with a client digest, exactly that token's name.
            return claims["sub"] == "" and _text(claims["common_name"]) and self._client(claims["common_name"])
        # A login has a subject and an email; a client name means a service token.
        return _text(claims["sub"]) and _text(claims["email"]) and not claims.get("common_name")

    def _client(self, name: str) -> bool:
        if self.client_digest is None:
            return True
        return hmac.compare_digest(hashlib.sha256(name.encode()).hexdigest(), self.client_digest)


def policy_verifier(path: Path, *, caller: Caller) -> AccessVerifier | None:
    """The verifier of a policy file an image baked (JSON with `access_issuer` and `access_audience`, and for a service
    token optionally `access_client_digest`, at most 1 KiB); None when the file is absent, too large or not a policy a
    verifier accepts."""
    try:
        with path.open("rb") as stream:
            body = stream.read(MAX_POLICY_BYTES + 1)
        if len(body) > MAX_POLICY_BYTES:
            return None
        value = json.loads(body)
        return AccessVerifier(
            value["access_issuer"],
            value["access_audience"],
            caller=caller,
            client_digest=value.get("access_client_digest"),
        )
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None
