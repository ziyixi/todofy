"""The console listener's Access check: the owner-login policy its image baked.

The console Worker forwards the owner's own Access assertion; Access admits
the read path only with an assertion of the console's application, and the
tunnel's rule requires that application's audience too. The listener checks
the assertion once more in the process before anything is read, with the
shared check (packages/py-access, `ziyixi_access`) for a person's login
(caller "identity": an email and a subject; a service token's assertion has
neither and is refused). The exact issuer and audience, both public, are in
the image's build-info.json (tools/bazel/images/image_identity.py).

Why no email comparison: the image is public and the host keeps no personal
value, so the owner's address is not here to compare. Access's owner policy
decides who may log in, and only the owner can; the signature, issuer and
audience checks are defence in depth against a request that did not come
through Access.
"""

import pathlib

import ziyixi_access as access

import newsletter.provenance as provenance


def load_policy(
    path: pathlib.Path | None = None,
) -> access.AccessVerifier | None:
    """The baked policy's verifier; None when it is absent or invalid."""
    return access.policy_verifier(
        path or provenance.BUILD_INFO, caller="identity"
    )
