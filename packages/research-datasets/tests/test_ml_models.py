"""Synthetic model endpoint requests, shard acknowledgements and verified downloads."""

from __future__ import annotations

import hashlib
import io
import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest.mock import patch

from research_datasets import (
    DatasetError,
    __version__,
    load_bound_model,
    ml_models,
    publish_bound_model,
)

ENDPOINT = "https://models.example.test/ml/v1"
NOTEBOOK_SHA = "a" * 64


class Reply(io.BytesIO):
    def __init__(self, data, headers=None):
        super().__init__(data)
        self.headers = headers or {}
        self.status = 200


class ModelEndpoint:
    def __init__(self):
        self.shards = []
        self.calls = []
        self.bound = None
        self.bad_shard = False
        self.corrupt_download = False

    def open(self, request, timeout=None):
        self.calls.append(request.full_url)
        if request.get_header("Authorization") != "Bearer synthetic-write-key":
            raise AssertionError("A caller-owned model key is required")
        if (
            request.get_header("User-agent")
            != f"Todofy-Research-Datasets/{__version__}"
        ):
            raise AssertionError("Model requests must send the SDK User-Agent")
        url = urllib.parse.urlsplit(request.full_url)
        if url.path.endswith("/models/shards"):
            data = request.data
            if (
                request.get_header("X-content-sha256")
                != hashlib.sha256(data).hexdigest()
            ):
                raise AssertionError("The request must name its exact bytes")
            params = urllib.parse.parse_qs(url.query)
            index = int(params["index"][0])
            if index != len(self.shards):
                raise AssertionError("Shard indexes must be contiguous")
            self.shards.append(data)
            value = {
                "key": f"ml/models/{params['sha256'][0]}/part-{index:04d}.bin",
                "size_bytes": len(data),
                "sha256": "0" * 64
                if self.bad_shard
                else hashlib.sha256(data).hexdigest(),
                "content_hash": "c" * 64,
            }
            return Reply(json.dumps(value).encode())
        if url.path.endswith("/models:bind"):
            value = json.loads(request.data)
            manifest = value["manifest"]
            digest = hashlib.sha256(b"".join(self.shards)).hexdigest()
            if manifest["sha256"] != digest or value["notebook_sha256"] != NOTEBOOK_SHA:
                raise AssertionError(
                    "The manifest must bind the complete model and source"
                )
            self.bound = {
                "manifest_object_key": f"ml/models/{digest}/manifest.json",
                "sha256": digest,
                "size_bytes": sum(map(len, self.shards)),
                "shard_count": len(self.shards),
                "durable_confirmed": True,
                "notebook_sha256": NOTEBOOK_SHA,
            }
            return Reply(json.dumps(self.bound).encode())
        if url.path.endswith("/models/bound"):
            if self.bound is None:
                raise AssertionError("The model must be confirmed before reading")
            data = b"".join(self.shards)
            return Reply(
                b"corrupt" if self.corrupt_download else data,
                {"X-Content-Sha256": self.bound["sha256"]},
            )
        raise AssertionError("Unexpected model endpoint route")


class ModelHelpersTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / "model.bin"
        self.source.write_bytes(b"synthetic model")
        self.server = ModelEndpoint()
        self.enterContext(
            patch("urllib.request.build_opener", return_value=self.server)
        )

    def publish(self, **changes):
        return publish_bound_model(
            self.source,
            **{
                "base_url": ENDPOINT,
                "write_key": "synthetic-write-key",
                "version_id": "model-v1",
                "revision": 1,
                "notebook_sha256": NOTEBOOK_SHA,
                **changes,
            },
        )

    def download(self, destination):
        return load_bound_model(
            "model-v1",
            1,
            base_url=ENDPOINT,
            write_key="synthetic-write-key",
            destination=destination,
        )

    def test_complete_endpoint_and_multi_shard_round_trip(self):
        self.source.write_bytes(b"x" * ml_models.SHARD_BYTES + b"synthetic tail")
        binding = self.publish()
        self.assertEqual(
            [len(shard) for shard in self.server.shards],
            [24 * 1024 * 1024, len(b"synthetic tail")],
        )
        self.assertEqual(binding["shard_count"], 2)
        self.assertEqual(
            self.server.calls[0].split("?")[0], ENDPOINT + "/models/shards"
        )
        self.assertEqual(self.server.calls[-1], ENDPOINT + "/models:bind")
        destination = self.root / "consumer" / "model.bin"
        self.assertEqual(self.download(destination), destination.resolve())
        with destination.open("rb") as stream:
            self.assertEqual(
                hashlib.file_digest(stream, "sha256").hexdigest(), binding["sha256"]
            )
        self.assertEqual(destination.stat().st_mode & 0o777, 0o600)

    def test_a_bad_shard_acknowledgement_never_binds_the_model(self):
        self.server.bad_shard = True
        with self.assertRaises(DatasetError) as caught:
            self.publish()
        self.assertEqual(caught.exception.reason, "MODEL_RESPONSE_INVALID")
        self.assertIsNone(self.server.bound)
        self.assertEqual(len(self.server.calls), 1)

    def test_corrupt_download_keeps_the_existing_destination(self):
        self.publish()
        self.server.corrupt_download = True
        destination = self.root / "existing.bin"
        destination.write_bytes(b"keep")
        with self.assertRaises(DatasetError) as caught:
            self.download(destination)
        self.assertEqual(caught.exception.reason, "MODEL_DIGEST_MISMATCH")
        self.assertEqual(destination.read_bytes(), b"keep")
        self.assertEqual(list(self.root.glob(".model-*")), [])

    def test_invalid_origins_and_keys_fail_before_any_request(self):
        for value in (
            "http://models.example.test/ml/v1",
            "https://user:password@models.example.test/ml/v1",
            "https://models.example.test/ml/v1?x=1",
            "https://models.example.test/ml/v1#fragment",
            "https://[",
        ):
            with self.subTest(url=value), self.assertRaises(DatasetError) as caught:
                self.publish(base_url=value)
            self.assertEqual(caught.exception.reason, "BASE_URL_INVALID")
        for key in ("", "has whitespace", "line\nbreak"):
            with self.subTest(key=key), self.assertRaises(DatasetError) as caught:
                self.publish(write_key=key)
            self.assertEqual(caught.exception.reason, "KEY_MISSING")
        self.assertEqual(self.server.calls, [])

    def test_empty_model_and_invalid_revision_are_refused(self):
        self.source.write_bytes(b"")
        with self.assertRaises(DatasetError) as caught:
            self.publish()
        self.assertEqual(caught.exception.reason, "MODEL_EMPTY")
        for changes in (
            {"revision": True},
            {"revision": 0},
            {"revision": 1001},
            {"notebook_sha256": "wrong"},
            {"version_id": "../other"},
        ):
            with self.subTest(changes=changes), self.assertRaises(DatasetError):
                self.publish(**changes)
        self.assertEqual(self.server.calls, [])


if __name__ == "__main__":
    unittest.main()
