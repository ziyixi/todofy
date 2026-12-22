"""The VPS releases Deploy authorizes on the repository's deploy-state ledger (rollout.json); the controller pulls them.

Deploy signs each entry with a key derived from the deploy credential this daemon already holds, so only a run that
holds that credential (main's Deploy, in the production environment) authorizes a release; any other writer of the
public ledger branch is ignored entry by entry. An entry becomes exactly the release a CreateRelease call with it
would, so Deploy's own call and this pull meet in the store's idempotent create. README "Convergence" explains it.
"""

import hashlib
import hmac
import json
import re
from dataclasses import dataclass

import httpx

FORMAT = "vps-rollout-v1"
MAX_BYTES = 64 * 1024
# Each ledger unit and the workload keys its release selects.
UNITS = {
    "runtime": frozenset({"newsletter", "platform-runtime"}),
    "codex-gateway": frozenset({"codex-gateway"}),
}
FIELDS = frozenset({"release_id", "source_sha", "targets", "issued_at", "run", "mac"})
RELEASE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
ISSUED = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
RUN = re.compile(r"[1-9][0-9]{0,19}")
MAC = re.compile(r"[0-9a-f]{64}")


class RolloutUnavailable(Exception):
    """The ledger could not be read, or it is not a rollout document; nothing is created from it."""


@dataclass(frozen=True)
class Authorized:
    unit: str
    release_id: str
    source_sha: str
    # (workload key, image digest), sorted by key.
    digests: tuple[tuple[str, str], ...]
    issued_at: str


def signature(token: str, unit: str, entry: dict) -> str:
    """The entry's MAC: HMAC-SHA256 under a key derived from the deploy credential, over the format, the unit and the
    entry's canonical JSON without its own `mac`. tools/deploy-state/rollout.py signs with the same function."""
    key = hmac.new(token.encode(), b"personal-cloud-rollout-key-v1", hashlib.sha256).digest()
    body = json.dumps({name: entry[name] for name in entry if name != "mac"}, sort_keys=True, separators=(",", ":"))
    return hmac.new(key, f"{FORMAT}\n{unit}\n{body}".encode(), hashlib.sha256).hexdigest()


def _entry(unit: str, value: object, token: str) -> Authorized | None:
    if not isinstance(value, dict) or set(value) != FIELDS:
        return None
    targets = value["targets"]
    if (
        not all(isinstance(value[name], str) for name in FIELDS - {"targets"})
        or not RELEASE_ID.fullmatch(value["release_id"])
        or not SHA.fullmatch(value["source_sha"])
        or not ISSUED.fullmatch(value["issued_at"])
        or not RUN.fullmatch(value["run"])
        or not MAC.fullmatch(value["mac"])
        or not isinstance(targets, dict)
        or set(targets) != UNITS[unit]
        or not all(isinstance(digest, str) and DIGEST.fullmatch(digest) for digest in targets.values())
        or not hmac.compare_digest(value["mac"], signature(token, unit, value))
    ):
        return None
    return Authorized(
        unit, value["release_id"], value["source_sha"], tuple(sorted(targets.items())), value["issued_at"]
    )


def parse(text: bytes, token: str) -> tuple[tuple[Authorized, ...], int]:
    """The signed entries, oldest first, and how many were left out. One entry of the wrong shape or signature is left
    out alone, so no single writer stops the others; a document of another shape raises RolloutUnavailable."""
    try:
        value = json.loads(text)
    except (UnicodeDecodeError, ValueError):
        raise RolloutUnavailable from None
    if (
        not isinstance(value, dict)
        or set(value) != {"format", "releases"}
        or value["format"] != FORMAT
        or not isinstance(value["releases"], dict)
    ):
        raise RolloutUnavailable
    # An entry of a unit this daemon no longer releases (one that moved to Flux) is none of its business.
    found = [_entry(unit, entry, token) for unit, entry in value["releases"].items() if unit in UNITS]
    signed = sorted((item for item in found if item is not None), key=lambda item: (item.issued_at, item.unit))
    return tuple(signed), len(found) - len(signed)


class Ledger:
    """Reads rollout.json from the configured repository's deploy-state branch, size-bounded, without credentials."""

    def __init__(self, repository: str, token: str, *, client: httpx.Client | None = None) -> None:
        self.url = f"https://raw.githubusercontent.com/{repository}/deploy-state/rollout.json"
        self.token = token
        self.http = client or httpx.Client(trust_env=False, follow_redirects=False, timeout=10)

    def read(self) -> tuple[tuple[Authorized, ...], int]:
        """As `parse`; nothing before Deploy first writes the file (404)."""
        try:
            with self.http.stream("GET", self.url) as response:
                if response.status_code == 404:
                    return (), 0
                if response.status_code != 200:
                    raise RolloutUnavailable
                data = bytearray()
                for chunk in response.iter_bytes():
                    data += chunk
                    if len(data) > MAX_BYTES:
                        raise RolloutUnavailable
        except (httpx.HTTPError, OSError):
            raise RolloutUnavailable from None
        return parse(bytes(data), self.token)

    def close(self) -> None:
        self.http.close()
