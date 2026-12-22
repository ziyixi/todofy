"""How long the service waits and how long a call may take, which a fault test shortens.

SERVICE_TIME_SCALE is above 0 and at most 1, and unset in production, as in packages/go-service.
"""

import os


def _scale() -> float:
    value = float(os.environ.get("SERVICE_TIME_SCALE") or "1")
    if not 0 < value <= 1:
        raise ValueError("SERVICE_TIME_SCALE")
    return value


SCALE = _scale()


def wait(seconds: float) -> float:
    """A pause between two tries."""
    return seconds * SCALE


def limit(seconds: float) -> float:
    """What a call may take. Its first second stays: a busy machine needs it for a service that does answer."""
    return min(seconds, 1) + max(0, seconds - 1) * SCALE
