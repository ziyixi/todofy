"""Durable, single-operation reconciliation; restart resumes checkpoints, never held work."""

import contextlib
import threading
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
from .admission import Admission, AdmissionBusy, AdmissionConflict, AdmissionUnavailable
from .kubernetes import DependencyUnavailable, Kube
from .reconcile import Planner
from .resources import Renderer
from .store import Record, Store

WAIT_SECONDS = 600


class _Invalidates(Protocol):
    def invalidate(self) -> None: ...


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


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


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

    def create(self, request: api.CreateReleaseRequest) -> pb.Release:
        targets = request.release.targets
        selected = {target.workload_key for target in targets}
        paired = {self.workloads[key].key for key in ("newsletter", "personal-cloud")}
        gateway = self.workloads.get("codex-gateway")
        if (
            len(targets) != len(selected)
            or selected not in (paired, {gateway.key} if gateway else set())
            or len({target.source_sha for target in targets}) != 1
            or any(target.request_id != request.request_id or target.generation is not None for target in targets)
        ):
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "Select the paired runtime workloads or the Codex gateway with one source and creation identity.",
            )
        body = {
            "request_id": request.request_id,
            "targets": [to_wire(target) for target in sorted(targets, key=lambda target: target.workload_key)],
        }
        # Under the step lock no release finishes between the comparison and the insert.
        with self.step_lock:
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

    def _base_changed(self, identity: str, keys: set[str], expected: str) -> bool:
        """Whether the selected workloads' deployed source (each one's newest ready release) is not `expected`.
        A retry of an accepted creation is answered by the store as before, whatever has finished since."""
        try:
            self.store.get(identity)
            return False
        except RpcError as error:
            if error.code != "NOT_FOUND":
                raise
        deployed = self.store.accepted_targets(keys)
        return len(deployed) != len(keys) or {target["source_sha"] for target in deployed} != {expected}

    def get(self, request: api.GetReleaseRequest) -> pb.Release:
        return self.release(self.store.get(request.name.split("/", 1)[1]))

    def resume(self, request: api.ResumeReleaseRequest) -> pb.Release:
        record = self.store.resume(request.name.split("/", 1)[1], request.etag, request.request_id)
        self.wake.set()
        return self.release(record)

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
            error_code=record.error_code or None,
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
            error_code=record.error_code or None,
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
        if record.checkpoint in {"resume", "unsuspend", "finish"} and any(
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

    def _timed_out(self, record: Record) -> bool:
        at = datetime.fromisoformat(record.updated)
        return (self.clock() - at).total_seconds() > WAIT_SECONDS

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
        with self.step_lock:
            record = self.store.active()
            if record is None or self.stop.is_set():
                return False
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

    def _step(self, record: Record) -> bool:
        targets = self.release(record).targets
        gateway = self.workloads.get("codex-gateway")
        if gateway and {target.workload_key for target in targets} == {gateway.key}:
            return self._gateway_step(record, targets, gateway)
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
        value = self.admission.call("status", step.gate_key)
        if value["request_key"] != step.gate_key or value["state"] not in {
            "draining",
            "frozen",
        }:
            self._hold(step.record, ErrorReason.RELEASE_HELD)
            return False
        # Historical unknown outcomes stay visible; tracked activity still blocks freezing.
        if value["busy"]:
            if self._timed_out(step.record):
                self._hold(step.record, ErrorReason.RELEASE_HELD)
            return False
        self._next(step.record, "frozen", "freeze")
        return True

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
