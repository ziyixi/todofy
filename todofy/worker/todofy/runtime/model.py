"""Model Router transport; business prompts and summary failure handling stay in Todofy."""

import asyncio
from dataclasses import dataclass
from typing import Any

import js
from model_router_client import (
    GenerateRequest,
    HttpCall,
    HttpResult,
    Instruction,
    ModelClient,
    ModelRouterError,
)
from pyodide.ffi import JsException

from todofy.core import model_input
from todofy.core.vocab import Code
from todofy.runtime.config import integer
from todofy.runtime.interop import now_ms, read_capped, to_js


def client(env: Any, deadline_ms: int | None = None) -> ModelClient:
    async def transport(call: HttpCall) -> HttpResult:
        timeout_ms = int(call.timeout_seconds * 1000)
        if deadline_ms is not None:
            timeout_ms = min(timeout_ms, deadline_ms - now_ms())
        if timeout_ms <= 0:
            raise ModelRouterError("DEADLINE_EXCEEDED")
        controller = js.AbortController.new()
        options = {
            "method": call.method,
            "headers": {"content-type": "application/json"},
            "signal": controller.signal,
        }
        if call.body is not None:
            options["body"] = call.body.decode()
        request = js.Request.new("https://model-router.internal" + call.path, to_js(options))
        try:
            async with asyncio.timeout(timeout_ms / 1000):
                response = await env.MODEL_ROUTER.fetch(request)
                body = await read_capped(response.body, 3 << 20)
        except TimeoutError:
            raise ModelRouterError("DEADLINE_EXCEEDED") from None
        except (OSError, AttributeError, JsException) as exc:
            # A failed binding call or body stream (the Router's answer cut off mid-body, say) reaches Python as a
            # JsException: the call is unavailable, a summary failure the ledger retries, never an escaped exception.
            raise ModelRouterError("UNAVAILABLE") from exc
        finally:
            controller.abort()
        if body is None:
            raise ModelRouterError("UNAVAILABLE", "MODEL_ROUTER_INVALID_RESPONSE")
        return HttpResult(int(response.status), body)

    return ModelClient(transport)


@dataclass(frozen=True, slots=True)
class ModelVerdict:
    ok: bool
    code: Code | None = None
    retry_after: float = 0.0


@dataclass(frozen=True, slots=True)
class ModelResult:
    verdict: ModelVerdict
    text: str
    model: str
    tokens: int
    prompt_tokens: int = 0
    attempts: int = 0
    usage_available: bool = False
    # Model Router's estimate of what the attempts cost, in millionths of USD; None when any attempt may have spent
    # without the Router reporting an estimate (a failure other than a refusal, or usage without one).
    cost_microusd: int | None = 0


async def generate(
    env: Any,
    *,
    system: str,
    user: str,
    deadline_ms: int,
    model: str,
    response_schema: dict | None = None,
    preface: str = "",
    fallback_models: tuple[str, ...] = (),
) -> ModelResult:
    import json

    if deadline_ms <= now_ms():
        return ModelResult(ModelVerdict(False, Code.SUMMARY_FAILED), "", model, 0, usage_available=True)

    deadline_ms = min(deadline_ms, now_ms() + integer(env, "MODEL_TIMEOUT_MS", 180000))
    tokens, prompt_tokens, attempts = 0, 0, 0
    available = True
    cost: int | None = 0
    retry_after = 0.0
    code: Code | None
    result = ModelResult(ModelVerdict(False, Code.SUMMARY_FAILED), "", model, 0)
    for selected in dict.fromkeys((model, *fallback_models)):
        if deadline_ms <= now_ms():
            break
        request = GenerateRequest(
            model=selected,
            instructions=(Instruction(text=system, cache=True),),
            output_schema_json="" if response_schema is None else json.dumps(response_schema),
            input=model_input.user_turn(user, preface),
            timeout_ms=max(1000, min(840000, deadline_ms - now_ms())),
        )
        attempts += 1
        try:
            answer = await client(env, deadline_ms).generate(request)
        except ModelRouterError as error:
            rejected = error.code in {"INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "FAILED_PRECONDITION"}
            available &= rejected
            # A refused request spent nothing; any other failure (a timeout, say) may have.
            cost = cost if rejected else None
            code = (
                Code.LLM_REQUEST_REJECTED
                if rejected
                else Code.LLM_QUOTA
                if error.code == "RESOURCE_EXHAUSTED"
                else Code.SUMMARY_FAILED
            )
            result = ModelResult(
                ModelVerdict(False, code, retry_after), "", selected, tokens, prompt_tokens, attempts, available, cost
            )
            if rejected:
                break
            continue
        refusal, usage = answer.error, answer.usage
        if usage is not None:
            tokens += usage.input_tokens + usage.output_tokens
            prompt_tokens += usage.input_tokens
        available &= usage is not None and usage.available
        estimate = None if usage is None else usage.estimated_cost_microusd
        cost = None if cost is None or estimate is None else cost + estimate
        retry_after = max(retry_after, 0 if refusal is None else refusal.retry_after_seconds)
        code = (
            None
            if refusal is None
            else (
                Code.LLM_QUOTA
                if refusal.reason in {"MODEL_QUOTA", "MODEL_RATE_LIMIT", "MODEL_SPEND_LIMIT"}
                else Code.LLM_REQUEST_REJECTED
                if refusal.reason in {"MODEL_AUTH", "MODEL_NOT_CONFIGURED"}
                else Code.SUMMARY_FAILED
            )
        )
        result = ModelResult(
            ModelVerdict(refusal is None, code, retry_after),
            answer.output,
            answer.model or selected,
            tokens,
            prompt_tokens,
            attempts,
            available,
            cost,
        )
        if refusal is None or code == Code.LLM_REQUEST_REJECTED:
            break
    return result
