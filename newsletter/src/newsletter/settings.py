"""Explicit configuration without implicit legacy .env or model API keys."""

from collections.abc import Callable
import dataclasses
import math
import os
import pathlib
import uuid
import zoneinfo

# The Router model ID Newsletter uses unless NEWSLETTER_MODEL names another:
# the Codex subscription's Sol 6.2 for every stage (owner, 2026-12-12), run by
# the VPS Codex gateway on the existing ChatGPT login, never an API key.
DEFAULT_MODEL = "gpt-6.2-sol"
# Story writing (writer and repair_writer) uses this one unless
# NEWSLETTER_WRITING_MODEL names another; discovery, selection and review keep
# DEFAULT_MODEL.
DEFAULT_WRITING_MODEL = "gpt-6.2-sol"
# Reasoning effort per editorial job (NEWSLETTER_EFFORTS, comma-separated
# purpose=effort pairs such as "discovery=medium,writer=high"); a job it does
# not name keeps the model's own default. The jobs are usage.PURPOSES, the
# efforts those every Router caller may ask for. Frozen into each run.
EFFORT_PURPOSES = frozenset(
    {
        "discovery",
        "selection",
        "writer",
        "reviewer",
        "repair_writer",
        "repair_reviewer",
    }
)
EFFORT_LEVELS = frozenset({"low", "medium", "high"})


def efforts_valid(efforts: tuple[tuple[str, str], ...]) -> bool:
    """Known jobs, each named once, with an effort every caller may use."""
    jobs = [job for job, _ in efforts]
    return len(set(jobs)) == len(jobs) and all(
        job in EFFORT_PURPOSES and effort in EFFORT_LEVELS
        for job, effort in efforts
    )


def _efforts_env(name: str) -> tuple[tuple[str, str], ...]:
    pairs = []
    for item in os.getenv(name, "").split(","):
        if not item.strip():
            continue
        job, separator, effort = item.partition("=")
        if not separator:
            raise ValueError(f"Set purpose=effort pairs for {name}")
        pairs.append((job.strip(), effort.strip()))
    efforts = tuple(sorted(pairs))
    if not efforts_valid(efforts):
        raise ValueError(
            f"Set {name} as purpose=effort pairs of known jobs, each once, "
            "with low, medium or high"
        )
    return efforts


def _number_env[Number: (int, float)](
    name: str, default: str, parse: Callable[[str], Number]
) -> Number:
    try:
        return parse(os.getenv(name, default))
    except ValueError:
        # Built-in numeric errors echo the input, which may be a misplaced key.
        # Suppress its context even when startup prints a traceback.
        raise ValueError(f"Set a valid numeric value for {name}") from None


def _boolean_env(name: str, default: str = "false") -> bool:
    value = os.getenv(name, default).lower()
    if value not in {"true", "false"}:
        raise ValueError(f"Set true or false for {name}")
    return value == "true"


@dataclasses.dataclass(frozen=True)
class Settings:
    """Explicit service settings with separate private send capabilities.

    Programmatic defaults equal the from_env defaults. Call validate before
    opening service resources.
    """

    data_dir: pathlib.Path = pathlib.Path(".data")
    mode: str = "mock"
    editor_backend: str = "mock"
    editor_token: str = dataclasses.field(default="", repr=False)
    send_token: str = dataclasses.field(default="", repr=False)
    monitor_token: str = dataclasses.field(default="", repr=False)
    # The deployment daemon's operations identity (ops_api.py); "" is off.
    ops_token: str = dataclasses.field(default="", repr=False)
    bootstrap_drain_key: str = ""
    time_zone: str = "America/Los_Angeles"
    job_timeout_seconds: float = 900
    max_body_bytes: int = 1_048_576
    max_packets: int = 20
    max_pending_jobs: int = 8
    notion_backend: str = "disabled"
    notion_token: str = dataclasses.field(default="", repr=False)
    notion_materials_data_source_id: str = ""
    notion_editions_data_source_id: str = ""
    notion_archive_private: bool = False
    # Copies of the Notion journal's materials and editions in the notes
    # app's archive (notes_archive.py), sent through Todofy's hooks host with
    # the private digest's credential: "disabled" or "todofy".
    notes_archive: str = "disabled"
    mail_backend: str = "fake"
    allow_send: bool = False
    resend_api_key: str = dataclasses.field(default="", repr=False)
    recipient_email: str = ""
    from_email: str = ""
    model_router_url: str = ""
    model_router_token: str = dataclasses.field(default="", repr=False)
    model: str = DEFAULT_MODEL
    writing_model: str = DEFAULT_WRITING_MODEL
    # (purpose, effort) pairs, sorted; empty keeps every model default.
    efforts: tuple[tuple[str, str], ...] = ()
    # Research turns through the provider's batch API at half the token
    # price (NEWSLETTER_BATCH); a turn still queued after the patience reruns
    # streamed. Frozen into each run like the models.
    batch: bool = False
    batch_patience_seconds: float = 2700
    todofy_backend: str = "disabled"
    todofy_base_url: str = "https://daily.ziyixi.science"
    todofy_user: str = dataclasses.field(default="", repr=False)
    todofy_password: str = dataclasses.field(default="", repr=False)
    todofy_mode: str = "recommendation"
    todofy_top: int = 5
    instructions_dir: pathlib.Path = (
        pathlib.Path(__file__).parent / "instructions"
    )
    collection_timeout_seconds: float = 600
    # The topic DAG is the only backend. The setting remains so a deployment
    # that still names the removed legacy backend fails startup visibly.
    workflow_backend: str = "dag"
    workflow_file: pathlib.Path = (
        pathlib.Path(__file__).parent / "workflows" / "daily.yaml"
    )
    discovery_dir: pathlib.Path = (
        pathlib.Path(__file__).parent / "instructions" / "discovery"
    )
    content_config_dir: pathlib.Path | None = None
    workflow_timeout_seconds: float = 5400
    # The owner console's read-only listener (console_api.py); 0 is off.
    console_port: int = 0

    @classmethod
    def from_env(cls) -> "Settings":
        """Read declared environment variables without loading dotenv files."""
        return cls(
            data_dir=pathlib.Path(os.getenv("NEWSLETTER_DATA_DIR", ".data")),
            mode=os.getenv("NEWSLETTER_MODE", "mock"),
            editor_backend=os.getenv("NEWSLETTER_EDITOR", "mock"),
            editor_token=os.getenv("NEWSLETTER_EDITOR_TOKEN", ""),
            send_token=os.getenv("NEWSLETTER_SEND_TOKEN", ""),
            monitor_token=os.getenv("NEWSLETTER_MONITOR_TOKEN", ""),
            ops_token=os.getenv("NEWSLETTER_OPS_TOKEN", ""),
            bootstrap_drain_key=os.getenv("NEWSLETTER_BOOTSTRAP_DRAIN_KEY", ""),
            time_zone=os.getenv("NEWSLETTER_TIME_ZONE", "America/Los_Angeles"),
            job_timeout_seconds=_number_env(
                "NEWSLETTER_JOB_TIMEOUT_SECONDS", "900", float
            ),
            notion_backend=os.getenv("NEWSLETTER_NOTION", "disabled"),
            notion_token=os.getenv("NOTION_TOKEN", ""),
            notion_materials_data_source_id=os.getenv(
                "NOTION_MATERIALS_DATA_SOURCE_ID", ""
            ),
            notion_editions_data_source_id=os.getenv(
                "NOTION_EDITIONS_DATA_SOURCE_ID", ""
            ),
            notion_archive_private=_boolean_env(
                "NEWSLETTER_NOTION_ARCHIVE_PRIVATE"
            ),
            notes_archive=os.getenv("NEWSLETTER_NOTES_ARCHIVE", "disabled"),
            mail_backend=os.getenv("NEWSLETTER_MAIL", "fake"),
            allow_send=os.getenv("NEWSLETTER_ALLOW_SEND", "false").lower()
            == "true",
            resend_api_key=os.getenv("RESEND_API_KEY", ""),
            recipient_email=os.getenv("RECIPIENT_EMAIL", ""),
            from_email=os.getenv("NEWSLETTER_FROM_EMAIL", ""),
            model_router_url=os.getenv("NEWSLETTER_MODEL_ROUTER_URL", ""),
            model_router_token=os.getenv("NEWSLETTER_MODEL_ROUTER_TOKEN", ""),
            model=os.getenv("NEWSLETTER_MODEL", DEFAULT_MODEL),
            writing_model=os.getenv(
                "NEWSLETTER_WRITING_MODEL", DEFAULT_WRITING_MODEL
            ),
            efforts=_efforts_env("NEWSLETTER_EFFORTS"),
            batch=_boolean_env("NEWSLETTER_BATCH"),
            batch_patience_seconds=_number_env(
                "NEWSLETTER_BATCH_PATIENCE_SECONDS", "2700", float
            ),
            todofy_backend=os.getenv("NEWSLETTER_TODOFY", "disabled"),
            todofy_base_url=os.getenv(
                "TODO_API_BASE", "https://daily.ziyixi.science"
            ),
            todofy_user=os.getenv("TODO_API_USER", ""),
            todofy_password=os.getenv("TODO_API_PASSWORD", ""),
            todofy_mode=os.getenv("NEWSLETTER_TODOFY_MODE", "recommendation"),
            todofy_top=_number_env("NEWSLETTER_TODOFY_TOP", "5", int),
            instructions_dir=pathlib.Path(
                os.environ["NEWSLETTER_INSTRUCTIONS_DIR"]
            )
            if os.getenv("NEWSLETTER_INSTRUCTIONS_DIR")
            else pathlib.Path(__file__).parent / "instructions",
            collection_timeout_seconds=_number_env(
                "NEWSLETTER_COLLECTION_TIMEOUT_SECONDS", "600", float
            ),
            workflow_backend=os.getenv("NEWSLETTER_WORKFLOW", "dag"),
            workflow_file=pathlib.Path(os.environ["NEWSLETTER_WORKFLOW_FILE"])
            if os.getenv("NEWSLETTER_WORKFLOW_FILE")
            else pathlib.Path(__file__).parent / "workflows" / "daily.yaml",
            discovery_dir=pathlib.Path(os.environ["NEWSLETTER_DISCOVERY_DIR"])
            if os.getenv("NEWSLETTER_DISCOVERY_DIR")
            else pathlib.Path(__file__).parent / "instructions" / "discovery",
            content_config_dir=pathlib.Path(
                os.environ["NEWSLETTER_CONTENT_CONFIG_DIR"]
            )
            if os.getenv("NEWSLETTER_CONTENT_CONFIG_DIR")
            else None,
            workflow_timeout_seconds=_number_env(
                "NEWSLETTER_WORKFLOW_TIMEOUT_SECONDS", "5400", float
            ),
            console_port=_number_env("NEWSLETTER_CONSOLE_PORT", "0", int),
        )

    @property
    def notion_v2(self) -> bool:
        """Use the dual database adapter only with both destinations set."""
        return bool(
            self.notion_materials_data_source_id
            and self.notion_editions_data_source_id
        )

    def validate(self) -> None:
        """Reject invalid limits, mixed live/mock adapters and unsafe paths."""
        self._validate_workflow()
        self._validate_todofy()
        self._validate_runtime()
        self._validate_notion()
        self._validate_delivery_limits()

    def _validate_workflow(self) -> None:
        if self.workflow_backend != "dag":
            raise ValueError(
                "NEWSLETTER_WORKFLOW must be dag; the legacy backend was "
                "removed"
            )
        if self.content_config_dir is not None and (
            self.content_config_dir.resolve()
            in {
                pathlib.Path("/"),
                pathlib.Path.home(),
                self.data_dir.resolve(),
            }
        ):
            raise ValueError(
                "Content configuration requires a dedicated directory"
            )
        if not efforts_valid(self.efforts):
            raise ValueError(
                "NEWSLETTER_EFFORTS must name known jobs once each with low, "
                "medium or high"
            )
        if (
            not math.isfinite(self.batch_patience_seconds)
            or not 60 <= self.batch_patience_seconds <= 21000
        ):
            raise ValueError(
                "NEWSLETTER_BATCH_PATIENCE_SECONDS must be between 60 and 21000"
            )
        if (
            not math.isfinite(self.workflow_timeout_seconds)
            or not 60 <= self.workflow_timeout_seconds <= 14400
        ):
            raise ValueError(
                "Workflow timeout must be within 60..14400 seconds"
            )
        if (
            not math.isfinite(self.collection_timeout_seconds)
            or not 0 < self.collection_timeout_seconds <= 1800
        ):
            raise ValueError(
                "Collection timeout must be within 0..1800 seconds per "
                "direction"
            )

    def _validate_todofy(self) -> None:
        if self.todofy_backend not in {"disabled", "fake", "todofy"}:
            raise ValueError(
                "NEWSLETTER_TODOFY must be disabled, fake or todofy"
            )
        if (
            self.todofy_mode not in {"recommendation", "summary"}
            or not 1 <= self.todofy_top <= 10
        ):
            raise ValueError("Invalid Todofy mode or item limit")
        if self.todofy_backend == "todofy" and not (
            self.todofy_user and self.todofy_password
        ):
            raise ValueError(
                "Todofy requires TODO_API_USER and TODO_API_PASSWORD"
            )
        if self.mode == "mock" and self.todofy_backend == "todofy":
            raise ValueError("Mock mode forbids real Todofy requests")
        if self.mode == "live" and self.todofy_backend == "fake":
            raise ValueError("Live mode forbids fake personal events")
        if self.notes_archive not in {"disabled", "todofy"}:
            raise ValueError(
                "NEWSLETTER_NOTES_ARCHIVE must be disabled or todofy"
            )
        # The journal alone feeds only the notes archive: without it, the
        # frozen records would be kept nowhere outside this disk.
        if self.notion_backend == "journal" and (
            self.notes_archive != "todofy" or self.todofy_backend != "todofy"
        ):
            raise ValueError(
                "NEWSLETTER_NOTION=journal requires "
                "NEWSLETTER_NOTES_ARCHIVE=todofy and the Todofy relay"
            )

    def _validate_runtime(self) -> None:
        directory = self.data_dir.resolve()
        if directory in {
            pathlib.Path(directory.anchor),
            pathlib.Path.home().resolve(),
            pathlib.Path.cwd().resolve(),
        }:
            raise ValueError(
                "Use a dedicated child directory for newsletter data"
            )
        if self.data_dir.is_symlink() or (
            directory.exists() and not directory.is_dir()
        ):
            raise ValueError(
                "Newsletter data must be a dedicated real directory"
            )
        if self.mode not in {"mock", "live"}:
            raise ValueError("NEWSLETTER_MODE must be mock or live")
        if self.console_port and not 1024 <= self.console_port <= 65535:
            raise ValueError("NEWSLETTER_CONSOLE_PORT must be 0 or 1024..65535")
        if self.editor_backend not in {"mock", "codex"}:
            raise ValueError("NEWSLETTER_EDITOR must be mock or codex")
        if self.notion_backend not in {"disabled", "fake", "notion", "journal"}:
            raise ValueError(
                "NEWSLETTER_NOTION must be disabled, fake, notion or journal"
            )
        if self.mail_backend not in {"fake", "resend"}:
            raise ValueError("NEWSLETTER_MAIL must be fake or resend")
        tokens = [self.editor_token, self.send_token]
        if self.bootstrap_drain_key and (
            len(self.bootstrap_drain_key) > 128
            or any(not 33 <= ord(c) <= 126 for c in self.bootstrap_drain_key)
        ):
            raise ValueError("Invalid bootstrap drain identity")
        if self.monitor_token:
            tokens.append(self.monitor_token)
        if self.ops_token:
            tokens.append(self.ops_token)
        if any(
            len(t) < 24 or len(t) > 512 or any(c.isspace() for c in t)
            for t in tokens
        ) or len(set(tokens)) != len(tokens):
            raise ValueError(
                "Configure distinct machine tokens (24+ characters)"
            )
        if self.mode == "mock" and (
            self.editor_backend != "mock"
            or self.mail_backend != "fake"
            or self.notion_backend == "notion"
        ):
            raise ValueError(
                "Mock mode forbids real model, Notion, and mail adapters"
            )
        if self.mode == "live" and self.editor_backend != "codex":
            raise ValueError(
                "Live mode requires the Codex editor; no mock fallback"
            )
        if self.editor_backend == "codex" and (
            not self.model_router_url.startswith("https://")
            or not self.model_router_token.strip()
        ):
            raise ValueError(
                "Configure NEWSLETTER_MODEL_ROUTER_URL and "
                "NEWSLETTER_MODEL_ROUTER_TOKEN for the server editor"
            )

    def _validate_notion(self) -> None:
        if type(self.notion_archive_private) is not bool:
            raise ValueError(
                "NEWSLETTER_NOTION_ARCHIVE_PRIVATE must be a boolean"
            )
        if bool(self.notion_materials_data_source_id) != bool(
            self.notion_editions_data_source_id
        ):
            raise ValueError(
                "Set both NOTION_MATERIALS_DATA_SOURCE_ID and "
                "NOTION_EDITIONS_DATA_SOURCE_ID"
            )
        if self.notion_v2:
            try:
                materials_id = uuid.UUID(self.notion_materials_data_source_id)
                editions_id = uuid.UUID(self.notion_editions_data_source_id)
            except (ValueError, TypeError, AttributeError):
                raise ValueError(
                    "Notion materials and editions require valid data "
                    "source IDs"
                ) from None
            if materials_id == editions_id:
                raise ValueError(
                    "Notion materials and editions require different data "
                    "sources"
                )
        if self.notion_backend == "journal" and not self.notion_v2:
            # The journal stays bound to its destination pair, so a later
            # return to Notion writes catches up without a migration.
            raise ValueError(
                "NEWSLETTER_NOTION=journal keeps "
                "NOTION_MATERIALS_DATA_SOURCE_ID and "
                "NOTION_EDITIONS_DATA_SOURCE_ID"
            )
        if self.notion_backend == "notion":
            if not self.notion_token:
                raise ValueError("Notion requires NOTION_TOKEN")
            # The single-database projection was removed; only the
            # materials/editions pair is supported.
            if not self.notion_v2:
                raise ValueError(
                    "Notion requires NOTION_MATERIALS_DATA_SOURCE_ID and "
                    "NOTION_EDITIONS_DATA_SOURCE_ID"
                )

    def _validate_delivery_limits(self) -> None:
        if self.mail_backend == "resend" and (
            not self.allow_send
            or not self.resend_api_key
            or not self.recipient_email
            or not self.from_email
        ):
            raise ValueError(
                "Resend requires explicit send enablement, key, from and "
                "recipient"
            )
        if (
            not math.isfinite(self.job_timeout_seconds)
            or not 0 < self.job_timeout_seconds <= 3600
        ):
            raise ValueError(
                "Job timeout must be finite and within 0..3600 seconds"
            )
        if (
            not 1 <= self.max_packets <= 32
            or not 1 <= self.max_pending_jobs <= 100
        ):
            raise ValueError("Invalid packet or queue limits")
        if not 1024 <= self.max_body_bytes <= 8 * 1024 * 1024:
            raise ValueError("Invalid request body limit")
        zoneinfo.ZoneInfo(self.time_zone)
