"""The Access assertion check for both callers: what is admitted, what is refused, key outages and policy files."""

import http.server
import io
import json
import os
import pathlib
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

import jwt
import ziyixi_access as access
import ziyixi_access_testing as fx
from cryptography.hazmat.primitives.asymmetric import rsa

OTHER = rsa.generate_private_key(public_exponent=65537, key_size=2048)
CALLERS = ("service", "identity")


def refused(caller):
    """Assertions neither caller admits."""
    now = int(time.time())
    return {
        "audience": fx.assertion(caller=caller, aud=["d" * 64]),
        "issuer": fx.assertion(caller=caller, iss="https://other.cloudflareaccess.com"),
        "signature": fx.assertion(caller=caller, key=OTHER),
        "algorithm": fx.assertion(caller=caller, key="s" * 32, algorithm="HS256"),
        "unsigned": jwt.encode({"aud": [fx.AUDIENCE]}, None, algorithm="none"),
        "no key id": fx.assertion(caller=caller, headers={}),
        "empty key id": fx.assertion(caller=caller, headers={"kid": ""}),
        "unknown key id": fx.assertion(caller=caller, headers={"kid": "rotated-away"}),
        "expired": fx.assertion(caller=caller, exp=now - 120),
        "not yet valid": fx.assertion(caller=caller, nbf=now + 600),
        "issued in the future": fx.assertion(caller=caller, iat=now + 600),
        "not an app": fx.assertion(caller=caller, type="org"),
        "no expiry": fx.assertion(caller=caller, drop=("exp",)),
        "no issued-at": fx.assertion(caller=caller, drop=("iat",)),
        "no issuer": fx.assertion(caller=caller, drop=("iss",)),
        "no audience": fx.assertion(caller=caller, drop=("aud",)),
        "audience of another application": fx.assertion(caller=caller, aud="d" * 64),
        "no type": fx.assertion(caller=caller, drop=("type",)),
        "malformed": "not.a.jwt",
        "empty": "",
        "oversize": fx.assertion(caller=caller, padding="x" * 20_000),
    }


class VerifyTests(unittest.TestCase):
    def test_each_caller_admits_its_own_shape(self):
        for caller in CALLERS:
            with self.subTest(caller=caller):
                fx.verifier(caller=caller).verify(fx.assertion(caller=caller))

    def test_verification_pins_the_algorithm_before_key_lookup_and_during_decode(self):
        verifier = fx.verifier(caller="identity")
        with mock.patch.object(verifier.jwks, "get_signing_key_from_jwt") as lookup:
            with self.assertRaises(access.InvalidAccessTokenError):
                verifier.verify(refused("identity")["algorithm"])
            lookup.assert_not_called()
        assertion = fx.assertion(caller="identity")
        with mock.patch.object(jwt, "decode", wraps=jwt.decode) as decode:
            verifier.verify(assertion)
        self.assertEqual(decode.call_args.kwargs["algorithms"], ["RS256"])

    def test_anything_else_is_refused(self):
        for caller in CALLERS:
            for name, token in refused(caller).items():
                with (
                    self.subTest(caller=caller, case=name),
                    self.assertRaises(access.InvalidAccessTokenError),
                ):
                    fx.verifier(caller=caller).verify(token)

    def test_a_client_digest_admits_that_service_token_alone(self):
        pinned = fx.verifier(caller="service", client_digest=fx.client_digest())
        pinned.verify(fx.assertion(caller="service"))
        for name, token in {
            "another token": fx.assertion(caller="service", common_name="another-client.access"),
            "a case variant": fx.assertion(caller="service", common_name="Synthetic-Client.access"),
            "a login": fx.assertion(),
        }.items():
            with self.subTest(case=name), self.assertRaises(access.InvalidAccessTokenError):
                pinned.verify(token)
        # Without a digest, any service token of the application (the behaviour before one is recorded).
        fx.verifier(caller="service").verify(fx.assertion(caller="service", common_name="another-client.access"))

    def test_a_client_digest_admits_that_one_program_beside_a_login(self):
        both = fx.verifier(caller="identity", client_digest=fx.client_digest())
        both.verify(fx.assertion())
        both.verify(fx.assertion(caller="service"))
        for name, token in {
            "another token": fx.assertion(caller="service", common_name="another-client.access"),
            "a token with a subject": fx.assertion(caller="service", sub="someone"),
            "a login without an address": fx.assertion(drop=("email",)),
        }.items():
            with self.subTest(case=name), self.assertRaises(access.InvalidAccessTokenError):
                both.verify(token)
        with self.assertRaises(access.InvalidAccessTokenError):
            fx.verifier(caller="identity").verify(fx.assertion(caller="service"))

    def test_unreachable_keys_are_not_a_refusal(self):
        with self.assertRaises(access.AccessKeysUnavailableError):
            fx.verifier(down=True).verify(fx.assertion())

    def test_the_maintained_jwks_client_reads_and_reuses_the_team_certificates(self):
        verifier = access.AccessVerifier(fx.ISSUER, fx.AUDIENCE, caller="identity")
        patch = fx.patched_jwks()
        fetch = patch.start()
        try:
            verifier.verify(fx.assertion())
            verifier.verify(fx.assertion())
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(fetch.call_args.args[0].full_url, fx.CERTS)
            self.assertLessEqual(fetch.call_args.kwargs["timeout"], 5)
            fetch.side_effect = urllib.error.URLError("synthetic-private-upstream")
            fresh = access.AccessVerifier(fx.ISSUER, fx.AUDIENCE, caller="identity")
            with self.assertRaises(access.AccessKeysUnavailableError) as raised:
                fresh.verify(fx.assertion())
            self.assertNotIn("synthetic-private-upstream", repr(raised.exception))
        finally:
            patch.stop()

    def test_a_withdrawn_signing_key_is_refused_five_minutes_later(self):
        verifier = access.AccessVerifier(fx.ISSUER, fx.AUDIENCE, caller="identity")
        without = json.dumps({"keys": [{**fx.JWK, "kid": "its-follower"}]}).encode()
        with fx.patched_jwks() as fetch, mock.patch("time.monotonic", return_value=1000.0) as clock:
            verifier.verify(fx.assertion())
            fetch.side_effect = lambda *_args, **_kwargs: io.BytesIO(without)
            clock.return_value += 299
            verifier.verify(fx.assertion())
            clock.return_value += 2
            with self.assertRaises(access.InvalidAccessTokenError):
                verifier.verify(fx.assertion())

    def test_certificates_that_drip_are_late(self):
        ended = threading.Event()

        class Drip(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                while not ended.wait(0.02):
                    self.wfile.write(b" ")

            def log_message(self, *args):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Drip) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            keys = access.AccessKeys(f"http://127.0.0.1:{server.server_port}", timeout=0.2)
            verifier = access.AccessVerifier(fx.ISSUER, fx.AUDIENCE, caller="identity", jwks_client=keys)
            started = time.monotonic()
            with self.assertRaises(access.AccessKeysUnavailableError):
                verifier.verify(fx.assertion())
            self.assertLess(time.monotonic() - started, 5)
            ended.set()
            server.shutdown()

    def test_the_policy_itself_is_checked(self):
        cases = [
            ("http://synthetic.cloudflareaccess.com", fx.AUDIENCE, "identity"),
            ("https://synthetic.example.com", fx.AUDIENCE, "identity"),
            (fx.ISSUER, "c" * 63, "identity"),
            (fx.ISSUER, "C" * 64, "identity"),
            (fx.ISSUER, "", "identity"),
            (fx.ISSUER, fx.AUDIENCE, "owner"),
        ]
        for issuer, audience, caller in cases:
            with (
                self.subTest(issuer=issuer, audience=audience, caller=caller),
                self.assertRaisesRegex(ValueError, "Invalid Access"),
            ):
                access.AccessVerifier(issuer, audience, caller=caller)
        for digest, caller in (
            (fx.client_digest().upper(), "service"),
            (fx.client_digest()[:63], "service"),
            ("", "service"),
            (64, "service"),
            ("", "identity"),
        ):
            with (
                self.subTest(digest=digest, caller=caller),
                self.assertRaisesRegex(ValueError, "Invalid Access client digest"),
            ):
                access.AccessVerifier(fx.ISSUER, fx.AUDIENCE, caller=caller, client_digest=digest)


class PolicyFileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="access-policy-test-")
        self.path = pathlib.Path(self.temp.name) / "policy.json"

    def tearDown(self):
        self.temp.cleanup()

    def test_a_baked_policy_gives_its_verifier(self):
        self.path.write_text(
            json.dumps(
                {
                    "source_sha": "a" * 40,
                    "access_issuer": fx.ISSUER,
                    "access_audience": fx.AUDIENCE,
                }
            )
        )
        verifier = access.policy_verifier(self.path, caller="service")
        self.assertIsNotNone(verifier)
        self.assertEqual(
            (verifier.issuer, verifier.audience, verifier.caller, verifier.client_digest),
            (fx.ISSUER, fx.AUDIENCE, "service", None),
        )

    def test_a_baked_client_digest_pins_the_service_token(self):
        policy = {
            "access_issuer": fx.ISSUER,
            "access_audience": fx.AUDIENCE,
            "access_client_digest": fx.client_digest(),
        }
        self.path.write_text(json.dumps(policy))
        verifier = access.policy_verifier(self.path, caller="service")
        self.assertEqual(verifier.client_digest, fx.client_digest())
        # A digest the verifier refuses is no policy at all.
        self.path.write_text(json.dumps({**policy, "access_client_digest": "z" * 64}))
        self.assertIsNone(access.policy_verifier(self.path, caller="service"))

    def test_policy_limit_includes_trailing_whitespace(self):
        policy = json.dumps({"access_issuer": fx.ISSUER, "access_audience": fx.AUDIENCE}).encode()
        exact = policy.ljust(access.MAX_POLICY_BYTES)
        self.path.write_bytes(exact)
        self.assertIsNotNone(access.policy_verifier(self.path, caller="identity"))
        self.path.write_bytes(exact + b" ")
        self.assertIsNone(access.policy_verifier(self.path, caller="identity"))

    def test_a_missing_invalid_or_oversized_file_is_no_policy(self):
        self.assertIsNone(access.policy_verifier(self.path, caller="identity"))
        oversized = json.dumps(
            {
                "access_issuer": fx.ISSUER,
                "access_audience": fx.AUDIENCE,
                "padding": "x" * access.MAX_POLICY_BYTES,
            }
        ).encode()
        for content in (
            b"",
            b"{}",
            b"[]",
            b'{"access_issuer": 1, "access_audience": 2}',
            json.dumps({"access_issuer": fx.ISSUER}).encode(),
            oversized,
        ):
            with self.subTest(content=content[:40]):
                self.path.write_bytes(content)
                self.assertIsNone(access.policy_verifier(self.path, caller="identity"))


class SharedVectorsTests(unittest.TestCase):
    """Runs the JSON vectors of testdata/access-cases.json."""

    def test_shared_access_vectors(self):
        default_path = pathlib.Path(__file__).parents[1] / "testdata" / "access-cases.json"
        path = pathlib.Path(os.environ.get("ACCESS_CASES", str(default_path)))
        vectors = json.loads(path.read_text(encoding="utf-8"))
        for tc in vectors["policy_validation"]:
            with self.subTest(section="policy_validation", case=tc["name"]):
                if tc["valid"]:
                    access.AccessVerifier(
                        tc["issuer"], tc["audience"], caller=tc["caller"], client_digest=tc["client_digest"]
                    )
                else:
                    with self.assertRaises(ValueError):
                        access.AccessVerifier(
                            tc["issuer"], tc["audience"], caller=tc["caller"], client_digest=tc["client_digest"]
                        )
        with tempfile.TemporaryDirectory() as tmp:
            policy_path = pathlib.Path(tmp) / "policy.json"
            for tc in vectors["policy_files"]:
                with self.subTest(section="policy_files", case=tc["name"]):
                    policy_path.write_text(tc["content"], encoding="utf-8")
                    got = access.policy_verifier(policy_path, caller=tc["caller"])
                    self.assertEqual(got is not None, tc["valid"])
        now = int(time.time())
        for tc in vectors["token_cases"]:
            with self.subTest(section="token_cases", case=tc["name"]):
                digest = fx.client_digest(vectors["client_name"]) if tc.get("pin_client_digest") else None
                verifier = access.AccessVerifier(
                    vectors["issuer"],
                    vectors["audience"],
                    caller=tc["caller"],
                    client_digest=digest,
                    jwks_client=fx.LocalKeys(),
                )
                token_caller = tc.get("token_caller", tc["caller"])
                claims = {
                    "iss": vectors["issuer"],
                    "aud": [vectors["audience"]],
                    **({"common_name": vectors["client_name"]} if token_caller == "service" else {}),
                    **tc.get("claims", {}),
                }
                if "exp_offset" in tc:
                    claims["exp"] = now + tc["exp_offset"]
                if "iat_offset" in tc:
                    claims["iat"] = now + tc["iat_offset"]
                if "nbf_offset" in tc:
                    claims["nbf"] = now + tc["nbf_offset"]
                headers = {"kid": tc["kid"]} if "kid" in tc else None
                token = fx.assertion(
                    caller=token_caller,
                    key=OTHER if tc.get("wrong_key") else fx.KEY,
                    headers=headers,
                    drop=tuple(tc.get("drop", ())),
                    **claims,
                )
                if tc["expect"] == "allow":
                    verifier.verify(token)
                else:
                    with self.assertRaises(access.InvalidAccessTokenError):
                        verifier.verify(token)


if __name__ == "__main__":
    unittest.main()
