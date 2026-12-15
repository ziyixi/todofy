"""Generated machine HTTP bindings; authenticate before touching the lazy JSON body."""

import hmac
import os
from collections.abc import Callable, Mapping
from enum import Enum
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.http_routes import decode_request, match_path
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import WireJsonError, to_wire

from ..status_daemon.config import Configuration
from .admission import Client as AdmissionClient
from .bundle_fetch import Registry
from .connector import Bridge
from .controller import Controller, Reads
from .host_converge import Messenger
from .host_store import HostLedger
from .intent import load as load_intent
from .kubernetes import DEFAULT_CA, DEFAULT_TOKEN, Client
from .resources import Renderer, repository
from .rollout import Ledger
from .store import Store

# The methods this router answers; GetNodeStatus's host view goes through Router.host. A daemon from before a method
# answers its route NOT_FOUND, which callers read as "not supported" (the host converge's HOST_INTENT_UNSUPPORTED).
RPCS = frozenset(
    {
        "CreateRelease",
        "GetRelease",
        "ResumeRelease",
        "GetReconcilePlan",
        "ReconcileRelease",
        "SetHostIntent",
        "StartHostConverge",
    }
)
# The exact body keys of the POST methods whose body is checked before decoding.
BODIES = {
    "CreateRelease": frozenset({"targets"}),
    "SetHostIntent": frozenset({"intent", "token", "newsletter_image_digest", "platform_image_digest"}),
    "StartHostConverge": frozenset({"intent_etag", "request_id"}),
}


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


class Router:
    def __init__(self, controller: Controller, token: str) -> None:
        self.controller, self.token = controller, token

    def authorize(self, headers: Mapping[str, str]) -> None:
        value = headers.get("Authorization", "")
        duplicates = hasattr(headers, "getlist") and len(headers.getlist("Authorization")) != 1
        if (
            not self.token
            or duplicates
            or not isinstance(value, str)
            or not hmac.compare_digest(value.encode("utf-8"), ("Bearer " + self.token).encode("utf-8"))
        ):
            raise _error(
                "UNAUTHENTICATED",
                CommonReason.UNAUTHORIZED,
                "Release machine authentication is required.",
            )

    def handle(
        self, method: str, target: str, headers: Mapping[str, str], read_body: Callable[[], object]
    ) -> tuple[int, dict]:
        self.authorize(headers)
        # The deploy client's polls come through the host connector: the upgrade bridge's proof of a new build.
        self.controller.authenticated()
        parsed = urlsplit(target)
        if parsed.fragment or len(parsed.query) > 2048:
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "The release query is invalid.",
            )
        for binding in api.HTTP_BINDINGS:
            if binding.rpc not in RPCS or binding.method != method:
                continue
            if match_path(binding, parsed.path) is None:
                continue
            body = read_body() if binding.method == "POST" else None
            if binding.rpc in BODIES and (not isinstance(body, dict) or set(body) != BODIES[binding.rpc]):
                raise _error(
                    "INVALID_ARGUMENT",
                    CommonReason.BAD_REQUEST,
                    "Only release targets may be supplied."
                    if binding.rpc == "CreateRelease"
                    else "Only the method's own fields may be supplied.",
                )
            try:
                request = decode_request(
                    binding,
                    parsed.path,
                    parse_qsl(
                        parsed.query,
                        keep_blank_values=True,
                        errors="strict",
                        max_num_fields=8,
                    ),
                    body,
                )
            except (WireJsonError, ValueError):
                raise _error(
                    "INVALID_ARGUMENT",
                    CommonReason.BAD_REQUEST,
                    "The release request is invalid.",
                ) from None
            operation = {
                "CreateRelease": self.controller.create,
                "GetRelease": self.controller.get,
                "ResumeRelease": self.controller.resume,
                "GetReconcilePlan": lambda request: self.controller.plan(),
                "ReconcileRelease": self.controller.reconcile,
                "SetHostIntent": self.controller.set_host_intent,
                "StartHostConverge": self.controller.start_host_converge,
            }[binding.rpc]
            return 200, to_wire(operation(request))
        raise _error(
            "NOT_FOUND",
            CommonReason.NOT_FOUND,
            "The requested release resource was not found.",
        )

    def summary(self) -> pb.ReleaseSummary | None:
        return self.controller.summary()

    def host(self, headers: Mapping[str, str]) -> pb.HostStatus:
        """GetNodeStatus's host view: the release credential, which also counts as the machine request root's echo
        waits for."""
        self.authorize(headers)
        self.controller.authenticated()
        return self.controller.host_status()

    def plan(self) -> pb.ReconcilePlan:
        return self.controller.plan()

    def close(self) -> None:
        self.controller.close()


def create_router(config: Configuration, read_service: Reads) -> Router:
    token = os.environ.get("PLATFORM_DEPLOY_TOKEN", "")
    send_token = os.environ.get("NEWSLETTER_SEND_TOKEN", "")
    if (
        len(token) < 24
        or len(send_token) < 24
        or any(character.isspace() for character in token + send_token)
        or hmac.compare_digest(token, send_token)
    ):
        raise ValueError("invalid_machine_credentials")
    state_dir = Path(os.environ.get("PLATFORM_STATE_DIR", "/var/lib/personal-cloud"))
    if not state_dir.is_absolute():
        raise ValueError("invalid_state_directory")
    # Create this as the volume owner before Gateway mounts its isolated subPath.
    (state_dir / "codex-gateway").mkdir(mode=0o700, parents=True, exist_ok=True)
    store = Store(state_dir / "releases.sqlite3")
    admission = AdmissionClient(send_token)
    intent = load_intent()
    controller = Controller(
        config,
        store,
        Client(
            config.namespace,
            token_file=os.environ.get("KUBERNETES_TOKEN_FILE", DEFAULT_TOKEN),
            ca_file=os.environ.get("KUBERNETES_CA_FILE", DEFAULT_CA),
        ),
        admission,
        Renderer(config),
        reads=read_service,
        process_request_id=os.environ.get("PLATFORM_RELEASE_REQUEST_ID", ""),
        intent=intent,
        connector=Bridge(),
        ledger=Ledger(config.repository, token),
        host=Messenger(
            HostLedger(store),
            admission,
            Registry(repository(config, "personal-cloud")),
            enabled=intent.host_converge,
        ),
    )
    controller.start()
    return Router(controller, token)
