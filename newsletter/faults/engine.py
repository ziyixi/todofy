"""The engine as its image starts it, for the fault tests.

`newsletter` and the daily job, with the test in the place of everything they
reach: a host they call over HTTPS is a mock on the loopback (SERVICE_HOSTS),
any other one is out of reach, and SERVICE_TIME_SCALE shortens their waits. The
content configuration is the tests' sample, cut down to one direction and one
topic. The engine's own code runs unchanged.
"""

import asyncio
from collections.abc import Awaitable, Callable, Iterator
import contextlib
import json
import os
import pathlib
import shutil
import socket
import sys
import tempfile
import time
from typing import Any
import unittest.mock as mock

import filled
import httpx
import ziyixi_access as access

import newsletter.cli as cli
import newsletter.console_access as console_access
import newsletter.content_config as content_config
import newsletter.trigger as trigger
import newsletter.workflow.researcher as researcher

ISSUER = "https://synthetic.cloudflareaccess.com"
AUDIENCE = "c" * 64
# The engine takes only HTTPS origins; the test gives loopback addresses.
NAMES = {
    "NEWSLETTER_MODEL_ROUTER_URL": "https://models.example.com",
    "TODO_API_BASE": "https://todofy.example.com",
}
ROOT = pathlib.Path(__file__).parents[2]
SAMPLE = ROOT / "newsletter/tests/fixtures/content-config"
DIRECTION = "03-world"
EDITORIAL = """\
max_public_items: 1
max_research_items: 0
max_deep: 0
max_research_candidates: 10
"""
REGISTRY = f"""\
version: 1
sources:
  - id: synthetic
    name: Synthetic News
    direction: {DIRECTION}
    kind: feed
    url: https://news.example.com/feed.xml
"""


def install_configuration(root: pathlib.Path) -> None:
    """Activate the sample, cut down to one direction and one topic."""
    with tempfile.TemporaryDirectory() as name:
        folder = pathlib.Path(name).resolve() / "content-config"
        shutil.copytree(SAMPLE, folder)
        shutil.rmtree(folder / "discovery/_sources")
        for path in (folder / "discovery").iterdir():
            if path.stem != DIRECTION:
                path.unlink()
        for name, text in (
            ("editorial.yaml", EDITORIAL),
            (researcher.REGISTRY_FILE, REGISTRY),
        ):
            (folder / name).unlink(missing_ok=True)
            (folder / name).write_text(text)
        content_config.install_snapshot(
            root, content_config.build_directory(folder, "5" * 40)
        )


def _limit(seconds: float, scale: float) -> float:
    """A shorter limit. Its first second stays, for a host that does answer."""
    return min(seconds, 1) + max(0, seconds - 1) * scale


def _answered_by(
    hosts: dict[str, str], scale: float
) -> Callable[..., Awaitable[httpx.Response]]:
    """The transport httpx has, sent to the test's mocks."""
    send = httpx.AsyncHTTPTransport.handle_async_request

    async def handle(
        transport: httpx.AsyncHTTPTransport, request: httpx.Request
    ) -> httpx.Response:
        # The researcher asks a pinned address and names the host beside it.
        name = request.extensions.get("sni_hostname", request.url.host)
        if f"https://{name}" not in hosts:
            raise httpx.ConnectError("Not a host of this test")
        address = httpx.URL(hosts[f"https://{name}"])
        request.url = request.url.copy_with(
            scheme="http", host=address.host, port=address.port
        )
        request.extensions["timeout"] = {
            part: limit and _limit(limit, scale)
            for part, limit in request.extensions["timeout"].items()
        }
        return await send(transport, request)

    return handle


async def _public_address(host: str) -> list[str]:
    return ["93.184.215.14"]


def _verifier(hosts: dict[str, str]) -> access.AccessVerifier:
    """The console's login check, with the synthetic issuer's keys."""
    keys = access.AccessKeys(hosts[ISSUER])
    return access.AccessVerifier(
        ISSUER, AUDIENCE, caller="identity", jwks_client=keys
    )


@contextlib.contextmanager
def in_the_test(hosts: dict[str, str], scale: float) -> Iterator[None]:
    """Everything outside the engine is the test's; its waits are shorter."""
    timeout, sleep, pause = asyncio.timeout, asyncio.sleep, time.sleep
    connect = socket.create_connection
    engine = ("127.0.0.1", int(os.environ["NEWSLETTER_PORT"]))

    def create_connection(
        address: tuple[str, int], *args: Any, **kwargs: Any
    ) -> socket.socket:
        # The engine's Service name, which the daily job and a stop call.
        return connect(
            engine if address[0] == "newsletter" else address, *args, **kwargs
        )

    with (
        mock.patch.object(
            httpx.AsyncHTTPTransport,
            "handle_async_request",
            _answered_by(hosts, scale),
        ),
        mock.patch.object(researcher, "resolve", _public_address),
        mock.patch.object(socket, "create_connection", create_connection),
        mock.patch.object(
            console_access, "load_policy", lambda: _verifier(hosts)
        ),
        mock.patch.object(
            asyncio,
            "timeout",
            lambda delay: timeout(delay and _limit(delay, scale)),
        ),
        mock.patch.object(asyncio, "sleep", lambda delay: sleep(delay * scale)),
        mock.patch.object(time, "sleep", lambda delay: pause(delay * scale)),
    ):
        yield


def main() -> None:
    """`serve`, `admin …` as in the image, or `daily …` as the CronJob.

    `fill` writes a database that has lived, for the rebuild drill.
    """
    if sys.argv[1] == "fill":
        filled.write(pathlib.Path(os.environ["NEWSLETTER_DATA_DIR"]))
        return
    hosts = json.loads(os.environ["SERVICE_HOSTS"])
    for variable, name in NAMES.items():
        hosts[name] = os.environ[variable]
        os.environ[variable] = name
    # Resolve the test root only. macOS may put it below the /var symlink.
    root = pathlib.Path(os.environ["NEWSLETTER_DATA_DIR"]).resolve(strict=True)
    configuration = root / "config"
    os.environ["NEWSLETTER_CONTENT_CONFIG_DIR"] = str(configuration)
    scale = float(os.environ.get("SERVICE_TIME_SCALE", "1"))
    with in_the_test(hosts, scale):
        if sys.argv[1] == "daily":
            trigger.main(sys.argv[2:])
            return
        if sys.argv[1] == "serve":
            install_configuration(configuration)
            sys.argv += ["--port", os.environ["NEWSLETTER_PORT"]]
        cli.main()


if __name__ == "__main__":
    main()
