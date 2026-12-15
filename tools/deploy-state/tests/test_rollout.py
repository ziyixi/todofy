"""rollout.py: Deploy signs each VPS release for the daemon and writes it into rollout.json on deploy-state."""

import base64
import json
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path

import rollout
import state
from api import ReleaseError
from release_identity import release_id
from test_state import BASE, REPO, FakeApi

A, B, C = "a" * 40, "b" * 40, "c" * 40
TOKEN = "t" * 32
NOW = datetime(2026, 12, 15, 8, 0, 5, tzinfo=UTC)
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
# The vector platform/tests/deployment/test_rollout.py checks: the daemon and this signer agree byte for byte.
VECTOR = {
    "release_id": "afc6aa50-5a15-461d-b93c-dbd9115ccacb",
    "source_sha": A,
    "targets": {"newsletter": "sha256:" + "b" * 64, "platform-runtime": "sha256:" + "c" * 64},
    "issued_at": "2026-10-02T12:00:00Z",
    "run": "42",
}
VECTOR_MAC = "81a71b292b39389092d5b5f28dfced755b5717f4ce367e17ace1b68359b4465b"
RECORD = {
    "platform_deploy": "true",
    "platform_source": A,
    "newsletter_image": IMAGES["newsletter"],
    "platform_image": IMAGES["platform"],
    "codex_gateway_deploy": "true",
    "codex_gateway_source": B,
    "codex_gateway_image": "ghcr.io/ziyixi/todofy-codex-gateway@sha256:" + "d" * 64,
    "kv_store_deploy": "false",
    "kv_store_source": "",
    "kv_store_image": "",
}


def entry(**changes: object) -> dict:
    value = rollout.entry_for("platform", A, IMAGES, token=TOKEN, run="42", now=NOW)
    return {**value, **changes}


def blob(document: object) -> dict:
    return {"content": base64.b64encode(json.dumps(document).encode()).decode()}


class Moving(FakeApi):
    """Another job commits to the branch while this one's first write is refused."""

    def __init__(self, answers: dict[str, object], moved: dict[str, object]) -> None:
        super().__init__(answers)
        self.moved = moved

    def call(self, path: str, *, method: str = "GET", body: object = None) -> object:
        if method != "GET" and self.write_errors:
            self.answers = self.moved
        return super().call(path, method=method, body=body)


class Signing(unittest.TestCase):
    def test_the_signature_is_the_vector_the_daemon_checks(self):
        self.assertEqual(rollout.signature(TOKEN, "runtime", VECTOR), VECTOR_MAC)
        self.assertEqual(rollout.signature(TOKEN, "runtime", {**VECTOR, "mac": "0" * 64}), VECTOR_MAC)

    def test_an_entry_is_the_release_tools_vps_release_creates_with_pinned_images(self):
        value = entry()
        self.assertEqual(
            {name: value[name] for name in value if name != "mac"},
            {
                "release_id": release_id(A),
                "source_sha": A,
                "targets": {"newsletter": "sha256:" + "b" * 64, "platform-runtime": "sha256:" + "c" * 64},
                "issued_at": "2026-12-15T08:00:05Z",
                "run": "42",
            },
        )
        self.assertEqual(value["mac"], rollout.signature(TOKEN, "runtime", value))
        gateway = rollout.entry_for(
            "codex-gateway", B, {"codex-gateway": RECORD["codex_gateway_image"]}, token=TOKEN, run="42", now=NOW
        )
        self.assertEqual(gateway["release_id"], release_id(B, standalone="codex-gateway"))
        self.assertEqual(gateway["mac"], rollout.signature(TOKEN, "codex-gateway", gateway))

    def test_anything_but_the_profiles_pinned_images_is_refused(self):
        for images, code in (
            ({**IMAGES, "newsletter": "ghcr.io/someone/else@sha256:" + "b" * 64}, "ROLLOUT_IMAGES_INVALID"),
            ({**IMAGES, "platform": "ghcr.io/ziyixi/todofy-platform:service-" + A}, "ROLLOUT_IMAGES_INVALID"),
            ({"newsletter": IMAGES["newsletter"]}, "ROLLOUT_IMAGES_INVALID"),
        ):
            with self.subTest(images=images), self.assertRaisesRegex(rollout.RolloutError, f"^{code}$"):
                rollout.entry_for("platform", A, images, token=TOKEN, run="42", now=NOW)
        for source, token, run in (("a" * 12, TOKEN, "42"), (A, "short", "42"), (A, TOKEN, "0"), (A, TOKEN, "")):
            with (
                self.subTest(source=source, token=token, run=run),
                self.assertRaisesRegex(rollout.RolloutError, "^ROLLOUT_INPUT_INVALID$"),
            ):
                rollout.entry_for("platform", source, IMAGES, token=token, run=run, now=NOW)


class Authorizing(unittest.TestCase):
    def test_each_released_vps_unit_on_main_and_green_is_signed(self):
        checked = []

        def green(github, repository, sha):
            checked.append(("green", sha))

        def forward(github, repository, unit, sha):
            checked.append(("forward", unit, sha))
            return True

        outputs, events = rollout.authorize(
            object(), REPO, RECORD, token=TOKEN, run="42", now=NOW, ci_green=green, forward=forward
        )
        self.assertEqual(set(outputs), {"platform_entry", "codex_gateway_entry", "kv_store_entry"})
        self.assertEqual(outputs["kv_store_entry"], "")
        self.assertEqual(json.loads(outputs["platform_entry"]), entry())
        self.assertEqual(json.loads(outputs["codex_gateway_entry"])["source_sha"], B)
        self.assertEqual(
            checked, [("green", A), ("forward", "platform", A), ("green", B), ("forward", "codex-gateway", B)]
        )
        self.assertEqual(
            events,
            [
                f"ROLLOUT_AUTHORIZED platform source={A[:12]} release={release_id(A)}",
                f"ROLLOUT_AUTHORIZED codex-gateway source={B[:12]} release={release_id(B, standalone='codex-gateway')}",
            ],
        )

    def test_a_red_main_run_stops_it_and_a_superseded_unit_is_left_out(self):
        def red(github, repository, sha):
            raise ReleaseError("RELEASE_CI_NOT_GREEN")

        with self.assertRaisesRegex(ReleaseError, "^RELEASE_CI_NOT_GREEN$"):
            rollout.authorize(object(), REPO, RECORD, token=TOKEN, run="42", now=NOW, ci_green=red)
        outputs, events = rollout.authorize(
            object(),
            REPO,
            RECORD,
            token=TOKEN,
            run="42",
            now=NOW,
            ci_green=lambda *_: None,
            forward=lambda github, repository, unit, sha: unit != "platform",
        )
        self.assertEqual(outputs["platform_entry"], "")
        self.assertNotEqual(outputs["codex_gateway_entry"], "")
        self.assertEqual(events[0], f"ROLLOUT_SUPERSEDED platform source={A[:12]}")

    def test_a_released_unit_without_a_source_is_refused(self):
        with self.assertRaisesRegex(rollout.RolloutError, "^ROLLOUT_INPUT_INVALID$"):
            rollout.authorize(
                object(),
                REPO,
                {**RECORD, "platform_source": ""},
                token=TOKEN,
                run="42",
                now=NOW,
                ci_green=lambda *_: None,
            )


KEPT = {"README.md": "x\n", "releases.json": "{}\n", "desired.json": "{}\n"}


class Publishing(unittest.TestCase):
    def branch(self, files: dict[str, str], rollout_document: object = None) -> dict[str, object]:
        if rollout_document is not None:
            files = files | {state.ROLLOUT_FILE: state.render(rollout_document)}
        answers: dict[str, object] = {
            f"{BASE}/git/ref/heads/deploy-state": {"object": {"sha": C}},
            f"{BASE}/git/commits/{C}": {"tree": {"sha": B}},
            f"{BASE}/git/trees/{B}?recursive=1": {
                "tree": [{"path": path, "type": "blob", "sha": state.blob_sha(text)} for path, text in files.items()]
            },
        }
        for text in files.values():
            answers[f"{BASE}/git/blobs/{state.blob_sha(text)}"] = blob(json.loads(text)) if text != "x\n" else {}
        return answers

    def written(self, api: FakeApi) -> tuple[dict, list[str]]:
        body = api.writes[0][2]
        assert isinstance(body, dict)
        tree = body["tree"]
        document = next(json.loads(item["content"]) for item in tree if item["path"] == state.ROLLOUT_FILE)
        return document, sorted(item["path"] for item in tree)

    def test_the_first_entry_starts_the_file_and_keeps_every_other_file(self):
        api = FakeApi(self.branch(KEPT | {"stale.json": "{}\n"}))
        self.assertEqual(rollout.publish(api, REPO, "platform", entry(), A), "2" * 40)
        document, paths = self.written(api)
        self.assertEqual(document, {"format": rollout.FORMAT, "releases": {"runtime": entry()}})
        self.assertEqual(paths, ["README.md", "desired.json", "releases.json", "rollout.json"])
        self.assertTrue(api.writes[1][2]["message"].startswith(f"Authorize the platform VPS release (main {A[:12]})"))

    def test_other_units_stay_and_a_later_authorization_is_never_replaced(self):
        gateway = {**entry(), "targets": {"codex-gateway": "sha256:" + "d" * 64}}
        later = entry(issued_at="2026-12-15T09:00:00Z")
        api = FakeApi(self.branch(KEPT, {"format": rollout.FORMAT, "releases": {"codex-gateway": gateway}}))
        rollout.publish(api, REPO, "platform", entry(), A)
        self.assertEqual(self.written(api)[0]["releases"], {"codex-gateway": gateway, "runtime": entry()})
        unchanged = FakeApi(self.branch(KEPT, {"format": rollout.FORMAT, "releases": {"runtime": later}}))
        self.assertIsNone(rollout.publish(unchanged, REPO, "platform", entry(), A))
        self.assertEqual(unchanged.writes, [])

    def test_a_file_of_another_shape_or_malformed_entries_are_dropped(self):
        for document in (
            {"format": "other", "releases": {"runtime": entry()}},
            {"format": rollout.FORMAT, "releases": {"runtime": {"mac": "x"}, "website": entry()}},
            [],
        ):
            with self.subTest(document=document):
                api = FakeApi(self.branch(KEPT, document))
                rollout.publish(api, REPO, "platform", entry(), A)
                self.assertEqual(self.written(api)[0]["releases"], {"runtime": entry()})

    def test_a_concurrent_commit_is_merged_not_overwritten(self):
        gateway = {**entry(), "targets": {"codex-gateway": "sha256:" + "d" * 64}}
        api = Moving(
            self.branch(KEPT),
            self.branch(KEPT, {"format": rollout.FORMAT, "releases": {"codex-gateway": gateway}}),
        )
        api.write_errors = [ReleaseError("PROVIDER_HTTP_422")]
        rollout.publish(api, REPO, "platform", entry(), A)
        trees = [write[2]["tree"] for write in api.writes if write[1].endswith("/git/trees")]
        final = next(json.loads(item["content"]) for item in trees[-1] if item["path"] == state.ROLLOUT_FILE)
        self.assertEqual(final["releases"], {"codex-gateway": gateway, "runtime": entry()})

    def test_a_malformed_entry_is_not_published(self):
        api = FakeApi(self.branch(KEPT))
        for value in ({**entry(), "extra": "1"}, {**entry(), "issued_at": "today"}, {**entry(), "targets": {}}):
            with self.subTest(value=value), self.assertRaisesRegex(rollout.RolloutError, "^ROLLOUT_ENTRY_INVALID$"):
                rollout.publish(api, REPO, "platform", value, A)
        self.assertEqual(api.writes, [])


class Command(unittest.TestCase):
    def test_authorize_writes_the_job_outputs_and_publish_refuses_a_bad_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            environ = {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "synthetic", "ROLLOUT_KV_STORE_DEPLOY": "false"}
            self.assertEqual(rollout.main(["authorize", "--github-output", str(output)], environ), 0)
            self.assertEqual(output.read_text(), "codex_gateway_entry=\nkv_store_entry=\nplatform_entry=\n")
        self.assertEqual(
            rollout.main(["publish", "--unit", "platform"], {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "x"}), 2
        )
        self.assertEqual(rollout.main(["publish", "--unit", "platform"], {"GITHUB_REPOSITORY": "bad"}), 2)


if __name__ == "__main__":
    unittest.main()
