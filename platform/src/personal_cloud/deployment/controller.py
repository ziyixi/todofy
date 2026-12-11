"""Durable, single-operation reconciliation; restart resumes checkpoints, never held work."""

import threading
from datetime import UTC, datetime

from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import from_wire, to_wire

from ..status_daemon.adapters import baked_source_sha
from .admission import AdmissionBusy, AdmissionConflict, AdmissionUnavailable
from .kubernetes import DependencyUnavailable
from .reconcile import Planner
from .store import Record, Store

WAIT_SECONDS = 600


def _error(code, reason, message):
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


class Controller:
    def __init__(
        self,
        config,
        store: Store,
        kube,
        admission,
        renderer,
        reads,
        *,
        source_sha=baked_source_sha,
        process_request_id="",
        clock=lambda: datetime.now(UTC),
    ):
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
        self.thread = None
        self.worker_error = None
        self.step_lock = threading.Lock()
        self.installed = set()
        self.planner = Planner(store, renderer, kube, admission, clock=clock, source_sha=source_sha)
        self.plan_cache = None
        self.plan_observed = 0

    def create(self, request):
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

    def get(self, request):
        return self.release(self.store.get(request.name.split("/", 1)[1]))

    def resume(self, request):
        record = self.store.resume(request.name.split("/", 1)[1], request.etag, request.request_id)
        self.wake.set()
        return self.release(record)

    def plan(self, *, fresh=False):
        with self.step_lock:
            at = self.clock().timestamp()
            if fresh or self.plan_cache is None or at - self.plan_observed >= 30:
                self.plan_cache = self.planner.collect()
                self.plan_observed = at
            return self.plan_cache

    def reconcile(self, request):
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

    def summary(self):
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
    def release(record: Record):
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

    def start(self):
        if self.thread is not None:
            raise RuntimeError("already_started")
        self.thread = threading.Thread(target=self._run, name="release-controller", daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.thread is not None:
            self.thread.join(timeout=30)
        self.admission.close()
        self.kube.close()

    def _run(self):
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

    def _next(self, record, phase, checkpoint, *, observed=()):
        self.store.checkpoint(record.identity, phase, checkpoint, observed=observed)

    def _hold(self, record, reason, *, failed=False, observed=()):
        if record.checkpoint in {"resume", "unsuspend", "finish"} and any(
            target["workload_key"] == self.workloads["newsletter"].key for target in record.body["targets"]
        ):
            # A lost resume acknowledgement may have reopened admission. Do not invent a closed gate
            # or force a different gate over unknown business work. Suspend new cron triggers if possible.
            try:
                self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
            except DependencyUnavailable:
                pass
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

    def _timed_out(self, record):
        at = datetime.fromisoformat(record.updated)
        return (self.clock() - at).total_seconds() > WAIT_SECONDS

    def _snapshot(self):
        self.reads.cache.invalidate()
        return self.reads.snapshot()

    def _observations(self, snapshot):
        return tuple(to_wire(value) for value in snapshot.workloads if value.workload_key in self.keys)

    def _verified(self, snapshot, targets, *, resumed=False):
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

    def step(self):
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

    def _step(self, record):
        targets = self.release(record).targets
        gateway = self.workloads.get("codex-gateway")
        if gateway and {target.workload_key for target in targets} == {gateway.key}:
            return self._gateway_step(record, targets, gateway)
        platform = self.workloads["personal-cloud"]
        platform_target = next(target for target in targets if target.workload_key == platform.key)
        gate_key = record.gate_key or "release-" + targets[0].source_sha
        resources = self.renderer.render(targets, record.identity, gate_key=gate_key)
        checkpoint = record.checkpoint
        if checkpoint == "suspend":
            if record.source_release:
                admission = self.admission.call("status", "")
                try:
                    daily = self.kube.get("CronJob", "newsletter-daily")
                except DependencyUnavailable as error:
                    if not error.missing:
                        raise
                    daily = None
                if admission["state"] != "active" or (
                    daily is not None and daily.get("spec", {}).get("suspend") is True
                ):
                    self._hold(record, ErrorReason.RECONCILE_MANUAL_REQUIRED)
                    return False
                for item in resources:
                    if item["kind"] == "Service":
                        self.kube.apply(item)
                try:
                    self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
                except DependencyUnavailable as error:
                    if not error.missing:
                        raise
                    daily = next(
                        item
                        for item in resources
                        if item["kind"] == "CronJob" and item["metadata"]["name"] == "newsletter-daily"
                    )
                    daily["spec"]["suspend"] = True
                    self.kube.apply(daily)
                    self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
            else:
                self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": True}})
            self._next(record, "draining", "begin")
        elif checkpoint == "begin":
            self.admission.call("begin", gate_key)
            self._next(record, "draining", "drain")
        elif checkpoint == "drain":
            value = self.admission.call("status", gate_key)
            if value["request_key"] != gate_key or value["state"] not in {
                "draining",
                "frozen",
            }:
                self._hold(record, ErrorReason.RELEASE_HELD)
                return False
            # Historical unknown outcomes stay visible; tracked activity still blocks freezing.
            if value["busy"]:
                if self._timed_out(record):
                    self._hold(record, ErrorReason.RELEASE_HELD)
                return False
            self._next(record, "frozen", "freeze")
        elif checkpoint == "freeze":
            self.admission.call("freeze", gate_key)
            # Durable BEFORE replacing this process. The new image, not the old process, supplies new manifests.
            self._next(record, "applying", "install_self")
        elif checkpoint == "install_self":
            if (
                self.source_sha() == platform_target.source_sha
                and self.process_request_id == platform_target.request_id
            ):
                self._next(record, "applying", "apply")
            elif record.identity not in self.installed:
                self.kube.apply(
                    next(
                        item
                        for item in resources
                        if item["kind"] == "Deployment" and item["metadata"]["name"] == platform.deployment
                    )
                )
                self.installed.add(record.identity)
                return False
            elif self._timed_out(record):
                self._hold(record, ErrorReason.RELEASE_HELD)
                return False
            else:
                return False
        elif checkpoint == "apply":
            for item in resources:
                if self.stop.is_set():
                    return False
                if item["kind"] == "Deployment" and item["metadata"]["name"] == platform.deployment:
                    continue
                self.kube.apply(item)
                if item["kind"] == "ConfigMap" and item["metadata"]["name"] in {
                    workload.release_configmap for workload in self.workloads.values()
                }:
                    self.kube.patch(
                        "ConfigMap",
                        item["metadata"]["name"],
                        {"data": {"phase": "applying"}},
                    )
            # A second recreation may be required when the new baked daemon pod template changed.
            self._next(record, "applying", "self_apply")
        elif checkpoint == "self_apply":
            self.kube.apply(
                next(
                    item
                    for item in resources
                    if item["kind"] == "Deployment" and item["metadata"]["name"] == platform.deployment
                )
            )
            self._next(record, "verifying", "verify")
        elif checkpoint == "verify":
            snapshot = self._snapshot()
            if not self._verified(snapshot, targets):
                if self._timed_out(record):
                    self._hold(
                        record,
                        ErrorReason.RELEASE_HELD,
                        observed=self._observations(snapshot),
                    )
                return False
            self._next(record, "verifying", "activate", observed=self._observations(snapshot))
        elif checkpoint == "activate":
            selected = {target.workload_key for target in targets}
            for item in self.workloads.values():
                if item.key not in selected:
                    continue
                self.kube.patch(
                    "ConfigMap",
                    item.release_configmap,
                    {"data": {"phase": "activated"}},
                )
            self._next(record, "verifying", "resume")
        elif checkpoint == "resume":
            self.admission.call("resume", gate_key)
            self._next(record, "verifying", "unsuspend")
        elif checkpoint == "unsuspend":
            self.kube.patch("CronJob", "newsletter-daily", {"spec": {"suspend": False}})
            self._next(record, "verifying", "finish")
        elif checkpoint == "finish":
            snapshot = self._snapshot()
            if not self._verified(snapshot, targets, resumed=True):
                if self._timed_out(record):
                    self._hold(
                        record,
                        ErrorReason.RELEASE_HELD,
                        observed=self._observations(snapshot),
                    )
                return False
            self._next(record, "ready", "done", observed=self._observations(snapshot))
        else:
            raise ValueError("invalid_release_checkpoint")
        return True

    def _gateway_step(self, record, targets, gateway):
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
