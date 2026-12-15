"""Durable, single-operation reconciliation that converges toward the declared intent (intent.toml): a process restart
resumes checkpoints, a held or failed release continues by itself after the declared retry time, and a drain that only
leftover activity holds up restarts the declared Deployments."""

import contextlib
import threading
import uuid
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from enum import Enum
from typing import Any, NamedTuple, Protocol

from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import from_wire, to_wire

from ..status_daemon.adapters import baked_source_sha
from ..status_daemon.config import Configuration, Workload
from . import connector as host_connector
from .admission import Admission, AdmissionBusy, AdmissionConflict, AdmissionUnavailable
from .host_store import StoredIntent
from .intent import Intent
from .kubernetes import DependencyUnavailable, Kube
from .reconcile import Planner
from .resources import Renderer
from .rollout import Authorized, RolloutUnavailable
from .store import Record, Store

WAIT_SECONDS = 600
# Where a stopped release goes back to the previous ready targets (Controller._roll_back): it stopped while its images
# were installed, applied or verified, never while draining (running work) or after activation.
ROLLBACK_CHECKPOINTS = frozenset({"install_self", "apply", "self_apply", "verify"})
STANDALONE_ROLLBACK_CHECKPOINTS = frozenset({"apply", "verify"})
# The namespace of the continuation identities the controller gives its own resumes: one per release and etag, so a
# resume repeated after a lost write is the same continuation.
CONTINUATION = uuid.UUID("0d6f6c2e-55b4-4c8b-9a51-7f4b2c1e9a37")


class _Invalidates(Protocol):
    def invalidate(self) -> None: ...


class Connector(Protocol):
    """The host connector's upgrade bridge (connector.Bridge)."""

    def authenticated(self) -> None: ...
    def step(self, identity: str) -> bool: ...


class HostMessenger(Protocol):
    """The host converge's messenger (host_converge.Messenger)."""

    def authenticated(self) -> None: ...
    def holding(self) -> bool: ...
    def step(self) -> bool: ...
    def set_intent(self, request: api.SetHostIntentRequest) -> pb.HostIntent: ...
    def start(
        self, request_id: str, intent_etag: str, release_refusal: Callable[[StoredIntent], str]
    ) -> pb.HostConverge: ...
    def view(self) -> pb.HostStatus: ...
    def close(self) -> None: ...


class Rollouts(Protocol):
    def read(self) -> tuple[tuple[Authorized, ...], int]: ...
    def close(self) -> None: ...


class Reads(Protocol):
    """The status service the controller verifies a release with (status_daemon.server.Service)."""

    @property
    def cache(self) -> _Invalidates: ...
    def snapshot(self) -> pb.NodeStatus: ...


class _Step(NamedTuple):
    """What one step of a platform release works from (Controller._step)."""

    record: Record
    targets: tuple[pb.ReleaseTarget, ...]
    platform: Workload
    platform_target: pb.ReleaseTarget
    gate_key: str
    resources: tuple[dict, ...]

    def platform_deployment(self) -> dict[str, Any]:
        """The rendered Deployment of the platform itself."""
        return next(
            item
            for item in self.resources
            if item["kind"] == "Deployment" and item["metadata"]["name"] == self.platform.deployment
        )


def _error_code(record: Record) -> str | None:
    """A release's fixed code: why it stopped, or RELEASE_ROLLED_BACK once it went back to the previous targets."""
    return record.error_code or ("RELEASE_ROLLED_BACK" if record.rolled_back else None)


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


def leftover(value: dict) -> bool:
    """Whether Newsletter's drain status shows tracked activity and nothing that could still own it: no running edition,
    workflow attempt, packet, delivery or Notion write, and no collection run. Such activity was left by a process that
    lost track of it (an activity left uncertain); only a new process settles it."""
    inflight = value["inflight"]
    return (
        inflight["activities"] > 0
        and not any(count for name, count in inflight.items() if name != "activities")
        and value["queued"]["collection_runs"] == 0
    )


class Controller:
    def __init__(
        self,
        config: Configuration,
        store: Store,
        kube: Kube,
        admission: Admission,
        renderer: Renderer,
        *,
        reads: Reads,
        source_sha: Callable[[], str | None] = baked_source_sha,
        process_request_id: str = "",
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        intent: Intent | None = None,
        connector: Connector | None = None,
        ledger: Rollouts | None = None,
        host: HostMessenger | None = None,
    ) -> None:
        self.config, self.store, self.kube, self.admission, self.renderer = (
            config,
            store,
            kube,
            admission,
            renderer,
        )
        self.reads, self.source_sha = reads, source_sha
        self.process_request_id, self.clock = process_request_id, clock
        self.workloads = renderer.workloads
        self.keys = {item.key for item in self.workloads.values()}
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.thread: threading.Thread | None = None
        self.worker_error: str | None = None
        self.step_lock = threading.Lock()
        self.installed: set[str] = set()
        self.planner = Planner(store, renderer, kube, admission, clock=clock, source_sha=source_sha)
        self.plan_cache: pb.ReconcilePlan | None = None
        self.plan_observed = 0.0
        # The declared intent; without one (tests of the bare state machine) nothing continues or restarts by itself.
        self.intent = intent
        # The host connector's upgrade bridge; without one the `connector` checkpoint only moves on.
        self.connector = connector
        # Per release: when its drain first saw only leftover activity, and when a remedy last restarted Deployments.
        self.stale_since: dict[str, datetime] = {}
        self.restarted: dict[str, datetime] = {}
        # The deploy-state ledger's signed VPS releases (rollout.json): when it was last read, and why the last read or
        # create from it did nothing, as a fixed code (None when it worked).
        self.ledger = ledger
        self.pulled: datetime | None = None
        self.pull_error: str | None = None
        # The host converge's messenger; without one the host methods are unimplemented and nothing holds releases.
        self.host = host

    def create(self, request: api.CreateReleaseRequest) -> pb.Release:
        selected, body = self._body(request)
        # Under the step lock no release finishes between the comparison and the insert.
        with self.step_lock:
            if self.host is not None and not self._known(request.release_id):
                self._refuse_held()
            if request.expected_source_sha is not None and self._base_changed(
                request.release_id, selected, request.expected_source_sha
            ):
                raise _error(
                    "ABORTED",
                    ErrorReason.RELEASE_BASE_CHANGED,
                    "Read the workloads' current release before creating the next one.",
                )
            record = self.store.create(request.release_id, body)
        self.wake.set()
        return self.release(record)

    def _body(self, request: api.CreateReleaseRequest) -> tuple[set[str], dict]:
        """The selected workload keys and the frozen release body, or INVALID_ARGUMENT for any other selection."""
        targets = request.release.targets
        selected = {target.workload_key for target in targets}
        paired = {self.workloads[key].key for key in ("newsletter", "personal-cloud")}
        gateway = self.workloads.get("codex-gateway")
        kv = self.workloads.get("kv-store")
        allowed_sets = [paired]
        if gateway:
            allowed_sets.append({gateway.key})
        if kv:
            allowed_sets.append({kv.key})
        if (
            len(targets) != len(selected)
            or selected not in allowed_sets
            or len({target.source_sha for target in targets}) != 1
            or any(target.request_id != request.request_id or target.generation is not None for target in targets)
        ):
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                (
                    "Select the paired runtime workloads, the Codex gateway or the KV store"
                    " with one source and creation identity."
                ),
            )
        return selected, {
            "request_id": request.request_id,
            "targets": [to_wire(target) for target in sorted(targets, key=lambda target: target.workload_key)],
        }

    def _known(self, identity: str) -> bool:
        """Whether the store already accepted this release: a retry of its creation is answered as before."""
        try:
            self.store.get(identity)
            return True
        except RpcError as error:
            if error.code != "NOT_FOUND":
                raise
        return False

    def _refuse_held(self) -> None:
        """HOST_CONVERGE_IN_PROGRESS while a host converge attempt holds releases."""
        if self.host is not None and self.host.holding():
            raise _error(
                "FAILED_PRECONDITION",
                ErrorReason.HOST_CONVERGE_IN_PROGRESS,
                "A host converge holds releases until root answers it or its deadline passes.",
            )

    def _base_changed(self, identity: str, keys: set[str], expected: str) -> bool:
        """Whether the selected workloads' deployed source (each one's newest ready release) is not `expected`.
        A retry of an accepted creation is answered by the store as before, whatever has finished since."""
        if self._known(identity):
            return False
        deployed = self.store.accepted_targets(keys)
        return len(deployed) != len(keys) or {target["source_sha"] for target in deployed} != {expected}

    def get(self, request: api.GetReleaseRequest) -> pb.Release:
        return self.release(self.store.get(request.name.split("/", 1)[1]))

    def authenticated(self) -> None:
        """An authenticated machine request reached the daemon: what the connector bridge confirms a new build by, and
        root's host agent the transport before and after a host converge changes the host."""
        if self.connector is not None:
            self.connector.authenticated()
        if self.host is not None:
            self.host.authenticated()

    def resume(self, request: api.ResumeReleaseRequest) -> pb.Release:
        identity = request.name.split("/", 1)[1]
        with self.step_lock if self.host is not None else contextlib.nullcontext():
            # A retry of an accepted continuation is answered as before; only a new one waits for a host converge.
            previous = None
            if self.host is not None:
                previous = self.store.resume_receipt(identity, request.etag, request.request_id)
            if previous is None:
                self._refuse_held()
            record = previous or self.store.resume(identity, request.etag, request.request_id)
        self.wake.set()
        return self.release(record)

    def _messenger(self) -> HostMessenger:
        if self.host is None:
            raise _error("UNIMPLEMENTED", CommonReason.METHOD_NOT_ALLOWED, "Host converges are not configured.")
        return self.host

    def set_host_intent(self, request: api.SetHostIntentRequest) -> pb.HostIntent:
        return self._messenger().set_intent(request)

    def start_host_converge(self, request: api.StartHostConvergeRequest) -> pb.HostConverge:
        """Under the step lock, so no release starts between the acceptance's checks and its record."""
        host = self._messenger()
        with self.step_lock:
            result = host.start(request.request_id, request.intent_etag, self._release_refusal)
        self.wake.set()
        return result

    def host_status(self) -> pb.HostStatus:
        return self._messenger().view()

    def _release_refusal(self, stored: StoredIntent) -> str:
        """Why the releases do not let a host converge start: RELEASE_ACTIVE while one is unfinished or the newest is
        not ready, INTENT_NOT_CURRENT when the newest ready releases of Newsletter and the platform deploy other images
        than the ones the intent came with ("" when neither)."""
        latest = self.store.latest()
        if self.store.active() is not None or (latest is not None and latest.phase != "ready"):
            return "RELEASE_ACTIVE"
        wanted = {
            self.workloads["newsletter"].key: stored.newsletter_digest,
            self.workloads["personal-cloud"].key: stored.platform_digest,
        }
        deployed = {
            target["workload_key"]: target["image_digest"] for target in self.store.accepted_targets(set(wanted))
        }
        return "" if deployed == wanted else "INTENT_NOT_CURRENT"

    def plan(self, *, fresh: bool = False) -> pb.ReconcilePlan:
        with self.step_lock:
            at = self.clock().timestamp()
            if fresh or self.plan_cache is None or at - self.plan_observed >= 30:
                self.plan_cache = self.planner.collect()
                self.plan_observed = at
            return self.plan_cache

    def reconcile(self, request: api.ReconcileReleaseRequest) -> pb.Release:
        frozen = to_wire(request)
        with self.step_lock:
            previous = self.store.reconcile_receipt(frozen)
            if previous is not None:
                return self.release(previous)
            self._refuse_held()
            plan = self.planner.collect()
            self.plan_cache, self.plan_observed = plan, self.clock().timestamp()
            if plan.state not in {"clean", "repairable"}:
                raise _error(
                    "FAILED_PRECONDITION",
                    ErrorReason.RECONCILE_MANUAL_REQUIRED,
                    "The runtime needs an explicit owner recovery action.",
                )
            if (
                plan.base_release != request.name
                or plan.base_etag != request.etag
                or plan.fingerprint != request.fingerprint
            ):
                raise _error(
                    "ABORTED",
                    ErrorReason.RECONCILE_PLAN_CHANGED,
                    "Read the fresh reconciliation plan before repairing.",
                )
            body = None
            if plan.state == "repairable":
                body = {
                    "request_id": request.request_id,
                    "targets": [{**target, "request_id": request.request_id} for target in self.planner.targets()],
                }
            record = self.store.reconcile(frozen, body)
            self.plan_cache = None
        self.wake.set()
        return self.release(record)

    def summary(self) -> pb.ReleaseSummary | None:
        record = self.store.latest()
        if record is None:
            return None
        result = pb.ReleaseSummary(
            name="releases/" + record.identity,
            request_id=record.body["request_id"],
            phase=record.phase,
            etag=record.etag,
            update_time=record.updated,
            error_code=_error_code(record),
        )
        return from_wire(pb.ReleaseSummary, to_wire(result), strict=True).message

    @staticmethod
    def release(record: Record) -> pb.Release:
        result = pb.Release(
            name="releases/" + record.identity,
            request_id=record.body["request_id"],
            targets=tuple(from_wire(pb.ReleaseTarget, value, strict=True).message for value in record.body["targets"]),
            phase=record.phase,
            etag=record.etag,
            create_time=record.created,
            update_time=record.updated,
            observed_workloads=tuple(
                from_wire(pb.WorkloadStatus, value, strict=True).message for value in record.observed
            ),
            error_code=_error_code(record),
            source_release=record.source_release or None,
        )
        return from_wire(pb.Release, to_wire(result), strict=True).message

    def start(self) -> None:
        if self.thread is not None:
            raise RuntimeError("already_started")
        self.thread = threading.Thread(target=self._run, name="release-controller", daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.stop.set()
        self.wake.set()
        if self.thread is not None:
            self.thread.join(timeout=30)
        self.admission.close()
        self.kube.close()
        if self.ledger is not None:
            self.ledger.close()
        if self.host is not None:
            self.host.close()

    def _run(self) -> None:
        while not self.stop.is_set():
            try:
                progressed = self.step()
                self.worker_error = None
                if progressed:
                    continue
            except Exception:  # noqa: BLE001 — a failed ledger is not permission for effects or raw tracebacks.
                self.worker_error = CommonReason.INTERNAL.name
            self.wake.wait(2)
            self.wake.clear()

    def _next(self, record: Record, phase: str, checkpoint: str, *, observed: tuple[dict, ...] = ()) -> None:
        self.store.checkpoint(record.identity, phase, checkpoint, observed=observed)

    def _hold(self, record: Record, reason: Enum, *, failed: bool = False, observed: tuple[dict, ...] = ()) -> None:
        if record.checkpoint in {"resume", "unsuspend", "connector", "finish"} and any(
            target["workload_key"] == self.workloads["newsletter"].key for target in record.body["targets"]
        ):
            # A lost resume acknowledgement may have reopened admission. Do not invent a closed gate
            # or force a different gate over unknown business work. Suspend new cron triggers if possible.
            with contextlib.suppress(DependencyUnavailable):
                self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
            if not observed:
                try:
                    observed = self._observations(self._snapshot())
                except Exception:  # noqa: BLE001 — a failed observation stays absent, never becomes "frozen".
                    observed = ()
        self.store.checkpoint(
            record.identity,
            "failed" if failed else "held",
            record.checkpoint,
            error_code=reason.name,
            observed=observed,
        )

    def _timed_out(self, record: Record, seconds: int = WAIT_SECONDS) -> bool:
        at = datetime.fromisoformat(record.updated)
        return (self.clock() - at).total_seconds() > seconds

    def _snapshot(self) -> pb.NodeStatus:
        self.reads.cache.invalidate()
        return self.reads.snapshot()

    def _observations(self, snapshot: pb.NodeStatus) -> tuple[dict, ...]:
        return tuple(to_wire(value) for value in snapshot.workloads if value.workload_key in self.keys)

    def _verified(self, snapshot: pb.NodeStatus, targets: Iterable[pb.ReleaseTarget], *, resumed: bool = False) -> bool:
        selected = {target.workload_key for target in targets}
        observed = {value.workload_key: value for value in snapshot.workloads if value.workload_key in selected}
        if set(observed) != selected:
            return False
        for wanted in targets:
            value = observed[wanted.workload_key]
            actual = value.release.actual
            desired = value.release.desired
            try:
                age = (self.clock() - datetime.fromisoformat(value.observed_at)).total_seconds()
            except ValueError:
                return False
            if (
                not 0 <= age <= 60
                or actual is None
                or desired is None
                or actual.generation is None
                or value.release.observed_generation != actual.generation
                or (actual.source_sha, actual.image_digest, actual.request_id)
                != (wanted.source_sha, wanted.image_digest, wanted.request_id)
                or (desired.source_sha, desired.image_digest, desired.request_id)
                != (wanted.source_sha, wanted.image_digest, wanted.request_id)
                or (wanted.generation is not None and actual.generation != wanted.generation)
                or value.process_state != "running"
                or value.health_state not in {"healthy", "unsupported", "degraded"}
            ):
                return False
            newsletter = wanted.workload_key == self.workloads["newsletter"].key
            gateway = self.workloads.get("codex-gateway")
            # The gateway's degraded health is its login (status_daemon adapters.codex_gateway), not its release.
            login = gateway is not None and wanted.workload_key == gateway.key
            if (
                value.health_state == "degraded"
                and not login
                and (not newsletter or value.unknown_count is None or value.unknown_count <= 0)
            ):
                return False
            if newsletter:
                if value.admission_state != ("accepting" if resumed else "frozen") or (
                    not resumed and value.unknown_count is None
                ):
                    return False
            elif value.admission_state != "unsupported":
                return False
            if resumed and value.release.state != "ready":
                return False
        return True

    def step(self) -> bool:
        hosted = self._host_step()
        return self._release_step() or hosted

    def _host_step(self) -> bool:
        """The host converge attempt's next step, outside the step lock (a bundle fetch takes a while): releases wait
        for it through the hold, never through the lock."""
        if self.host is None or self.stop.is_set():
            return False
        try:
            return self.host.step()
        except Exception:  # noqa: BLE001 — the messenger reports its own failures; the releases' step still runs.
            return False

    def _release_step(self) -> bool:
        entries = None if self.stop.is_set() else self._read_ledger()
        with self.step_lock:
            if self.stop.is_set():
                return False
            record = self.store.active()
            if record is None:
                if self.host is not None and self.host.holding():
                    # No continuation or pull starts while a host converge holds releases.
                    return False
                return self._continue_stopped() or (entries is not None and self._pull(entries))
            try:
                return self._step(record)
            except AdmissionConflict:
                self._hold(record, ErrorReason.RELEASE_HELD)
            except (DependencyUnavailable, AdmissionUnavailable):
                self._hold(record, CommonReason.UNAVAILABLE)
            except AdmissionBusy:
                if self._timed_out(record):
                    self._hold(record, ErrorReason.RELEASE_HELD)
            except RpcError as error:
                self._hold(
                    record,
                    CommonReason.UNAVAILABLE if error.code == "UNAVAILABLE" else ErrorReason.RELEASE_HELD,
                )
            except Exception:  # noqa: BLE001 — persist a safe failure; do not log private provider exceptions.
                self._hold(record, CommonReason.INTERNAL, failed=True)
            return False

    def _continue_stopped(self) -> bool:
        """Continue the newest release, at the checkpoint it reached, once it has been held or failed for the declared
        retry time: the same continuation an explicit resume makes, under the controller's own identity."""
        if self.intent is None:
            return False
        record = self.store.latest()
        if record is None or record.phase not in {"held", "failed"}:
            return False
        if not self._timed_out(record, self.intent.retry_seconds):
            return False
        if self._roll_back(record):
            return True
        continuation = uuid.uuid5(CONTINUATION, record.identity + ":" + record.etag)
        self.store.resume(record.identity, record.etag, str(continuation))
        return True

    def _roll_back(self, record: Record) -> bool:
        """Send a release back to what its workloads deploy now instead of continuing it, once it stopped again while
        installing, applying or verifying its images after `release.rollback_after` continuations. It then runs those
        targets through the same steps (the daemon's own first, so an older daemon finishes it) under the admission key
        it began with, and ends ready on them, marked RELEASE_ROLLED_BACK. Never for a release stopped elsewhere
        (draining waits for running work; after activation the new images were verified); the store refuses a repair,
        a release that already went back and one whose workloads deploy no single earlier source, and it continues."""
        if self.intent is None:
            return False
        keys = {target["workload_key"] for target in record.body["targets"]}
        standalone = any(
            self.workloads.get(adapter) is not None and keys == {self.workloads[adapter].key}
            for adapter in ("codex-gateway", "kv-store")
        )
        if record.checkpoint not in (STANDALONE_ROLLBACK_CHECKPOINTS if standalone else ROLLBACK_CHECKPOINTS):
            return False
        if self.store.continuations(record.identity) < self.intent.rollback_after:
            return False
        gate_key = record.gate_key or ("" if standalone else "release-" + record.body["targets"][0]["source_sha"])
        try:
            self.store.roll_back(record.identity, record.etag, gate_key, "apply" if standalone else "install_self")
        except RpcError as error:
            if error.reason != ErrorReason.RELEASE_NOT_HELD.name:
                raise
            return False
        # The daemon's own Deployment is applied again from the previous targets, whatever this process applied before.
        self.installed.discard(record.identity)
        return True

    def _read_ledger(self) -> tuple[Authorized, ...] | None:
        """The ledger's signed releases, oldest first, when a read is due: no release is unfinished and the last read is
        `rollout.poll_seconds` old. It runs outside the step lock, so a slow read never holds up a call; None when no
        read is due or it failed (`pull_error` says why)."""
        if self.intent is None or self.ledger is None:
            return None
        at = self.clock()
        if self.pulled is not None and (at - self.pulled).total_seconds() < self.intent.rollout_poll_seconds:
            return None
        latest = self.store.latest()
        if latest is not None and latest.phase != "ready":
            return None
        self.pulled = at
        try:
            entries, refused = self.ledger.read()
        except RolloutUnavailable:
            self.pull_error = "ROLLOUT_UNAVAILABLE"
            return None
        self.pull_error = "ROLLOUT_UNSIGNED" if refused else None
        return entries

    def _pull(self, entries: tuple[Authorized, ...]) -> bool:
        """Create the oldest of `entries` this store has not seen, while no release is unfinished. It is the body a
        CreateRelease call with the entry makes, so an entry Deploy also sent, or one already deployed, changes nothing,
        and an old entry written back changes nothing either: the store keeps every release it accepted."""
        latest = self.store.latest()
        if latest is not None and latest.phase != "ready":
            return False
        for entry in entries:
            try:
                self.store.get(entry.release_id)
                continue
            except RpcError as error:
                if error.code != "NOT_FOUND":
                    raise
            targets = tuple(
                pb.ReleaseTarget(
                    workload_key=key, source_sha=entry.source_sha, image_digest=digest, request_id=entry.release_id
                )
                for key, digest in entry.digests
            )
            request = api.CreateReleaseRequest(
                release_id=entry.release_id, request_id=entry.release_id, release=pb.Release(targets=targets)
            )
            try:
                _, body = self._body(request)
                self.store.create(entry.release_id, body)
            except RpcError:
                # A workload this daemon does not run, or an identity already spent on other targets.
                self.pull_error = "ROLLOUT_REFUSED"
                continue
            return True
        return False

    def _step(self, record: Record) -> bool:
        targets = self.release(record).targets
        for adapter in ("codex-gateway", "kv-store"):
            standalone = self.workloads.get(adapter)
            if standalone and {target.workload_key for target in targets} == {standalone.key}:
                return self._gateway_step(record, targets, standalone)
        platform = self.workloads["personal-cloud"]
        platform_target = next(target for target in targets if target.workload_key == platform.key)
        gate_key = record.gate_key or "release-" + targets[0].source_sha
        resources = self.renderer.render(targets, record.identity, gate_key=gate_key)
        step = _Step(record, targets, platform, platform_target, gate_key, resources)
        checkpoints = {
            "suspend": self._at_suspend,
            "begin": self._at_begin,
            "drain": self._at_drain,
            "freeze": self._at_freeze,
            "install_self": self._at_install_self,
            "apply": self._at_apply,
            "self_apply": self._at_self_apply,
            "verify": self._at_verify,
            "activate": self._at_activate,
            "resume": self._at_resume,
            "unsuspend": self._at_unsuspend,
            "connector": self._at_connector,
            "finish": self._at_finish,
        }
        handler = checkpoints.get(record.checkpoint)
        if handler is None:
            raise ValueError("invalid_release_checkpoint")
        return handler(step)

    # Each checkpoint of a platform release: True once the record moved on, False to come back later.

    def _at_suspend(self, step: _Step) -> bool:
        if step.record.source_release:
            if not self._suspend_source_release(step):
                return False
        else:
            self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
        self._next(step.record, "draining", "begin")
        return True

    def _suspend_source_release(self, step: _Step) -> bool:
        """Suspend the daily Newsletter run of a source release; False when it is held for the owner instead."""
        admission = self.admission.call("status", "")
        try:
            daily = self.kube.get("CronJob", "newsletter-daily")
        except DependencyUnavailable as error:
            if not error.missing:
                raise
            daily = None
        if admission["state"] != "active" or (daily is not None and daily.get("spec", {}).get("suspend") is True):
            self._hold(step.record, ErrorReason.RECONCILE_MANUAL_REQUIRED)
            return False
        for item in step.resources:
            if item["kind"] == "Service":
                self.kube.apply(item)
        try:
            self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
        except DependencyUnavailable as error:
            if not error.missing:
                raise
            daily = next(
                item
                for item in step.resources
                if item["kind"] == "CronJob" and item["metadata"]["name"] == "newsletter-daily"
            )
            daily["spec"]["suspend"] = True
            self.kube.apply(daily)
            self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
        return True

    def _at_begin(self, step: _Step) -> bool:
        self.admission.call("begin", step.gate_key)
        self._next(step.record, "draining", "drain")
        return True

    def _at_drain(self, step: _Step) -> bool:
        try:
            value = self.admission.call("status", step.gate_key)
        except AdmissionUnavailable:
            # A Newsletter the remedy restarted answers again once its new Pod is up.
            if self._restarting(step.record):
                return False
            raise
        if value["request_key"] != step.gate_key or value["state"] not in {
            "draining",
            "frozen",
        }:
            self._hold(step.record, ErrorReason.RELEASE_HELD)
            return False
        # Historical unknown outcomes stay visible; tracked activity still blocks freezing.
        if value["busy"]:
            self._remedy_leftover(step.record, value)
            wait = self.intent.drain_wait_seconds if self.intent else WAIT_SECONDS
            if self._timed_out(step.record, wait):
                self._hold(step.record, ErrorReason.RELEASE_HELD)
            return False
        self.stale_since.pop(step.record.identity, None)
        self._next(step.record, "frozen", "freeze")
        return True

    def _remedy_leftover(self, record: Record, value: dict) -> None:
        """Restart the declared Deployments once the drain has seen only leftover activity for the declared time, at
        most once per drain wait. Leftover: tracked activity with no running work behind it (`leftover`)."""
        if self.intent is None or not leftover(value):
            self.stale_since.pop(record.identity, None)
            return
        now = self.clock()
        since = self.stale_since.setdefault(record.identity, now)
        if (now - since).total_seconds() < self.intent.drain_stale_seconds or self._restarting(record):
            return
        stamp = now.isoformat().replace("+00:00", "Z")
        for deployment in self.intent.drain_restart:
            self.kube.restart(deployment, stamp)
        self.restarted[record.identity] = now
        self.stale_since.pop(record.identity, None)

    def _restarting(self, record: Record) -> bool:
        """Whether a remedy restarted Deployments for this release within the last drain wait."""
        at = self.restarted.get(record.identity)
        return (
            self.intent is not None
            and at is not None
            and (self.clock() - at).total_seconds() < self.intent.drain_wait_seconds
        )

    def _at_freeze(self, step: _Step) -> bool:
        self.admission.call("freeze", step.gate_key)
        # Durable BEFORE replacing this process. The new image, not the old process, supplies new manifests.
        self._next(step.record, "applying", "install_self")
        return True

    def _at_install_self(self, step: _Step) -> bool:
        record, target = step.record, step.platform_target
        if self.source_sha() == target.source_sha and self.process_request_id == target.request_id:
            self._next(record, "applying", "apply")
            return True
        if record.identity not in self.installed:
            self.kube.apply(step.platform_deployment())
            self.installed.add(record.identity)
        elif self._timed_out(record):
            self._hold(record, ErrorReason.RELEASE_HELD)
        return False

    def _at_apply(self, step: _Step) -> bool:
        release_configmaps = {workload.release_configmap for workload in self.workloads.values()}
        for item in step.resources:
            if self.stop.is_set():
                return False
            if item["kind"] == "Deployment" and item["metadata"]["name"] == step.platform.deployment:
                continue
            self.kube.apply(item)
            if item["kind"] == "ConfigMap" and item["metadata"]["name"] in release_configmaps:
                self.kube.patch(
                    "ConfigMap",
                    item["metadata"]["name"],
                    {"data": {"phase": "applying"}},
                )
        # A second recreation may be required when the new baked daemon pod template changed.
        self._next(step.record, "applying", "self_apply")
        return True

    def _at_self_apply(self, step: _Step) -> bool:
        self.kube.apply(step.platform_deployment())
        self._next(step.record, "verifying", "verify")
        return True

    def _at_verify(self, step: _Step) -> bool:
        return self._verify_then(step, resumed=False, phase="verifying", checkpoint="activate")

    def _at_activate(self, step: _Step) -> bool:
        selected = {target.workload_key for target in step.targets}
        for item in self.workloads.values():
            if item.key not in selected:
                continue
            self.kube.patch(
                "ConfigMap",
                item.release_configmap,
                {"data": {"phase": "activated"}},
            )
        self._next(step.record, "verifying", "resume")
        return True

    def _at_resume(self, step: _Step) -> bool:
        self.admission.call("resume", step.gate_key)
        self._next(step.record, "verifying", "unsuspend")
        return True

    def _at_unsuspend(self, step: _Step) -> bool:
        self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": False}})
        self._next(step.record, "verifying", "connector")
        return True

    def _at_connector(self, step: _Step) -> bool:
        """The host connector's upgrade to the image's pinned build (connector.py), while the deploy client still
        polls: it never holds the release, which moves on once the host's helper answered or the wait is over."""
        if self.connector is not None and not self._timed_out(step.record, host_connector.WAIT_SECONDS):
            try:
                if not self.connector.step(step.record.identity):
                    return False
            except OSError:
                # The bridge's directories are the host's; a failure there is the helper's to report, not a release's.
                return False
        self._next(step.record, "verifying", "finish")
        return True

    def _at_finish(self, step: _Step) -> bool:
        return self._verify_then(step, resumed=True, phase="ready", checkpoint="done")

    def _verify_then(self, step: _Step, *, resumed: bool, phase: str, checkpoint: str) -> bool:
        """Move on once the release verifies; hold it when it does not within the wait."""
        snapshot = self._snapshot()
        if not self._verified(snapshot, step.targets, resumed=resumed):
            if self._timed_out(step.record):
                self._hold(
                    step.record,
                    ErrorReason.RELEASE_HELD,
                    observed=self._observations(snapshot),
                )
            return False
        self._next(step.record, phase, checkpoint, observed=self._observations(snapshot))
        return True

    def _gateway_step(self, record: Record, targets: tuple[pb.ReleaseTarget, ...], gateway: Workload) -> bool:
        """The inference service has no Newsletter admission or scheduled business work."""
        checkpoint = record.checkpoint
        if checkpoint == "suspend":
            self._next(record, "applying", "apply")
        elif checkpoint == "apply":
            for item in self.renderer.render(targets, record.identity):
                if self.stop.is_set():
                    return False
                self.kube.apply(item)
            self.kube.patch("ConfigMap", gateway.release_configmap, {"data": {"phase": "applying"}})
            self._next(record, "verifying", "verify")
        elif checkpoint in {"verify", "finish"}:
            snapshot = self._snapshot()
            if not self._verified(snapshot, targets, resumed=checkpoint == "finish"):
                if self._timed_out(record):
                    self._hold(
                        record,
                        ErrorReason.RELEASE_HELD,
                        observed=self._observations(snapshot),
                    )
                return False
            self._next(
                record,
                "verifying" if checkpoint == "verify" else "ready",
                "activate" if checkpoint == "verify" else "done",
                observed=self._observations(snapshot),
            )
        elif checkpoint == "activate":
            self.kube.patch("ConfigMap", gateway.release_configmap, {"data": {"phase": "activated"}})
            self._next(record, "verifying", "finish")
        else:
            self._hold(record, ErrorReason.RELEASE_HELD, failed=True)
            return False
        return True
