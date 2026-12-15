"""Converge v2's confirmation (contracts/host-converge-v1 "Converge", `--echo-fd`).

After a run changed the host and every gate passed, converge prints the `confirming` line and waits on the read end of
the agent's pipe. The agent writes exactly `confirmed\\n` once the release daemon's echo, sent through the connector
after it saw the new `root_nonce`, proves the new connection carries requests to the cluster. Converge alone decides
how long it waits (WAIT_SECONDS); end of file, any other bytes or the deadline are CONVERGE_UNCONFIRMED, which rolls
the run back. A signal while it waits interrupts the run the way it interrupts any other step (CONVERGE_INTERRUPTED).
"""

import fcntl
import os
import select
import stat
import time

from config import BootstrapError, require

CONFIRMED = b"confirmed\n"
WAIT_SECONDS = 600.0


def channel(descriptor: int) -> int:
    """The descriptor is the read end of a pipe (CONVERGE_ECHO_FD_INVALID otherwise)."""
    try:
        found = os.fstat(descriptor)
        flags = fcntl.fcntl(descriptor, fcntl.F_GETFL)
    except OSError:
        raise BootstrapError("CONVERGE_ECHO_FD_INVALID") from None
    require(stat.S_ISFIFO(found.st_mode) and flags & os.O_ACCMODE == os.O_RDONLY, "CONVERGE_ECHO_FD_INVALID")
    return descriptor


def confirmed(descriptor: int, wait: float | None = None) -> None:
    """Exactly CONFIRMED on the pipe within `wait` seconds (WAIT_SECONDS), else CONVERGE_UNCONFIRMED. Nothing past the
    line is read."""
    deadline = time.monotonic() + (WAIT_SECONDS if wait is None else wait)
    received = b""
    while received != CONFIRMED:
        left = deadline - time.monotonic()
        require(left > 0, "CONVERGE_UNCONFIRMED")
        ready, _, _ = select.select([descriptor], [], [], left)
        if not ready:
            continue
        try:
            chunk = os.read(descriptor, len(CONFIRMED) - len(received))
        except OSError:
            raise BootstrapError("CONVERGE_UNCONFIRMED") from None
        received += chunk
        require(bool(chunk) and CONFIRMED.startswith(received), "CONVERGE_UNCONFIRMED")
