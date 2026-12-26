"""jobkit against synthetic answers: failure codes, event lines, run's outcomes, secrets, retries, Storage batches,
list pages and bounded reads; one loopback HTTP server for the urllib transport. No network, no real keys."""

import ast
import hashlib
import http.server
import io
import json
import os
import signal
import sys
import tempfile
import threading
import unittest
import urllib.parse
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import jobkit

ORIGIN = "https://storage.example.test"
KEY = "sto_" + "k" * 43


def lines(output: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in output.getvalue().splitlines()]


class Storage:
    """A synthetic namespace: answers batches from a script of statuses (200 once it is used up), list pages of
    `page` keys and reads; records each request's headers."""

    def __init__(self, statuses=(), page=3, proven_backup=None):
        self.statuses = list(statuses)
        self.page = page
        self.proven_backup = proven_backup
        self.objects: dict[str, bytes] = {}
        self.batches: list[list[str]] = []
        self.headers: list[dict[str, str]] = []
        self.limits: list[int] = []

    def __call__(self, request, *, timeout, limit):
        assert timeout > 0
        self.limits.append(limit)
        self.headers.append({name.lower(): value for name, value in request.header_items()})
        status = self.statuses.pop(0) if self.statuses else 200
        if status != 200:
            return jobkit.Response(status, {"retry-after": "1"} if status == 429 else {})
        url = urllib.parse.urlsplit(request.full_url)
        if request.get_method() == "POST" and url.path == "/api/storage/v1/content":
            manifest = json.loads(request.get_header("X-storage-batch"))
            body, offset, keys = request.data, 0, []
            for entry in manifest["objects"]:
                data = body[offset : offset + entry["size_bytes"]]
                assert jobkit.content_hash(data) == entry["content_hash"]
                self.objects[entry["key"]] = data
                keys.append(entry["key"])
                offset += entry["size_bytes"]
            assert offset == len(body) and jobkit.content_hash(body) == manifest["content_hash"]
            self.batches.append(keys)
            return jobkit.Response(200, {}, b"{}")
        if request.get_method() == "POST" and url.path == "/api/storage/v1/list":
            query = json.loads(request.data)
            keys = sorted(key for key in self.objects if key.startswith(query["prefix"]))
            start = int(query["cursor"] or 0)
            following = start + self.page
            page = {
                "objects": [
                    {
                        "key": key,
                        "revision": f"rev{index}",
                        "size_bytes": len(self.objects[key]),
                        "content_hash": jobkit.content_hash(self.objects[key]),
                    }
                    for index, key in enumerate(keys[start:following])
                ],
                "next_cursor": str(following) if following < len(keys) else "",
            }
            headers = {"x-storage-proven-backup": self.proven_backup} if self.proven_backup else {}
            return jobkit.Response(200, headers, json.dumps(page).encode())
        if request.get_method() == "GET" and url.path == "/api/storage/v1/content":
            key = urllib.parse.parse_qs(url.query)["key"][0]
            if key not in self.objects:
                return jobkit.Response(404)
            return jobkit.Response(200, {}, self.objects[key][: limit + 1])
        return jobkit.Response(405)


class CodesTests(unittest.TestCase):
    def test_a_code_is_declared_once_with_one_meaning(self):
        jobkit.declare_codes({"test_code": "a test's code"})
        jobkit.declare_codes({"test_code": "a test's code"})
        self.assertEqual(str(jobkit.JobError("test_code")), "test_code")
        with self.assertRaises(ValueError):
            jobkit.declare_codes({"test_code": "something else"})
        for invalid in ("Upper", "with-dash", "", "x" * 65):
            with self.assertRaises(ValueError):
                jobkit.declare_codes({invalid: "meaning"})
        with self.assertRaises(ValueError):
            jobkit.declare_codes({"no_meaning": ""})

    def test_an_undeclared_code_is_refused(self):
        with self.assertRaises(ValueError):
            jobkit.JobError("never_declared")
        self.assertIn("deadline", jobkit.FAILURE_CODES)
        self.assertIn("internal", jobkit.FAILURE_CODES)


class EventTests(unittest.TestCase):
    def test_one_line_of_plain_values(self):
        output = io.StringIO()
        with redirect_stdout(output):
            jobkit.emit("copied", objects=3, ok=True, name="x", ratio=0.5, none=None)
        self.assertEqual(
            output.getvalue(),
            '{"event":"copied","objects":3,"ok":true,"name":"x","ratio":0.5,"none":null}\n',
        )
        with self.assertRaises(TypeError):
            jobkit.emit("copied", rows=[1, 2])

    def run_job(self, main, ticks=(10.0, 10.25)):
        clock = iter(ticks)
        output = io.StringIO()
        with redirect_stdout(output):
            status = jobkit.run(main, job="test-job", clock=lambda: next(clock))
        return status, lines(output)

    def test_done_with_counts_or_failed_with_a_code(self):
        self.assertEqual(
            self.run_job(lambda: {"rows": 7}),
            (
                0,
                [
                    {"event": "started", "job": "test-job"},
                    {"event": "done", "job": "test-job", "duration_ms": 250, "rows": 7},
                ],
            ),
        )

        def refused():
            raise jobkit.JobError("upload_refused")

        self.assertEqual(
            self.run_job(refused)[1][-1],
            {
                "event": "failed",
                "job": "test-job",
                "code": "upload_refused",
                "duration_ms": 250,
            },
        )

        def broken():
            raise RuntimeError("a value that must not be logged")

        status, events = self.run_job(broken)
        self.assertEqual((status, events[-1]["code"]), (1, "internal"))
        self.assertNotIn("must not", json.dumps(events))

    def test_sigterm_is_the_deadline_and_the_handler_is_restored(self):
        # A previous job might itself have left the deadline handler installed.
        previous = signal.signal(signal.SIGTERM, signal.SIG_IGN)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)

        def stopped():
            os.kill(os.getpid(), signal.SIGTERM)
            return {"rows": 1}

        status, events = self.run_job(stopped)
        self.assertEqual((status, events[-1]["code"]), (1, "deadline"))
        self.assertIs(signal.getsignal(signal.SIGTERM), signal.SIG_IGN)

    def test_a_job_name_is_lowercase_with_dashes(self):
        with self.assertRaises(ValueError):
            jobkit.run(lambda: None, job="Bad Name")


class SecretTests(unittest.TestCase):
    def test_from_the_variable_or_the_mounted_file(self):
        self.assertEqual(jobkit.secret("TOKEN", {"TOKEN": "t1"}), "t1")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "token"
            path.write_text("t2\n", encoding="utf-8")
            self.assertEqual(jobkit.secret("TOKEN", {"TOKEN_FILE": str(path)}), "t2")
            for environ in ({}, {"TOKEN": ""}, {"TOKEN_FILE": str(path) + ".missing"}):
                with self.assertRaisesRegex(jobkit.JobError, "^secret_missing$"):
                    jobkit.secret("TOKEN", environ)


class RequestTests(unittest.TestCase):
    def test_a_user_agent_and_bounded_retries_of_retryable_answers(self):
        storage = Storage([503, 429, 0, 503])
        slept = []
        answer = jobkit.request(ORIGIN + "/x", transport=storage, sleep=slept.append)
        self.assertEqual((answer.status, slept), (503, [4, 1, 16]))
        self.assertEqual(storage.headers[0]["user-agent"], jobkit.USER_AGENT)
        once = Storage([401])
        self.assertEqual(
            jobkit.request(ORIGIN + "/x", transport=once, sleep=slept.append).status,
            401,
        )
        self.assertEqual(len(once.headers), 1)
        self.assertEqual(jobkit.retry_delay(jobkit.Response(429, {"retry-after": "600"}), 0, 60), 60)

        dated = jobkit.Response(429, {"retry-after": "Wed, 21 Oct 2015 07:28:00 GMT"})
        self.assertEqual(jobkit.retry_delay(dated, 1, 60), 8)

    def test_a_job_deadline_interrupts_the_request_without_a_retry(self):
        with patch.object(jobkit.OPENER, "open", side_effect=jobkit.JobError("deadline")) as opened:
            with self.assertRaisesRegex(jobkit.JobError, "^deadline$"):
                jobkit.request(ORIGIN + "/x", sleep=lambda _: self.fail("retried after the deadline"))
            opened.assert_called_once()

    def test_the_urllib_transport_bounds_the_body_follows_no_redirect_and_reports_no_answer_as_zero(
        self,
    ):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.server.agents.append(self.headers["User-Agent"])
                body = b"x" * 100 if self.path == "/big" else b"{}"
                status = {"/missing": 404, "/moved": 302}.get(self.path, 200)
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", "/big")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        server.agents = []
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            self.assertEqual(jobkit.request(base + "/big", limit=10).body, b"x" * 11)
            self.assertEqual(jobkit.request(base + "/missing", attempts=1).status, 404)
            # A redirect is the answer, not followed.
            self.assertEqual(jobkit.request(base + "/moved", attempts=1).status, 302)
            self.assertEqual(server.agents, [jobkit.USER_AGENT] * 3)
        finally:
            server.shutdown()
            server.server_close()
        closed = jobkit.request(base + "/x", attempts=2, sleep=lambda _: None, timeout=2)
        self.assertEqual(closed.status, 0)

    def test_a_body_cut_short_is_no_answer_and_is_sent_again(self):
        # A server that states 100 bytes (or a chunk of them), sends 50 and hangs up; /recovers answers whole next.
        requested: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                requested.append(self.path)
                self.send_response(404 if self.path == "/error" else 200)
                if self.path == "/chunked":
                    self.send_header("Transfer-Encoding", "chunked")
                else:
                    self.send_header("Content-Length", "100")
                self.end_headers()
                whole = self.path == "/recovers" and requested.count(self.path) > 1
                self.wfile.write((b"64\r\n" if self.path == "/chunked" else b"") + b"x" * (100 if whole else 50))
                self.close_connection = True

            def log_message(self, *_args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_address[1]}"
        for path in ("/length", "/chunked", "/error"):
            with self.subTest(path=path):
                answer = jobkit.request(url + path, attempts=2, sleep=lambda _: None)
                self.assertEqual((answer.status, answer.body, requested.count(path)), (0, b"", 2))
        answer = jobkit.request(url + "/recovers", sleep=lambda _: None)
        self.assertEqual((answer.status, len(answer.body), requested.count("/recovers")), (200, 100, 2))
        # The limit is reached before the cut: the caller sees an oversized body, not a missing one.
        self.assertEqual(len(jobkit.request(url + "/length", limit=10, attempts=1).body), 11)


class StorageTests(unittest.TestCase):
    def test_the_content_hash_is_dropboxs_block_hash(self):
        data = b"a" * (jobkit.BLOCK + 3)
        blocks = hashlib.sha256(data[: jobkit.BLOCK]).digest() + hashlib.sha256(data[jobkit.BLOCK :]).digest()
        self.assertEqual(jobkit.content_hash(data), hashlib.sha256(blocks).hexdigest())

    def test_batches_are_bounded_and_an_object_can_go_alone_last(self):
        storage = Storage()
        store = jobkit.StorageObjects(ORIGIN, KEY, transport=storage, sleep=lambda _: None)
        for index in range(40):
            store.put(f"b/{index:05d}", b"part %d" % index)
        store.put("b/big", b"x" * (store.BATCH_BYTES - 10))
        store.put("b/manifest.json", b"{}", alone=True)
        self.assertEqual([len(batch) for batch in storage.batches], [32, 8, 1, 1])
        self.assertEqual(storage.batches[-1], ["b/manifest.json"])
        self.assertEqual((store.objects, store.batches), (42, 4))
        sent = storage.headers[0]
        self.assertEqual(sent["authorization"], "Bearer " + KEY)
        self.assertEqual(sent["user-agent"], jobkit.USER_AGENT)
        self.assertEqual(sent["content-type"], "application/octet-stream")
        store.put("b/tail", b"t")
        store.flush()
        self.assertEqual(storage.batches[-1], ["b/tail"])

    def test_long_keys_split_the_header_before_the_body_or_object_limit(self):
        storage = Storage()
        store = jobkit.StorageObjects(ORIGIN, KEY, transport=storage)
        keys = [f"b/{i}/" + "x" * 190 for i in range(30)]
        for key in keys:
            store.put(key, b"x")
        store.flush()
        self.assertEqual(len(storage.batches), 2)
        self.assertEqual(storage.batches[0] + storage.batches[1], keys)
        for headers in storage.headers:
            self.assertLessEqual(len(headers["x-storage-batch"]), store.HEADER_BYTES)

    def test_a_retryable_batch_is_sent_again_a_bounded_number_of_times(self):
        storage = Storage([503, 429, 0])
        slept = []
        store = jobkit.StorageObjects(ORIGIN, KEY, transport=storage, sleep=slept.append)
        store.put("b/manifest.json", b"{}", alone=True)
        self.assertEqual((len(storage.batches), slept), (1, [4, 1, 16]))
        for statuses, code in (
            ([503] * 4, "upload_refused"),
            ([401], "upload_refused"),
            ([202], "upload_refused"),
            ([0] * 4, "upload_unreachable"),
        ):
            store = jobkit.StorageObjects(ORIGIN, KEY, transport=Storage(statuses), sleep=lambda _: None)
            with self.assertRaisesRegex(jobkit.JobError, f"^{code}$"):
                store.put("b/manifest.json", b"{}", alone=True)
        with self.assertRaisesRegex(jobkit.JobError, "^object_empty$"):
            store.put("b/empty", b"")

    def test_list_requires_the_last_page_and_an_explicit_cursor(self):
        storage = Storage(page=1)
        storage.objects = {"a/1": b"a", "a/2": b"b"}
        store = jobkit.StorageObjects(ORIGIN, KEY, transport=storage)
        store.MAX_LIST_PAGES = 1
        with self.assertRaisesRegex(jobkit.JobError, "^list_too_long$"):
            store.keys("a/")

        def incomplete(*args, **kwargs):
            return jobkit.Response(200, {}, b'{"objects":[]}')

        with self.assertRaisesRegex(jobkit.JobError, "^list_invalid$"):
            jobkit.StorageObjects(ORIGIN, KEY, transport=incomplete).keys("a/")

    def test_lists_and_bounded_reads(self):
        storage = Storage(page=2, proven_backup="manifests/2026-12-01T040000Z-base.json")
        store = jobkit.StorageObjects(ORIGIN, KEY, transport=storage, sleep=lambda _: None)
        for name in ("a/1", "a/2", "a/3", "b/1"):
            store.put(name, name.encode())
        store.flush()
        self.assertEqual(store.keys("a/"), ["a/1", "a/2", "a/3"])
        self.assertEqual(store.proven_backup, "manifests/2026-12-01T040000Z-base.json")
        listed = store.list_objects("a/")
        self.assertEqual([item["key"] for item in listed], ["a/1", "a/2", "a/3"])
        self.assertEqual(listed[0]["size_bytes"], 3)
        self.assertEqual(listed[0]["content_hash"], jobkit.content_hash(b"a/1"))
        self.assertEqual(store.read("a/2", 10), b"a/2")
        self.assertEqual((store.reads, store.read_bytes), (1, 3))
        with self.assertRaisesRegex(jobkit.JobError, "^object_too_large$"):
            store.read("a/2", 2)
        with self.assertRaisesRegex(jobkit.JobError, "^read_refused$"):
            store.read("a/missing", 10)
        for statuses, code in (
            ([403], "list_refused"),
            ([0] * 4, "storage_unreachable"),
        ):
            failing = jobkit.StorageObjects(ORIGIN, KEY, transport=Storage(statuses), sleep=lambda _: None)
            with self.assertRaisesRegex(jobkit.JobError, f"^{code}$"):
                failing.keys("a/")

        def malformed(_request, *, timeout, limit):
            return jobkit.Response(200, {}, b'{"objects": [], "next_cursor": 3}')

        with self.assertRaisesRegex(jobkit.JobError, "^list_invalid$"):
            jobkit.StorageObjects(ORIGIN, KEY, transport=malformed).keys("a/")

        def missing_meta(_request, *, timeout, limit):
            return jobkit.Response(200, {}, b'{"objects": [{"key": "a/1"}], "next_cursor": ""}')

        with self.assertRaisesRegex(jobkit.JobError, "^list_invalid$"):
            jobkit.StorageObjects(ORIGIN, KEY, transport=missing_meta).list_objects("a/")

    def test_only_an_https_origin_or_the_loopback(self):
        for origin in (
            "http://storage.example.test",
            "https://storage.example.test/path",
            "ftp://x",
        ):
            with self.assertRaisesRegex(jobkit.JobError, "^storage_origin_invalid$"):
                jobkit.StorageObjects(origin, KEY)
        jobkit.StorageObjects("http://127.0.0.1:8787", KEY)


class ModuleTests(unittest.TestCase):
    def test_one_standard_library_module_in_python_3_10_syntax(self):
        source = Path(jobkit.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source, feature_version=(3, 10))
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add((node.module or "").split(".")[0])
        self.assertTrue(imported)
        self.assertEqual(sorted(imported - set(sys.stdlib_module_names) - {"__future__"}), [])


class SharedVectorsTests(unittest.TestCase):
    """Runs the cross-language JSON vectors shared with packages/go-jobkit."""

    def test_shared_jobkit_vectors(self):
        path = Path(os.environ.get("JOBKIT_CASES", Path(__file__).parents[1] / "testdata" / "jobkit-cases.json"))
        vectors = json.loads(path.read_text(encoding="utf-8"))
        for tc in vectors["origins"]:
            with self.subTest(section="origins", origin=tc["origin"]):
                if tc["valid"]:
                    jobkit.StorageObjects(tc["origin"], KEY)
                else:
                    with self.assertRaisesRegex(jobkit.JobError, "^storage_origin_invalid$"):
                        jobkit.StorageObjects(tc["origin"], KEY)
        for tc in vectors["codes"]:
            with self.subTest(section="codes", code=tc["code"]):
                if tc["valid"]:
                    jobkit.declare_codes({tc["code"]: tc["meaning"]})
                else:
                    with self.assertRaises(ValueError):
                        jobkit.declare_codes({tc["code"]: tc["meaning"]})
        for tc in vectors["retry_delays"]:
            with self.subTest(section="retry_delays", case=tc):
                headers = {"retry-after": tc["retry_after"]} if tc["retry_after"] else {}
                got = jobkit.retry_delay(jobkit.Response(tc["status"], headers), tc["attempt"], tc["max_delay"])
                self.assertEqual(got, tc["expect_seconds"])
        for tc in vectors["content_hashes"]:
            with self.subTest(section="content_hashes", name=tc["name"]):
                data = tc["fill"].encode() * tc["repeat"]
                self.assertEqual(jobkit.content_hash(data), tc["expect_hex"])
        # The keys are the ones storage/deploy/deploy-vars.mjs derives.
        for tc in vectors["storage_keys"]:
            with self.subTest(section="storage_keys", case=tc):
                if "expect_key" in tc:
                    self.assertEqual(jobkit.storage_key(tc["report_key"], tc["info"]), tc["expect_key"])
                else:
                    with self.assertRaisesRegex(jobkit.JobError, f"^{tc['expect_code']}$"):
                        jobkit.storage_key(tc["report_key"], tc["info"])
        for tc in vectors["storage_errors"]:
            with self.subTest(section="storage_errors", case=tc):
                store = jobkit.StorageObjects(ORIGIN, KEY, transport=Storage(tc["statuses"]), sleep=lambda _: None)
                with self.assertRaisesRegex(jobkit.JobError, f"^{tc['expect_code']}$"):
                    if tc["op"] == "put_alone":
                        store.put("b/manifest.json", b"{}", alone=True)
                    elif tc["op"] == "keys":
                        store.keys("a/")
                    elif tc["op"] == "read":
                        store.read("a/missing", 10)
                    else:
                        raise AssertionError(f"unknown op {tc['op']}")


if __name__ == "__main__":
    unittest.main()
