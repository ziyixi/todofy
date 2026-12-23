"""What a failed model request means for its caller, the same in every app.

packages/ai-kit/testdata/failures.json holds this table and the TypeScript one (packages/ai-kit/src/failure.ts) to the
same meanings.
"""

from typing import Literal

type FailureKind = Literal["configuration", "content", "timeout", "infrastructure"]

_UNAVAILABLE: tuple[FailureKind, str] = ("infrastructure", "unavailable")
_REASONS: dict[str, tuple[FailureKind, str]] = {
    "MODEL_AUTH": ("configuration", "auth"),
    "MODEL_NOT_CONFIGURED": ("configuration", "not_configured"),
    "MODEL_NOT_ALLOWED": ("configuration", "not_allowed"),
    "MODEL_SPEND_LIMIT": ("configuration", "spend_limit"),
    "CALLER_SPEND_LIMIT": ("configuration", "spend_limit"),
    "MODEL_INVALID_REQUEST": ("content", "bad_input"),
    "MODEL_UNSUPPORTED_TOOL": ("content", "bad_answer"),
    "MODEL_INVALID_ANSWER": ("content", "bad_answer"),
    "MODEL_REFUSED": ("content", "bad_answer"),
    "MODEL_OUTPUT_LIMIT": ("content", "bad_answer"),
    "MODEL_TIMEOUT": ("timeout", "timeout"),
    "MODEL_QUOTA": ("infrastructure", "quota"),
    "MODEL_RATE_LIMIT": ("infrastructure", "rate_limit"),
    "CALLER_INFLIGHT_LIMIT": ("infrastructure", "rate_limit"),
    "MODEL_UNAVAILABLE": _UNAVAILABLE,
    "MODEL_BUSY": _UNAVAILABLE,
    "MODEL_MAINTENANCE": _UNAVAILABLE,
    "MODEL_STORAGE_UNAVAILABLE": _UNAVAILABLE,
    "MODEL_INTERNAL": _UNAVAILABLE,
    "CONVERSATION_CLOSED": _UNAVAILABLE,
    "CONVERSATION_BUSY": _UNAVAILABLE,
}
# A reason this build does not know goes by its google.rpc.Code.
_CODES: dict[int, tuple[FailureKind, str]] = {
    3: ("content", "bad_input"),
    4: ("timeout", "timeout"),
    7: ("configuration", "not_allowed"),
    8: ("infrastructure", "rate_limit"),
    9: ("configuration", "not_configured"),
    16: ("configuration", "auth"),
}


def failure_meaning(reason: str, rpc_code: int) -> tuple[FailureKind, str]:
    """The kind that decides what to do next, and a safe word for a status or a log (packages/ai-kit/src/failure.ts)."""
    return _REASONS.get(reason) or _CODES.get(rpc_code, _UNAVAILABLE)
