"""What an image says about itself: the recorded Access application, or none, and never one a listener would refuse."""

import json
import tempfile
import unittest
from pathlib import Path

import image_identity
from ziyixi_access import policy_verifier

ISSUER = "https://team.cloudflareaccess.com"
AUDIENCE = "a" * 64
DIGEST = "b" * 64


class ImageIdentityTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.profile, self.resources = self.root / "cloud.toml", self.root / "resources.toml"
        self.profile.write_text(f'access_issuer = "{ISSUER}"\n')

    def policy(self, caller, audience=AUDIENCE):
        self.resources.write_text(
            f'[access_audiences]\napp = "{audience}"\n[access_client_digests]\napp = "{DIGEST}"\n'
        )
        return image_identity.access_policy(self.profile, self.resources, "app", caller)

    def test_a_listener_reads_the_policy_it_is_given(self):
        for caller, digest in (("service", DIGEST), ("identity", None)):
            with self.subTest(caller):
                path = self.root / "build-info.json"
                path.write_text(json.dumps({"source_sha": "c" * 40, **self.policy(caller)}))
                verifier = policy_verifier(path, caller=caller)
                self.assertIsNotNone(verifier)
                self.assertEqual(
                    (verifier.issuer, verifier.audience, verifier.client_digest), (ISSUER, AUDIENCE, digest)
                )

    def test_an_application_without_an_audience_has_no_policy(self):
        self.resources.write_text(f'[access_audiences]\nother = "{AUDIENCE}"\n')
        self.assertEqual(image_identity.access_policy(self.profile, self.resources, "app", "service"), {})

    def test_a_recorded_audience_a_listener_would_refuse_fails_the_build(self):
        with self.assertRaisesRegex(ValueError, "Invalid Access audience"):
            self.policy("identity", audience="not-an-aud")


if __name__ == "__main__":
    unittest.main()
