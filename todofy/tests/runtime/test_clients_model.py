"""Common model client in real workerd through a test-only service binding."""

import json
from collections.abc import Iterator
from dataclasses import replace

import pytest

from tests.core_constants import SUMMARY_EMAIL, user_turn
from tests.fakes.model_router_fake import GENERATE_PATH, ModelRouterFake, error_reply, pick, text_reply
from tests.fakes.server import Reply
from tests.runtime.clients_probe import start_probe
from tests.runtime.harness import Worker

CAP = 16 << 10
CHUNK = 4096


@pytest.fixture(scope="module")
def upstream() -> Iterator[ModelRouterFake]:
    server = ModelRouterFake()
    yield server
    server.close()


@pytest.fixture(scope="module")
def probe(tmp_path_factory: pytest.TempPathFactory, upstream: ModelRouterFake) -> Iterator[Worker]:
    yield from start_probe(tmp_path_factory.mktemp("clients-model"), {"MODEL_ROUTER_FAKE_ORIGIN": upstream.url})


@pytest.fixture
def fake(upstream: ModelRouterFake) -> ModelRouterFake:
    upstream.reset()
    return upstream


def generate(probe: Worker, budget_ms: int = 10000, notice: str = "", **args) -> dict:
    inputs = {"notice": notice, "content": "合成邮件正文"}
    response = probe.hooks.post("/model", json={"inputs": inputs, "budget_ms": budget_ms} | args)
    assert response.status_code == 200, response.text
    return response.json()


def test_common_wire_preserves_prompt_framing_and_usage(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(text_reply("摘要", tokens=42))
    result = generate(probe, notice="正文不完整")
    assert (result["code"], result["output"], result["tokens"], result["attempts"]) == (None, "摘要", 42, 1)
    assert result["usage_available"]
    [sent] = fake.received("POST", GENERATE_PATH)
    body = sent.json()
    assert body["model"] == "gemini-3.5-flash-lite"
    assert body["instructions"] == [{"text": SUMMARY_EMAIL, "cache": True}]
    assert body["input"] == user_turn("合成邮件正文", "正文不完整")
    assert "x-goog-api-key" not in sent.headers and not sent.query


def test_local_fallback_calls_actual_models_and_aggregates_usage(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(error_reply(500))
    fake.queue_generate(text_reply("Final", tokens=73, model="reported-fallback"))
    result = generate(probe, fallback_models=["gemini-3.8-flash"])
    assert (result["code"], result["model"], result["tokens"], result["attempts"]) == (None, "reported-fallback", 73, 2)
    assert [call.requested_model for call in fake.calls()] == ["gemini-3.5-flash-lite", "gemini-3.8-flash"]
    assert not result["usage_available"]


@pytest.mark.parametrize(
    "status,code",
    [
        (400, "llm_request_rejected"),
        (401, "llm_request_rejected"),
        (403, "llm_request_rejected"),
        (429, "llm_quota"),
        (500, "summary_failed"),
    ],
)
def test_normalized_errors_keep_business_classification(probe: Worker, fake: ModelRouterFake, status: int, code: str):
    fake.queue_generate(error_reply(status, {"retry-after": "7"}))
    result = generate(probe)
    assert (result["output"], result["code"]) == (None, code)
    assert result["attempts"] == 1 and len(fake.calls()) == 1
    if status == 429:
        assert result["retry_after"] == 7


def test_unknown_usage_is_explicit_and_not_a_known_zero(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(Reply(200, {"output": "synthetic", "usage": {"available": False}}))
    result = generate(probe)
    assert result["output"] == "synthetic" and not result["usage_available"]


PICK = pick(1, "付款", "到期。")


def picks(probe: Worker) -> dict:
    inputs = {"topN": 2, "carryover": False, "content": "合成摘要"}
    return generate(probe, feature="todofy.daily-picks", inputs=inputs)


def test_a_declared_format_is_sent_with_its_limit_and_read_back(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(text_reply(json.dumps([PICK])))
    assert picks(probe)["output"] == [PICK]
    schema = fake.calls()[0].response_schema
    assert schema is not None and (schema["type"], schema["maxItems"]) == ("array", 2)
    assert set(schema["items"]["required"]) == set(PICK)


@pytest.mark.parametrize("answer", ["not JSON", "[{}]", json.dumps([PICK] * 3)])
def test_an_answer_of_another_shape_is_a_failed_call(probe: Worker, fake: ModelRouterFake, answer: str):
    fake.queue_generate(text_reply(answer))
    result = picks(probe)
    assert (result["output"], result["code"], result["attempts"]) == (None, "summary_failed", 1)
    # It was paid for.
    assert result["usage_available"] and result["tokens"] > 0


def test_explicit_public_model_is_sent_without_local_fallback_policy(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(text_reply("synthetic"))
    generate(probe, model="gpt-6.1-sol")
    assert [call.requested_model for call in fake.calls()] == ["gpt-6.1-sol"]


def test_no_time_left_does_not_invoke_the_router(probe: Worker, fake: ModelRouterFake):
    result = generate(probe, budget_ms=0)
    assert (result["output"], result["attempts"]) == (None, 0)
    assert fake.calls() == []


def test_an_answer_cut_off_mid_body_is_a_failed_call_the_ledger_retries_never_an_error(
    probe: Worker, fake: ModelRouterFake
):
    # The binding's body stream errors in Python (a JsException), on the saved model and on its fallback.
    for _ in range(2):
        fake.queue_generate(replace(text_reply("合成摘要" * 40, tokens=42), cut=True))
    result = generate(probe, fallback_models=["gemini-3.8-flash"])
    assert (result["output"], result["code"], result["attempts"]) == (None, "summary_failed", 2)
    assert not result["usage_available"]
    assert len(fake.calls()) == 2


def test_hanging_binding_is_cancelled_at_the_step_deadline(probe: Worker, fake: ModelRouterFake):
    fake.queue_generate(Reply(hang=True))
    result = generate(probe, budget_ms=1500)
    assert result["output"] is None and 1450 <= result["elapsed_ms"] < 4000
    assert fake.wait_for(lambda: fake.disconnects, timeout_s=5) == [GENERATE_PATH]


@pytest.mark.parametrize(
    ("chunks", "read"),
    [
        # 3.2 MiB: the fifth 4 KiB piece crosses 16 KiB, and the reader cancels the stream and reads nothing after it.
        (800, {"size": None, "pulled": CAP // CHUNK + 1, "cancelled": True}),
        (CAP // CHUNK, {"size": CAP, "pulled": CAP // CHUNK, "cancelled": False}),
    ],
)
def test_a_body_is_read_at_most_to_its_cap(probe: Worker, chunks: int, read: dict) -> None:
    """``readCapped`` on a stream of its own: whether an unfinished upload reaches the object at all is up to
    wrangler's local proxy, which passes chunks on only in large pieces."""
    response = probe.hooks.post("/read-capped", json={"chunk": CHUNK, "chunks": chunks, "limit": CAP})
    assert response.status_code == 200, response.text
    assert {key: value for key, value in response.json().items() if key != "elapsed_ms"} == read


# Keep last: nothing listens on the Router's port afterwards.
def test_an_unreachable_router_is_a_failed_call_the_ledger_retries_never_an_error(
    probe: Worker, fake: ModelRouterFake
) -> None:
    fake.close()
    result = generate(probe, fallback_models=["gemini-3.8-flash"])
    # A transient failure on both models, as for a 5xx: summary_failed keeps the mail in its automatic retries.
    assert (result["output"], result["code"], result["attempts"]) == (None, "summary_failed", 2)
    assert not result["usage_available"]
