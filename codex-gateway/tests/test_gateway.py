"""Synthetic slim HTTP transport and pinned runtime configuration checks."""

import asyncio
import contextlib
import json
import os
import pathlib
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from unittest.mock import AsyncMock, patch

import codex_cli_bin
import httpx
import uvicorn
from auth_fixtures import AUDIENCE, ISSUER, access_headers, local_jwks, verifier
from model_fixtures import FakeSdk, FakeTurn, StubExecutor
from ziyixi_proto.modelrouter.inference.v1.inference_pb import (
    CreateConversationRequest,
    GenerateRequest,
    Generation,
)
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import from_wire

from codex_gateway import __main__ as server
from codex_gateway import _launch
from codex_gateway._launch import runtime_environment
from codex_gateway.app import MAX_BODY_BYTES, create_app
from codex_gateway.model_api import result_events
from codex_gateway.modelrouter import ExecutionContext, ModelExecutor
from codex_gateway.runtime import MODELS, runtime_config, runtime_overrides

PATH = "/api/codex/v1/model/generations:generate"
MODEL = next(iter(MODELS))
BODY = {
    "model": MODEL,
    "input": "Synthetic JSON input",
    "output_schema_json": '{"type":"object"}',
}


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gateway-http-test-")
        self.home = pathlib.Path(self.temp.name)
        self.environment = patch.dict(os.environ, {"CODEX_HOME": str(self.home)}, clear=True)
        self.environment.start()
        self.jwks = local_jwks()
        self.jwks.start()
        self.executor = StubExecutor()
        self.app = create_app(model_executor=self.executor, access_verifier=verifier())
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test")

    async def asyncTearDown(self):
        await self.client.aclose()
        self.jwks.stop()
        self.environment.stop()
        self.temp.cleanup()

    async def test_slim_json_and_private_alias_use_the_generated_contract(self):
        first = await self.client.post(PATH, json=BODY, headers=access_headers())
        second = await self.client.post("/api/model/v1/generations:generate", json=BODY, headers=access_headers())
        self.assertEqual(first.status_code, 200)
        answer = from_wire(Generation, first.json(), strict=True).message
        self.assertEqual(answer.model, MODEL)
        self.assertEqual(answer.output, '{"items":[]}')
        self.assertNotEqual(answer.name, second.json()["name"])
        self.assertEqual(len(self.executor.calls), 2)
        self.assertEqual(self.executor.calls[0][0].input, BODY["input"])
        self.assertEqual(first.headers["cache-control"], "no-store")
        self.assertNotIn("state", first.json())
        self.assertNotIn("reported_model", first.json())

    async def test_api_schema_and_documentation_routes_are_absent(self):
        for path in ("/docs", "/redoc", "/openapi.json"):
            with self.subTest(path=path):
                self.assertEqual((await self.client.get(path)).status_code, 404)

    async def test_removed_legacy_and_context_read_routes_are_absent(self):
        for path in ("/api/codex/v1/inference:run", "/api/codex/v1/inference:check"):
            self.assertEqual(
                (await self.client.post(path, json={}, headers=access_headers())).status_code,
                404,
            )
        self.assertEqual(
            (
                await self.client.get(
                    "/api/codex/v1/model/conversations/synthetic",
                    headers=access_headers(),
                )
            ).status_code,
            404,
        )

    async def test_metadata_catalog_has_only_the_actual_native_models(self):
        response = await self.client.get("/api/codex/v1/model/models", headers=access_headers())
        self.assertEqual(response.status_code, 200)
        models = response.json()["models"]
        self.assertEqual([item["id"] for item in models], ["gpt-6.2-sol", "gpt-6.1-sol"])
        self.assertEqual([item["display_name"] for item in models], ["Sol 6.2", "Sol 6.1"])
        self.assertEqual(self.executor.calls, [])

    async def test_invalid_fields_and_json_are_rejected_before_execution(self):
        bodies = [
            {**BODY, "request_id": "obsolete"},
            {**BODY, "config": {}},
            {**BODY, "input": 1},
            {**BODY, "model": "gpt-6-astra"},
            {**BODY, "max_output_tokens": 1},
            {**BODY, "timeout_ms": 840001},
            {**BODY, "output_schema_json": "invalid json"},
        ]
        for body in bodies:
            with self.subTest(body=body):
                self.assertEqual(
                    (await self.client.post(PATH, json=body, headers=access_headers())).status_code,
                    400,
                )
        for raw in (
            '{"model":"gpt-6.1-sol","input":"a","input":"b"}',
            '{"timeout_ms":NaN}',
        ):
            response = await self.client.post(
                PATH,
                content=raw,
                headers={**access_headers(), "content-type": "application/json"},
            )
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.executor.calls, [])

    async def test_media_type_and_utf8_wire_size_are_bounded(self):
        # Use a valid request so a decoding error cannot mask a missing header or size check.
        payload = json.dumps(BODY).encode()
        for content_type in ("text/plain", ""):
            response = await self.client.post(
                PATH,
                content=payload,
                headers={**access_headers(), "content-type": content_type},
            )
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.headers.get("cache-control"), "no-store")
            self.assertEqual(response.headers.get("x-content-type-options"), "nosniff")
        headers = {**access_headers(), "content-type": "application/json"}
        boundary = payload.ljust(MAX_BODY_BYTES)
        response = await self.client.post(PATH, content=boundary + b" ", headers=headers)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.executor.calls, [])
        accepted = await self.client.post(PATH, content=boundary, headers=headers)
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(len(self.executor.calls), 1)

    async def test_health_is_liveness_with_baked_release_identity_only(self):
        response = await self.client.get("/healthz")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            set(response.json()),
            {"service", "status", "source_sha", "release_request_id", "login_state"},
        )
        self.assertEqual(response.json()["login_state"], "unknown")
        self.assertEqual(response.json()["service"], "codex-gateway")
        info = self.home / "build-info.json"
        info.write_text(json.dumps({"source_sha": "a" * 40}))
        with (
            patch("codex_gateway.app.BUILD_INFO_FILE", info),
            patch.dict(os.environ, {"CODEX_GATEWAY_RELEASE_REQUEST_ID": "synthetic-release"}),
        ):
            app = create_app(model_executor=StubExecutor(), access_verifier=verifier())
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                health = (await client.get("/healthz")).json()
        self.assertEqual(health["source_sha"], "a" * 40)
        self.assertEqual(health["release_request_id"], "synthetic-release")

    async def test_sse_is_private_final_result_transport(self):
        response = await self.client.post(PATH, json=BODY, headers={**access_headers(), "accept": "text/event-stream"})
        self.assertEqual(response.status_code, 200)
        self.assertIn("text/event-stream", response.headers["content-type"])
        self.assertIn("event: ready", response.text)
        self.assertIn("event: result", response.text)
        self.assertNotIn("delta", response.text)
        self.assertIn(MODEL, response.text)

    async def test_context_create_two_turns_and_close_use_empty_acknowledgements(self):
        sdk = FakeSdk(FakeTurn(1), FakeTurn(2))
        executor = ModelExecutor(sdk=sdk)
        name = f"conversations/{uuid.uuid4()}"
        app = create_app(model_executor=executor, access_verifier=verifier())
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                created = await client.post(
                    "/api/codex/v1/model/conversations",
                    json={"name": name, "model": MODEL, "web_research": True},
                    headers={**access_headers(), "accept": "text/event-stream"},
                )
                self.assertEqual(created.status_code, 200)
                self.assertIn("event: result\ndata: {}", created.text)
                workspace = pathlib.Path(executor.contexts[name].directory.name)
                for text in ("first", "correction"):
                    result = await client.post(
                        PATH,
                        json={"conversation": name, "input": text},
                        headers=access_headers(),
                    )
                    self.assertEqual(result.status_code, 200)
                    self.assertEqual(result.json()["usage"]["input_tokens"], 101)
                for _ in range(2):
                    closed = await client.post(
                        f"/api/codex/v1/model/{name}:close",
                        json={},
                        headers=access_headers(),
                    )
                    self.assertEqual(closed.status_code, 200)
                    self.assertEqual(closed.json(), {})
                self.assertTrue(sdk.closed)
                self.assertFalse(workspace.exists())
        finally:
            await executor.shutdown()

    async def test_server_shutdown_closes_every_open_context_and_its_workspace(self):
        sdk = FakeSdk()
        executor = ModelExecutor(sdk=sdk)
        app = create_app(model_executor=executor, access_verifier=verifier())
        names = [f"conversations/{uuid.uuid4()}" for _ in range(2)]
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                for name in names:
                    created = await client.post(
                        "/api/codex/v1/model/conversations",
                        json={"name": name, "model": MODEL},
                        headers=access_headers(),
                    )
                    self.assertEqual(created.status_code, 200, created.text)
            workspaces = [pathlib.Path(executor.contexts[name].directory.name) for name in names]
            self.assertTrue(all(path.exists() for path in workspaces))
            self.assertFalse(sdk.closed)
        self.assertEqual(executor.contexts, {})
        self.assertTrue(sdk.closed)
        self.assertFalse(any(path.exists() for path in workspaces))

    async def test_heartbeat_error_and_disconnect_wait_for_operation_cleanup(self):
        async def slow():
            await asyncio.sleep(0.005)

        with patch("codex_gateway.model_api.HEARTBEAT_SECONDS", 0.001):
            frames = [frame async for frame in result_events(slow())]
        self.assertTrue(any("event: heartbeat" in frame for frame in frames))
        self.assertEqual(frames[-1], "event: result\ndata: {}\n\n")

        async def error():
            raise RpcError("UNAVAILABLE", "MODEL_UNAVAILABLE", "Safe failure")

        frames = [frame async for frame in result_events(error())]
        self.assertIn("event: error", frames[-1])
        cleaned = asyncio.Event()
        started = asyncio.Event()

        async def blocked():
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaned.set()

        stream = result_events(blocked())
        await anext(stream)
        await started.wait()
        await stream.aclose()
        self.assertTrue(cleaned.is_set())

    async def post_then_leave(self, app, path, body, leave):
        """POSTs `body` as uvicorn delivers it, reports the client gone once `leave` is set, and returns the stream."""
        messages = [{"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}]
        sent = []

        async def receive():
            if messages:
                return messages.pop()
            await leave.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            sent.append(message.get("body", b""))
            if b"event: result" in sent[-1]:
                leave.set()

        headers = {**access_headers(), "content-type": "application/json", "accept": "text/event-stream"}
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "headers": [(key.encode(), value.encode()) for key, value in headers.items()],
        }
        await asyncio.wait_for(app(scope, receive, send), 5)
        return b"".join(sent).decode()

    async def allow_close_later(self, sdk):
        await sdk.close_started.wait()
        await asyncio.sleep(0.01)
        sdk.allow_close.set()

    async def test_a_client_that_leaves_ends_its_running_call_and_only_that(self):
        conversations = "/api/codex/v1/model/conversations"
        for call in ("standalone", "turn", "create"):
            with self.subTest(call=call):
                turn = FakeTurn(block=True)
                sdk = FakeSdk(turn)
                executor = ModelExecutor(sdk=sdk)
                app = create_app(model_executor=executor, access_verifier=verifier())
                name = f"conversations/{uuid.uuid4()}"
                running, path, body = turn.started, PATH, {"model": MODEL, "input": "x"}
                if call == "turn":
                    # A caller that leaves with its result has nothing running to end: the context stays open.
                    created = {"name": name, "model": MODEL}
                    answer = await self.post_then_leave(app, conversations, created, asyncio.Event())
                    self.assertIn("event: result", answer)
                    self.assertIn(name, executor.contexts)
                    self.assertFalse(sdk.closed)
                    body = {"conversation": name, "input": "x"}
                elif call == "create":
                    sdk.allow_open.clear()
                    running, path, body = sdk.open_started, conversations, {"name": name, "model": MODEL}
                # The SDK takes its time to close, and the call's end waits for it.
                sdk.allow_close.clear()
                allowed = asyncio.create_task(self.allow_close_later(sdk))
                answer = await self.post_then_leave(app, path, body, running)
                await allowed
                self.assertNotIn("event: result", answer)
                self.assertTrue(sdk.closed)
                self.assertEqual(turn.interrupted, call != "create")
                self.assertEqual(executor.contexts, {})
                self.assertFalse(pathlib.Path(sdk.config.cwd).exists())


class EnvironmentTests(unittest.TestCase):
    def test_pinned_runtime_accepts_and_disables_operational_features_offline(self):
        with tempfile.TemporaryDirectory(prefix="codex-gateway-features-") as directory:
            home = pathlib.Path(directory)
            overrides = runtime_overrides(home)
            for settings in (overrides, runtime_overrides(home, web_research=True)):
                self.assertIn('forced_login_method="chatgpt"', settings)
                self.assertIn('approval_policy="never"', settings)
                self.assertIn('sandbox_mode="read-only"', settings)
                self.assertIn("mcp_servers={}", settings)
            command = [str(codex_cli_bin.bundled_codex_path())]
            for item in overrides:
                command.extend(["--config", item])
            command.extend(["features", "list"])
            result = subprocess.run(
                command,
                check=True,
                capture_output=True,
                text=True,
                timeout=10,
                env={"HOME": str(home), "CODEX_HOME": str(home), "PATH": os.defpath},
            )
            effective = {line.split()[0]: line.split()[-1] for line in result.stdout.splitlines() if line.strip()}
            for override in overrides:
                if override.startswith("features."):
                    feature = override.removeprefix("features.").split("=", 1)[0]
                    self.assertEqual(effective[feature], "false", feature)

    def test_final_exec_environment_excludes_api_keys_and_service_tokens(self):
        self.assertEqual(
            runtime_environment(
                {
                    "PATH": "/usr/bin",
                    "CODEX_HOME": "/login",
                    "OPENAI_API_KEY": "synthetic-api-key",
                    "ACCESS_ISSUER": ISSUER,
                    "ACCESS_AUDIENCE": AUDIENCE,
                    "GITHUB_TOKEN": "synthetic-github-token",
                }
            ),
            {"PATH": "/usr/bin", "CODEX_HOME": "/login"},
        )
        config = runtime_config(FakeSdk(), pathlib.Path("/login"), pathlib.Path("/tmp/workspace"))
        self.assertEqual(config.env, {"CODEX_HOME": "/login"})


class StopTests(unittest.IsolatedAsyncioTestCase):
    @contextlib.asynccontextmanager
    async def told_to_stop(self, executor, *, drain):
        """A gateway that got the stop signal: its task, and a call that asks whether it still answers."""
        config = uvicorn.Config(create_app(model_executor=executor), host="127.0.0.1", port=0, access_log=False)
        gateway = server.Server(config, executor)
        with patch.object(server, "DRAIN_SECONDS", drain):
            async with asyncio.timeout(30):
                serving = asyncio.create_task(gateway.serve())
                while not gateway.started:
                    await asyncio.sleep(0.01)
                port = gateway.servers[0].sockets[0].getsockname()[1]

                async def answers():
                    await asyncio.sleep(0.3)
                    async with httpx.AsyncClient() as client:
                        return (await client.get(f"http://127.0.0.1:{port}/healthz")).status_code

                gateway.should_exit = True  # what the stop signal sets
                yield serving, answers
                await serving

    async def test_a_stop_waits_for_open_conversations(self):
        executor = StubExecutor()
        executor.shutdown = AsyncMock()  # one still open is closed with the server
        name = f"conversations/{uuid.uuid4()}"
        executor.contexts[name] = ExecutionContext(options=CreateConversationRequest(name=name), deadline=0)
        async with self.told_to_stop(executor, drain=0.5):
            pass
        async with self.told_to_stop(executor, drain=60) as (serving, answers):
            self.assertEqual(await answers(), 200)
            self.assertFalse(serving.done())
            executor.contexts[name].closing = True  # also when its close then fails: nobody can use it any more

    async def test_a_stop_waits_for_a_turn_without_a_conversation(self):
        turn = FakeTurn(block=True)
        executor = ModelExecutor(sdk=FakeSdk(turn))
        with tempfile.TemporaryDirectory() as home:
            request = GenerateRequest(model=MODEL, input="Synthetic input")
            running = asyncio.create_task(executor.generate(request, pathlib.Path(home)))
            await turn.started.wait()
            async with self.told_to_stop(executor, drain=60) as (serving, answers):
                self.assertEqual(await answers(), 200)
                self.assertFalse(serving.done())
                running.cancel()
                await asyncio.wait({running})


class PrivateCliHome(unittest.TestCase):
    def test_cli_state_is_private_and_auth_writes_reach_the_original_file(self):
        with tempfile.TemporaryDirectory() as directory:
            shared = pathlib.Path(directory) / "login"
            shared.mkdir()
            auth = shared / "auth.json"
            auth.write_text("synthetic login")
            auth.chmod(0o600)
            inode = auth.stat().st_ino
            cache = shared / "models_cache.json"
            cache.write_text("newsletter cache")
            skill = shared / "skills" / ".system" / "newsletter-skill" / "SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text("newsletter skill")
            homes = []
            app = object()

            def serve(actual_app, executor):
                self.assertIs(actual_app, app)
                create_app.assert_called_once_with(model_executor=executor)
                home = pathlib.Path(os.environ["CODEX_HOME"])
                homes.append(home)
                self.assertNotEqual(home, shared)
                self.assertTrue((home / "auth.json").is_symlink())
                self.assertTrue(os.path.samefile(home / "auth.json", auth))
                (home / "models_cache.json").write_text("gateway cache")
                private_skill = home / "skills" / ".system" / "gateway-skill" / "SKILL.md"
                private_skill.parent.mkdir(parents=True)
                private_skill.write_text("gateway skill")
                with (
                    contextlib.closing(sqlite3.connect(home / "state.sqlite")) as database,
                    database,
                ):
                    database.execute("CREATE TABLE synthetic (id INTEGER)")
                # The pinned file store opens with truncate/write, preserving the inode.
                with (home / "auth.json").open("w") as target:
                    target.write("synthetic refreshed login")
                self.assertEqual(auth.stat().st_ino, inode)
                self.assertFalse((shared / "state.sqlite").exists())

            with (
                patch.dict(os.environ, {"CODEX_HOME": str(shared)}),
                patch.object(server, "create_app", return_value=app) as create_app,
                patch.object(server, "serve", side_effect=serve),
            ):
                server.main()
                self.assertEqual(os.environ["CODEX_HOME"], str(shared))
            self.assertEqual(len(homes), 1)
            self.assertFalse(homes[0].exists())
            self.assertEqual(auth.read_text(), "synthetic refreshed login")
            self.assertEqual(cache.read_text(), "newsletter cache")
            self.assertEqual(skill.read_text(), "newsletter skill")
            self.assertEqual(set(shared.iterdir()), {auth, cache, shared / "skills"})

    def test_the_port_is_never_the_address_kubernetes_sets_for_the_service(self):
        started = []

        class Started:
            started = True

            def __init__(self, config, _executor):
                started.append(config.port)

            def run(self):
                pass

        linked = {
            "CODEX_GATEWAY_PORT": "tcp://10.43.0.9:8080",
            "CODEX_GATEWAY_SERVICE_HOST": "10.43.0.9",
            "CODEX_GATEWAY_SERVICE_PORT": "8080",
        }
        with patch.object(server, "Server", Started):
            for given in ({}, {"CODEX_GATEWAY_LISTEN_PORT": "18080"}):
                with patch.dict(os.environ, {**linked, **given}):
                    server.serve(object(), StubExecutor())
        self.assertEqual(started, [8080, 18080])

    def test_server_failure_cleans_private_home_and_retains_shared_login(self):
        with tempfile.TemporaryDirectory() as directory:
            shared = pathlib.Path(directory)
            auth = shared / "auth.json"
            auth.write_text("synthetic login")
            homes = []

            def serve(_app, _executor):
                homes.append(pathlib.Path(os.environ["CODEX_HOME"]))
                raise RuntimeError("synthetic server failure")

            with (
                patch.dict(os.environ, {"CODEX_HOME": str(shared)}, clear=True),
                patch.object(server, "create_app", return_value=object()),
                patch.object(server, "serve", side_effect=serve),
                self.assertRaisesRegex(RuntimeError, "synthetic server failure"),
            ):
                server.main()
            self.assertEqual(len(homes), 1)
            self.assertFalse(homes[0].exists())
            self.assertEqual(auth.read_text(), "synthetic login")
            self.assertEqual(set(shared.iterdir()), {auth})


def running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    status = pathlib.Path(f"/proc/{pid}/stat")
    if sys.platform == "linux":
        try:
            stat = status.read_text()
        except (FileNotFoundError, ProcessLookupError):
            # Reaped before the open (ENOENT) or between the open and the read (ESRCH).
            return False
        return stat.split(")", 1)[1].strip().split()[0] != "Z"
    return True


class ProcessCleanupTests(unittest.TestCase):
    def test_a_process_that_exits_during_the_status_read_is_not_running(self):
        for error in (FileNotFoundError, ProcessLookupError):
            with (
                self.subTest(error=error.__name__),
                patch.object(sys, "platform", "linux"),
                patch.object(os, "kill"),
                patch.object(pathlib.Path, "read_text", side_effect=error),
            ):
                self.assertFalse(running(12345))

    def run_supervisor(self, directory: pathlib.Path, *, nested_parent: bool):
        receipt = directory / "pids"
        # Written whole, then renamed: the receipt never exists without both PIDs.
        staged = directory / "pids.tmp"
        child = (
            "import os,pathlib,subprocess,sys,time; "
            "child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']); "
            f"staged=pathlib.Path({str(staged)!r}); "
            "staged.write_text(str(os.getpid())+' '+str(child.pid)); "
            f"os.replace(staged,{str(receipt)!r}); "
            "time.sleep(60)"
        )
        launch = (
            "import importlib.util,sys,types; "
            f"spec=importlib.util.spec_from_file_location('launch',{_launch.__file__!r}); "
            "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module); "
            "sys.modules['codex_cli_bin']=types.SimpleNamespace("
            "bundled_codex_path=lambda:sys.executable,bundled_path_dir=lambda:None); "
            f"sys.argv=['synthetic-launch','-c',{child!r}]; module.main()"
        )
        if nested_parent:
            launch = f"import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',{launch!r}]); time.sleep(60)"
        parent = subprocess.Popen(
            [sys.executable, "-c", launch],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 5
            while not receipt.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(receipt.exists(), "Synthetic supervised process did not start")
            pids = [int(value) for value in receipt.read_text().split()]
            self.assertEqual(len(pids), 2)
            self.assertTrue(all(running(pid) for pid in pids))
            parent.send_signal(signal.SIGKILL if nested_parent else signal.SIGTERM)
            parent.wait(timeout=5)
            deadline = time.monotonic() + 5
            while any(running(pid) for pid in pids) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(any(running(pid) for pid in pids))
        finally:
            if parent.poll() is None:
                parent.kill()
                parent.wait(timeout=5)
            if receipt.exists():
                for pid in [int(value) for value in receipt.read_text().split()]:
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(pid, signal.SIGKILL)

    def test_sdk_process_termination_kills_descendants(self):
        with tempfile.TemporaryDirectory(prefix="model-supervisor-test-") as directory:
            self.run_supervisor(pathlib.Path(directory), nested_parent=False)

    @unittest.skipUnless(sys.platform == "linux", "Linux parent-death signal")
    def test_abrupt_server_parent_death_kills_model_descendants(self):
        with tempfile.TemporaryDirectory(prefix="model-supervisor-test-") as directory:
            self.run_supervisor(pathlib.Path(directory), nested_parent=True)
