"""The console listener's Access check: its baked owner-login policy.

The console Worker forwards the owner's own Access assertion; Access admits
the read path only with an assertion of the console's application, and the
tunnel's rule requires that application's audience too. The listener checks
the assertion once more in the process before anything is read, with the
shared check (packages/py-access, `ziyixi_access`) for a person's login
(caller "identity": an email and a subject; a service token's assertion has
neither and is refused). This module bakes and loads that check's policy: the
exact issuer and audience, both public, baked into the image at build time.

Why no email comparison: the image is public and the host keeps no personal
value, so the owner's address is not here to compare. Access's owner policy
decides who may log in, and only the owner can; the signature, issuer and
audience checks are defence in depth against a request that did not come
through Access.
"""

import json
import pathlib
import tomllib

import ziyixi_access as access

# The policy file the declared OCI image copies from config/.
POLICY_FILE = pathlib.Path("/opt/newsletter/console-access.json")
# The console's Access application in config/resources.toml access_audiences.
AUDIENCE_KEY = "newsletter-console"


def bake_policy(config_dir: pathlib.Path) -> dict[str, str] | None:
    """The public issuer and audience for the image, from config/.

    None while the console's Access application has no recorded audience
    (infra/README.md "Adding an app"): the listener then answers every request
    NOT_CONFIGURED, and the engine is unaffected. Raises ValueError for a
    recorded value that a verifier would refuse, so the build fails instead.
    """
    profile = tomllib.loads((config_dir / "cloud.toml").read_text())
    resources = tomllib.loads((config_dir / "resources.toml").read_text())
    audience = resources.get("access_audiences", {}).get(AUDIENCE_KEY)
    if audience is None:
        return None
    policy = {
        "access_issuer": profile["access_issuer"],
        "access_audience": audience,
    }
    access.AccessVerifier(
        policy["access_issuer"], policy["access_audience"], caller="identity"
    )
    return policy


def write_policy(config_dir: pathlib.Path, output: pathlib.Path) -> bool:
    """Write the baked policy file; False (and no file) without an audience."""
    policy = bake_policy(config_dir)
    if policy is None:
        return False
    output.write_text(json.dumps(policy, sort_keys=True), encoding="utf-8")
    return True


def load_policy(
    path: pathlib.Path | None = None,
) -> access.AccessVerifier | None:
    """The baked policy's verifier; None when it is absent or invalid."""
    return access.policy_verifier(path or POLICY_FILE, caller="identity")
