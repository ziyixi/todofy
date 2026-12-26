"""Wire transport tests with no network or provider implementation."""

import json
import os
import unittest
from pathlib import Path

import model_router_client as models


class FailureTests(unittest.IsolatedAsyncioTestCase):
    def test_every_failure_means_what_the_shared_table_says(self):
        table = Path(os.environ["AI_KIT_TESTDATA"], "failures.json").read_text(encoding="utf-8")
        for reason, rpc_code, kind, code in json.loads(table):
            with self.subTest(reason=reason, rpc_code=rpc_code):
                self.assertEqual(models.failure_meaning(reason, rpc_code), (kind, code))

    async def test_a_refusal_keeps_the_reason_the_router_gave(self):
        error = {"code": 429, "status": "RESOURCE_EXHAUSTED", "details": [{"reason": "CALLER_SPEND_LIMIT"}]}

        async def transport(call):
            return models.HttpResult(429, json.dumps({"error": error}).encode())

        with self.assertRaises(models.ModelRouterError) as refused:
            await models.ModelClient(transport).list_models()
        self.assertEqual(refused.exception.meaning, ("configuration", "spend_limit"))
        self.assertEqual(models.ModelRouterError("UNAVAILABLE").meaning, ("infrastructure", "unavailable"))


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_generate_sends_final_json_and_preserves_unknown_usage(self):
        calls = []

        async def transport(call):
            calls.append(call)
            return models.HttpResult(
                200,
                b'{"name":"requests/test","usage":{"available":false}}',
            )

        answer = await models.ModelClient(transport).generate(
            models.GenerateRequest(
                input="synthetic",
                model="gpt-6.1-sol",
                timeout_ms=840000,
            )
        )
        self.assertFalse(answer.usage.available)
        self.assertEqual(calls[0].path, "/api/model/v1/generations:generate")
        self.assertEqual(calls[0].timeout_seconds, 855)
        self.assertEqual(json.loads(calls[0].body)["model"], "gpt-6.1-sol")
        await models.ModelClient(transport).generate(models.GenerateRequest(input="synthetic", model="gpt-6.1-sol"))
        self.assertEqual(calls[1].timeout_seconds, 125)

    async def test_conversation_flat_body_and_empty_cleanup_acknowledgement(self):
        calls = []

        async def transport(call):
            calls.append(call)
            return models.HttpResult(200, b"{}")

        client = models.ModelClient(transport)
        await client.create_conversation(
            models.CreateConversationRequest(name="conversations/fixture", model="gpt-6.1-sol")
        )
        self.assertEqual(calls[0].path, "/api/model/v1/conversations")
        self.assertEqual(
            json.loads(calls[0].body),
            {"name": "conversations/fixture", "model": "gpt-6.1-sol"},
        )
        await client.close_conversation(models.CloseConversationRequest(name="conversations/fixture"))
        self.assertEqual(calls[1].path, "/api/model/v1/conversations/fixture:close")
        self.assertEqual(json.loads(calls[1].body), {})

    async def test_batch_context_turn_is_awaited_by_name(self):
        calls = []
        replies = [
            b'{"name":"requests/fixture","pending":true}',
            b'{"name":"requests/fixture","output":"{}","usage":{"available":true}}',
        ]

        async def transport(call):
            calls.append(call)
            return models.HttpResult(200, replies[len(calls) - 1])

        client = models.ModelClient(transport)
        first = await client.await_turn(models.AwaitTurnRequest(name="conversations/fixture"))
        self.assertTrue(first.pending)
        second = await client.await_turn(models.AwaitTurnRequest(name="conversations/fixture"))
        self.assertFalse(second.pending)
        self.assertEqual(second.output, "{}")
        self.assertEqual(calls[0].path, "/api/model/v1/conversations/fixture:awaitTurn")
        self.assertEqual([call.timeout_seconds for call in calls], [150, 150])
        self.assertEqual(json.loads(calls[0].body), {})

    async def test_cleanup_rejects_a_nonempty_success_response(self):
        async def transport(call):
            return models.HttpResult(200, b'{"state":"open"}')

        with self.assertRaises(models.ModelRouterError):
            await models.ModelClient(transport).close_conversation(
                models.CloseConversationRequest(name="conversations/fixture")
            )

    async def test_rpc_failures_drop_response_text(self):
        async def transport(call):
            return models.HttpResult(
                429,
                b'{"error":{"status":"RESOURCE_EXHAUSTED","message":"synthetic-private"}}',
            )

        with self.assertRaises(models.ModelRouterError) as caught:
            await models.ModelClient(transport).list_models()
        self.assertEqual(caught.exception.code, "RESOURCE_EXHAUSTED")
        self.assertNotIn("synthetic-private", str(caught.exception))

    async def test_invalid_and_duplicate_wire_json_are_rejected(self):
        for body in (b'{"models":[],"models":[]}', b"not JSON", b'{"unexpected":true}'):

            async def transport(call, body=body):
                return models.HttpResult(200, body)

            with self.assertRaises(models.ModelRouterError):
                await models.ModelClient(transport).list_models()

    async def test_embed_sends_request_and_parses_embedding(self):
        calls = []

        async def transport(call):
            calls.append(call)
            return models.HttpResult(
                200,
                b'{"model":"text-embedding-3-small","vectors":[{"values":[0.25,-0.5]}]}',
            )

        embedding = await models.ModelClient(transport).embed(
            models.EmbedRequest(
                model="text-embedding-3-small",
                inputs=("hello",),
            )
        )
        self.assertEqual(embedding.model, "text-embedding-3-small")
        self.assertEqual(len(embedding.vectors), 1)
        self.assertEqual(embedding.vectors[0].values, (0.25, -0.5))
        self.assertEqual(calls[0].method, "POST")
        self.assertEqual(calls[0].path, "/api/model/v1/embeddings:embed")
        self.assertEqual(calls[0].timeout_seconds, 125)
        self.assertEqual(
            json.loads(calls[0].body),
            {"model": "text-embedding-3-small", "inputs": ["hello"]},
        )

    async def test_oversize_response_is_rejected(self):
        async def transport(call):
            return models.HttpResult(200, b"{" + b" " * (16 * 1024 * 1024) + b"}")

        with self.assertRaises(models.ModelRouterError) as caught:
            await models.ModelClient(transport).list_models()
        self.assertEqual(caught.exception.code, "UNAVAILABLE")
        self.assertEqual(caught.exception.reason, "MODEL_ROUTER_INVALID_RESPONSE")


if __name__ == "__main__":
    unittest.main()
