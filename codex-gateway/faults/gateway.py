"""The gateway as its image starts it, for the fault tests: `python -m codex_gateway` with two addresses of the test.

Production bakes the login policy into the image and finds Codex in the pinned package. Here the policy is a synthetic
one whose keys the test serves, and Codex is codex.py beside this file. The gateway's own code runs unchanged.
"""

import json
import os
import pathlib
from typing import Any

import jwt
from ziyixi_access import AccessVerifier

from codex_gateway import __main__ as server
from codex_gateway import app, modelrouter

ISSUER = "https://synthetic.cloudflareaccess.com"
AUDIENCE = "c" * 64
CODEX = "https://codex.example.com"


def verifier() -> AccessVerifier:
    hosts = json.loads(os.environ["SERVICE_HOSTS"])
    keys = jwt.PyJWKClient(hosts[ISSUER] + "/cdn-cgi/access/certs", timeout=5)
    return AccessVerifier(ISSUER, AUDIENCE, caller="service", jwks_client=keys)


def main() -> None:
    # The runtime's environment is stripped, so the address travels in the login file, the one thing it shares.
    login = pathlib.Path(os.environ["CODEX_HOME"], "auth.json")
    login.write_text(json.dumps({"codex": json.loads(os.environ["SERVICE_HOSTS"])[CODEX]}))
    configure = modelrouter.runtime_config

    def runtime_config(*args: Any, **kwargs: Any) -> Any:
        config = configure(*args, **kwargs)
        python, isolated, _launch, *rest = config.launch_args_override
        launch = str(pathlib.Path(__file__).with_name("codex.py"))
        config.launch_args_override = (python, isolated, launch, *rest)
        return config

    modelrouter.runtime_config = runtime_config
    app._baked_access_verifier = verifier
    server.main()


if __name__ == "__main__":
    main()
