"""The tokens that open the shelf and the trace store, for a program that must not hold the key they come from.

    python -m books_convert.tokens

runs before the service, in a container of its own that alone has the Fleet report key (`[deployment.prepare]` in
app.toml): that key opens much more on this server, and the service reads files that somebody else wrote. The service
finds the shelf's tokens in the file BOOKS_TOKENS_FILE names, one on a line.
"""

import base64
import hashlib
import hmac
import os
import re
import sys
from collections.abc import Mapping
from pathlib import Path

from ziyixi_tracing import exporter_token

# The shelf's release derives the same token (books/deploy/deploy-vars.mjs) and gives the Worker its digest only.
INFO = b"todofy books convert v1"
REPORT_KEY = re.compile(r"[0-9a-fA-F]{64}")
# While the report key changes, the older one still opens the shelf.
KEYS = ("FLEET_REPORT_HMAC_KEY", "FLEET_REPORT_HMAC_KEY_PREVIOUS")


def convert_token(report_key: str) -> str | None:
    """HKDF-SHA256 (RFC 5869, empty salt) of the hex Fleet report key; None for anything else."""
    if REPORT_KEY.fullmatch(report_key) is None:
        return None
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, INFO + b"\x01", hashlib.sha256).digest()
    return "bkc_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


def write(environ: Mapping[str, str]) -> int:
    """Write the files of the shelf's tokens and of the trace store's; how many of the shelf's there are."""
    tokens = [token for name in KEYS if (token := convert_token(environ.get(name, "")))]
    Path(environ["BOOKS_TOKENS_FILE"]).write_text("".join(f"{token}\n" for token in tokens))
    exporter_token.write(environ)
    return len(tokens)


def read(environ: Mapping[str, str]) -> list[str]:
    """The shelf's tokens; none when nobody wrote them."""
    try:
        return Path(environ["BOOKS_TOKENS_FILE"]).read_text().split()
    except (KeyError, OSError):
        return []


if __name__ == "__main__":
    count = write(os.environ)
    print(f"shelf tokens written: {count}")
    sys.exit(0 if count else 1)
