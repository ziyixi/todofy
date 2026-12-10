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


def _config(tmp_path, audiences):
    (tmp_path / "cloud.toml").write_text(
        f'version = 1\naccess_issuer = "{auth.ISSUER}"\n'
    )
    lines = "".join(f'"{k}" = "{v}"\n' for k, v in audiences.items())
    (tmp_path / "resources.toml").write_text(
        "version = 1\n[access_audiences]\n" + lines
    )
    return tmp_path


def test_the_image_bakes_the_console_audience(tmp_path):
    config = _config(tmp_path, {"newsletter-console": auth.AUDIENCE})
    output = tmp_path / "console-access.json"
    assert console_access.write_policy(config, output)
    assert json.loads(output.read_text()) == {
        "access_audience": auth.AUDIENCE,
        "access_issuer": auth.ISSUER,
    }
    loaded = console_access.load_policy(output)
    assert loaded is not None
    assert (loaded.issuer, loaded.audience, loaded.caller) == (
        auth.ISSUER,
        auth.AUDIENCE,
        "identity",
    )


def test_without_a_recorded_audience_nothing_is_baked(tmp_path):
    config = _config(tmp_path, {"codex-gateway": "a" * 64})
    output = tmp_path / "console-access.json"
    assert not console_access.write_policy(config, output)
    assert not output.exists()
    assert console_access.load_policy(output) is None


def test_a_recorded_audience_a_verifier_refuses_fails_the_build(tmp_path):
    config = _config(tmp_path, {"newsletter-console": "not-an-aud"})
    with pytest.raises(ValueError, match="Invalid Access audience"):
        console_access.bake_policy(config)
    with pytest.raises(ValueError, match="Invalid Access audience"):
        console_access.write_policy(config, tmp_path / "out.json")


@pytest.mark.parametrize(
    "content",
    [b"", b"{}", b"[]", b'{"access_issuer": 1, "access_audience": 2}'],
)
def test_an_invalid_policy_file_is_no_policy(tmp_path, content):
    path = tmp_path / "console-access.json"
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


def test_unreachable_keys_answer_unavailable(tmp_path):
    client = _client(tmp_path, auth.verifier(down=True))
    response = client.get(
        "/api/newsletter/v1/overview",
        headers={"cf-access-jwt-assertion": auth.assertion()},
    )
    assert response.status_code == 503
    assert _reason(response) == "UNAVAILABLE"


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
