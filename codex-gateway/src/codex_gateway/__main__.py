"""Keep CLI state private while sharing the existing login file."""

import os
import pathlib
import sys
import tempfile
import time

import uvicorn
from ziyixi_tracing import App, Traced, start

from codex_gateway.app import create_app
from codex_gateway.modelrouter import ModelExecutor

# A conversation lives only in this process, so a stop waits for the open ones. Its turns too: once the server stops
# listening it answers nobody, and the next Pod starts only after this one. The Pod's grace period
# (codex-gateway/app.toml, stop_seconds) covers this wait and one longest turn after it.
DRAIN_SECONDS = 1800


class Server(uvicorn.Server):
    """After a stop signal it keeps serving, new calls included, until no conversation is open and no turn runs."""

    def __init__(self, config: uvicorn.Config, executor: ModelExecutor) -> None:
        super().__init__(config)
        self.executor = executor
        self.stop_at: float | None = None

    async def on_tick(self, counter: int) -> bool:
        if not await super().on_tick(counter):
            return False
        if self.stop_at is None:
            self.stop_at = time.monotonic() + DRAIN_SECONDS
        return self.force_exit or not self.executor.busy() or time.monotonic() >= self.stop_at


def serve(app: App, executor: ModelExecutor) -> None:
    # Not CODEX_GATEWAY_PORT: Kubernetes gives that name the address of the Service codex-gateway.
    port = int(os.environ.get("CODEX_GATEWAY_LISTEN_PORT", "8080"))
    traced = Traced(app, start("codex-gateway"))
    server = Server(uvicorn.Config(traced, host="0.0.0.0", port=port, access_log=False), executor)
    server.run()
    if not server.started:
        sys.exit(1)


def main() -> None:
    shared_home = os.environ["CODEX_HOME"]
    shared_auth = pathlib.Path(shared_home) / "auth.json"
    if not shared_auth.is_absolute():
        raise ValueError("CODEX_HOME must be absolute")
    with tempfile.TemporaryDirectory(prefix="codex-gateway-home-") as directory:
        home = pathlib.Path(directory)
        (home / "auth.json").symlink_to(shared_auth)
        os.environ["CODEX_HOME"] = str(home)
        try:
            executor = ModelExecutor()
            serve(create_app(model_executor=executor), executor)
        finally:
            os.environ["CODEX_HOME"] = shared_home


if __name__ == "__main__":
    main()
