"""The console listener admits only the owner's Access login, verified here."""

import json

import fastapi.testclient as testclient
import jwt
import pytest
import ziyixi_access as access

import newsletter.console_access as console_access
import newsletter.console_api as console_api
import newsletter.console_read as console_read
import newsletter.settings as newsletter_settings
import tests.support.console_auth as auth


def test_the_owner_identity_assertion_is_accepted():
    auth.verifier().verify(auth.assertion())


def test_a_service_token_is_no_owner_login():
    # The shared check's other caller (packages/py-access): every other refusal
    # is tested there.
    token = auth.assertion(sub="", common_name="client.access", drop=("email",))
    with pytest.raises(access.InvalidAccessTokenError):
        auth.verifier().verify(token)


def test_the_owner_s_policy_is_read_from_the_build_info(tmp_path):
    path = tmp_path / "build-info.json"
    assert console_access.load_policy(path) is None
    policy = {"access_audience": auth.AUDIENCE, "access_issuer": auth.ISSUER}
    path.write_text(json.dumps({"source_sha": "a" * 40, **policy}))
    loaded = console_access.load_policy(path)
    assert loaded is not None
    assert (loaded.issuer, loaded.audience, loaded.caller) == (
        auth.ISSUER,
        auth.AUDIENCE,
        "identity",
    )


@pytest.mark.parametrize(
    "content",
    [b"", b"{}", b"[]", b'{"access_issuer": 1, "access_audience": 2}'],
)
def test_an_invalid_policy_file_is_no_policy(tmp_path, content):
    path = tmp_path / "build-info.json"
    path.write_bytes(content)
    assert console_access.load_policy(path) is None
    oversized = json.dumps(
        {
            "access_issuer": auth.ISSUER,
            "access_audience": auth.AUDIENCE,
            "padding": "x" * 1024,
        }
    ).encode()
    assert len(oversized) > 1024
    path.write_bytes(oversized)
    assert console_access.load_policy(path) is None


def _client(tmp_path, verifier):
    settings = newsletter_settings.Settings(data_dir=tmp_path / "data")
    reader = console_read.ConsoleReader(settings)
    app = console_api.create_console_app(reader, verifier, lambda: True)
    return testclient.TestClient(app)


def _reason(response):
    return response.json()["error"]["details"][0]["reason"]


def test_every_route_authenticates_before_it_reads(tmp_path):
    client = _client(tmp_path, auth.verifier())
    for path in (
        "/api/newsletter/v1/overview",
        "/api/newsletter/v1/runs?month=bad",
        "/api/newsletter/v1/editions/x/rendering",
    ):
        response = client.get(path)
        assert response.status_code == 401
        assert _reason(response) == "UNAUTHORIZED"
        assert response.headers["cache-control"] == "no-store"
    token = auth.assertion()
    duplicate = client.get(
        "/api/newsletter/v1/overview",
        headers=[
            ("cf-access-jwt-assertion", token),
            ("cf-access-jwt-assertion", token),
        ],
    )
    assert duplicate.status_code == 401
    # The engine's machine credential is no console credential.
    bearer = client.get(
        "/api/newsletter/v1/overview",
        headers={"authorization": "Bearer " + "e" * 32},
    )
    assert bearer.status_code == 401
    # Authenticated, the request reaches the reader: no database here.
    admitted = client.get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": token},
    )
    assert admitted.status_code == 503
    assert _reason(admitted) == "UNAVAILABLE"


def test_unreachable_keys_answer_unavailable(tmp_path, monkeypatch):
    def unread(*_args, **_kwargs):
        pytest.fail("the reader ran during a key outage")

    monkeypatch.setattr(console_read.ConsoleReader, "overview", unread)
    client = _client(tmp_path, auth.verifier(down=True))
    response = client.get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": auth.assertion()},
    )
    assert response.status_code == 503
    assert _reason(response) == "UNAVAILABLE"


def test_an_unexpected_reader_failure_returns_only_the_public_error(
    tmp_path, monkeypatch
):
    def failed(*_args, **_kwargs):
        raise RuntimeError("synthetic reader detail")

    monkeypatch.setattr(console_read.ConsoleReader, "overview", failed)
    response = _client(tmp_path, auth.verifier()).get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": auth.assertion()},
    )
    assert response.status_code == 500
    assert "synthetic reader detail" not in response.text
    assert _reason(response) == "INTERNAL"


def test_without_a_baked_policy_every_request_is_not_configured(tmp_path):
    client = _client(tmp_path, None)
    response = client.get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": auth.assertion()},
    )
    assert response.status_code == 503
    assert _reason(response) == "NOT_CONFIGURED"


def test_the_assertion_is_never_echoed_or_logged(tmp_path, caplog):
    client = _client(tmp_path, auth.verifier())
    token = auth.assertion(aud=["d" * 64])
    response = client.get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": token},
    )
    assert response.status_code == 401
    assert token not in response.text
    assert token not in caplog.text
    assert jwt.get_unverified_header(token)["kid"] not in response.text
