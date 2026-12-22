"""Fixtures for the black-box runtime tests; the machinery lives in harness.py.

Starting a server takes seconds, so a server is started once per pytest process for each configuration several modules
use (``worker``, ``stack``, ``paused_stack``, ``maintenance_stack``, ``auth_worker``). Each module still begins with
an empty D1 and the object's first state: ``Worker.reset`` runs after every module that used such a server. A module
that needs other variables, or leaves something behind that a reset cannot undo, starts its own with ``launch``.
"""

from collections.abc import Callable, Generator, Iterator

import pytest

from tests.fakes.model_router_fake import ModelRouterFake
from tests.runtime.harness import (
    GATEWAY_AUTH_CONFIG,
    PREVIOUS_WEBHOOK_TOKEN,
    REPORT_PASSWORD,
    REPORT_USER,
    WEBHOOK_TOKEN,
    AccessIssuer,
    Worker,
    sha256_hex,
    start_gateway,
)
from tests.runtime.ops_support import OpsStack, start_ops_stack

Launch = Callable[..., Worker]


def pipeline_vars(gemini: ModelRouterFake) -> dict[str, str]:
    """Secrets and upstream URLs for a fully configured Worker (timings are in the core's wrangler.test.toml)."""
    return {
        "MODEL_ROUTER_FAKE_ORIGIN": gemini.url,
        "MAIL_WEBHOOK_TOKEN_SHA256": sha256_hex(WEBHOOK_TOKEN),
        "MAIL_WEBHOOK_TOKEN_SHA256_PREVIOUS": sha256_hex(PREVIOUS_WEBHOOK_TOKEN),
        "REPORT_BASIC_AUTH_SHA256": sha256_hex(f"{REPORT_USER}:{REPORT_PASSWORD}"),
    }


@pytest.fixture(scope="session")
def shared_gemini() -> Iterator[ModelRouterFake]:
    """One fake for every server: a reset server calls no model."""
    server = ModelRouterFake()
    yield server
    server.close()


@pytest.fixture
def gemini(shared_gemini: ModelRouterFake) -> ModelRouterFake:
    shared_gemini.reset()
    return shared_gemini


def _shared[W: Worker](process: Generator[W]) -> Iterator[W]:
    server = next(process)
    server.snapshot()
    yield server
    process.close()


def _reset_after[W: Worker](server: W) -> Iterator[W]:
    yield server
    server.reset()


@pytest.fixture(scope="session")
def _worker(tmp_path_factory: pytest.TempPathFactory, shared_gemini: ModelRouterFake) -> Iterator[Worker]:
    yield from _shared(start_gateway(tmp_path_factory.mktemp("worker"), pipeline_vars(shared_gemini)))


@pytest.fixture(scope="module")
def worker(_worker: Worker) -> Iterator[Worker]:
    """The gateway and the core, fully configured."""
    yield from _reset_after(_worker)


@pytest.fixture(scope="session")
def _stack(tmp_path_factory: pytest.TempPathFactory, shared_gemini: ModelRouterFake) -> Iterator[OpsStack]:
    yield from _shared(start_ops_stack(tmp_path_factory.mktemp("stack"), pipeline_vars(shared_gemini)))


@pytest.fixture(scope="module")
def stack(_stack: OpsStack) -> Iterator[OpsStack]:
    """``worker`` behind the Worker that binds the Ops and Mail entrypoints and the object (ops_support.py)."""
    yield from _reset_after(_stack)


@pytest.fixture(scope="session")
def _paused_stack(tmp_path_factory: pytest.TempPathFactory, shared_gemini: ModelRouterFake) -> Iterator[OpsStack]:
    variables = pipeline_vars(shared_gemini) | {"PROCESSING_PAUSED": "true"}
    yield from _shared(start_ops_stack(tmp_path_factory.mktemp("paused"), variables))


@pytest.fixture(scope="module")
def paused_stack(_paused_stack: OpsStack) -> Iterator[OpsStack]:
    yield from _reset_after(_paused_stack)


@pytest.fixture(scope="session")
def _maintenance_stack(tmp_path_factory: pytest.TempPathFactory, shared_gemini: ModelRouterFake) -> Iterator[OpsStack]:
    variables = pipeline_vars(shared_gemini) | {"MAINTENANCE_MODE": "true"}
    yield from _shared(start_ops_stack(tmp_path_factory.mktemp("maintenance"), variables))


@pytest.fixture(scope="module")
def maintenance_stack(_maintenance_stack: OpsStack) -> Iterator[OpsStack]:
    yield from _reset_after(_maintenance_stack)


@pytest.fixture(scope="session")
def access() -> Iterator[AccessIssuer]:
    issuer = AccessIssuer()
    yield issuer
    issuer.server.close()


@pytest.fixture(scope="session")
def auth_worker(tmp_path_factory: pytest.TempPathFactory, access: AccessIssuer) -> Iterator[Worker]:
    """Real Access checks. No webhook or report digest on purpose: it also proves the 503 not_configured path."""
    yield from start_gateway(tmp_path_factory.mktemp("auth-worker"), {"ACCESS_ISSUER": access.url}, GATEWAY_AUTH_CONFIG)


@pytest.fixture(scope="module")
def launch(tmp_path_factory: pytest.TempPathFactory, shared_gemini: ModelRouterFake) -> Iterator[Launch]:
    """Start the gateway and core wired to the fake for this module; variables override ``pipeline_vars``."""
    running: list[Generator[Worker]] = []

    def start(**overrides: str) -> Worker:
        process = start_gateway(tmp_path_factory.mktemp("worker"), pipeline_vars(shared_gemini) | overrides)
        running.append(process)
        return next(process)

    yield start
    for process in running:
        process.close()
