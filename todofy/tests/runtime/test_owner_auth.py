"""Access checks in workerd: which tokens open the owner host, owner aliases, key rotation and write intent; and the
machine routes of a server without their digests. The claim and key edges are gateway/test/access.test.ts.

POSTs that fail before the body is read are sent without a body (see the local
proxy quirk in docs/dev-notes.md §3).
"""

import time

from cryptography.hazmat.primitives.asymmetric import rsa

from tests.runtime.harness import AUTH, OWNER, AccessIssuer, Worker, error_code
from tests.runtime.owner_support import ORIGIN, assert_contract, assert_private, assert_status

ALIAS = "owner.alias@example.net"  # gateway/wrangler.test-auth.toml
CERTS = "/cdn-cgi/access/certs"
EVENT_ID = "f8c1e9a0-1a98-4fb8-8ca1-4c0a3e710001"
READS = [
    "/api/v1/serviceStatus",
    "/api/v1/mailEvents",
    "/api/v1/mailEvents:summarize",
    f"/api/v1/mailEvents/{EVENT_ID}",
    "/api/v1/latestReports",
    "/api/v1/metricDays",
    f"/api/v1/legacyTexts/{EVENT_ID}",
    "/api/v1/integration",
    "/attention",
]
RECONCILE = f"/api/v1/mailEvents/{EVENT_ID}:reconcile"


def _login(access: AccessIssuer, **claims: object) -> dict[str, str]:
    return {"cf-access-jwt-assertion": access.token(**claims)}


def test_the_owners_token_opens_the_page_from_the_header_or_the_cookie(
    auth_worker: Worker, access: AccessIssuer
) -> None:
    for headers in (
        _login(access),
        {"cookie": f"theme=dark; CF_Authorization={access.token()}"},
        _login(access, email=OWNER.upper()),
        _login(access, email=ALIAS),
    ):
        page = auth_worker.owner.get("/attention", headers=headers | {"accept": "text/html"})
        assert page.status_code == 200, headers
        assert auth_worker.owner.get("/api/v1/serviceStatus", headers=headers).status_code == 200
    # The signing keys are fetched once per isolate.
    assert len(access.server.received("GET", CERTS)) == 1


def test_every_owner_read_needs_a_valid_access_login(auth_worker: Worker, access: AccessIssuer) -> None:
    rejected = {
        "missing": {},
        "wrong audience": _login(access, aud=["someone-else"]),
        "wrong issuer": _login(access, iss="https://evil.cloudflareaccess.com"),
        "expired": _login(access, exp=1),
        "issued in the future": _login(access, iat=4_102_444_800),
        "wrong algorithm": _login(access, alg="RS512"),
        "not the owner": _login(access, email="intruder@example.com"),
        "service token without email": _login(access, email=None),
        "foreign key": {
            "cf-access-jwt-assertion": access.token(key=rsa.generate_private_key(public_exponent=65537, key_size=2048))
        },
    }
    for path in READS:
        for case, headers in rejected.items():
            response = auth_worker.owner.get(path, headers=headers)
            assert response.status_code == 401, (path, case)
            assert_status(response, 401, "UNAUTHORIZED")
            assert_private(response)


def test_writes_check_access_before_csrf(auth_worker: Worker) -> None:
    response = auth_worker.owner.post(
        RECONCILE, headers={"origin": ORIGIN, "x-csrf-token": "1", "content-type": "application/json"}
    )
    assert_status(response, 401, "UNAUTHORIZED")
    assert_private(response)


def test_cross_site_and_missing_write_intent_get_403(auth_worker: Worker, access: AccessIssuer) -> None:
    login = _login(access)
    good = login | {"origin": ORIGIN, "x-csrf-token": "1", "content-type": "application/json"}
    rejected = {
        "cross-origin": good | {"origin": "https://evil.example"},
        "https origin on a plain-HTTP dev host": good | {"origin": "https://attacker.localhost"},
        "no origin": {name: value for name, value in good.items() if name != "origin"},
        "noncanonical origin": good | {"origin": ORIGIN.upper()},
        "no header": {name: value for name, value in good.items() if name != "x-csrf-token"},
        "empty header": good | {"x-csrf-token": ""},
        "no JSON media type": {name: value for name, value in good.items() if name != "content-type"},
        "form media type": good | {"content-type": "application/x-www-form-urlencoded"},
        "text media type": good | {"content-type": "text/plain"},
    }
    for case, headers in rejected.items():
        response = auth_worker.owner.post(RECONCILE, headers=headers)
        assert response.status_code == 403, case
        assert_status(response, 403, "CSRF_FAILED")
        assert_private(response)

    accepted = auth_worker.owner.post(RECONCILE, headers=good, content=b"[]")
    assert_status(accepted, 400, "BAD_REQUEST")


def test_a_rotated_signing_key_is_fetched_once_for_its_new_kid(auth_worker: Worker, access: AccessIssuer) -> None:
    def status(**token: object) -> int:
        return auth_worker.owner.get(
            "/attention", headers={"cf-access-jwt-assertion": access.token(**token)}
        ).status_code

    assert status() == 200  # the old key set is cached
    before = len(access.server.received("GET", CERTS))
    new_key = access.rotate("rotated-key")
    time.sleep(2.2)  # gateway/wrangler.test-auth.toml JWKS_REFRESH_COOLDOWN_MS
    assert status(key=new_key, kid="rotated-key") == 200
    assert status() == 200  # the previous key keeps working
    # An unknown kid inside the cooldown is refused without another fetch.
    forged = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    assert status(key=forged, kid="unknown-key") == 401
    assert status(kid=["not", "a", "string"]) == 401
    assert len(access.server.received("GET", CERTS)) == before + 1


def test_machine_routes_without_their_digest_are_not_configured(auth_worker: Worker) -> None:
    assert auth_worker.hooks.get("/health").status_code == 200  # no Access on the hooks host
    webhook = auth_worker.hooks.post("/hooks/mail", headers=AUTH)
    report = auth_worker.hooks.get("/api/summary", auth=("newsletter", "any"))
    for response in (webhook, report):
        assert (response.status_code, error_code(response)) == (503, "not_configured")
    assert_contract(report, "/api/summary")
