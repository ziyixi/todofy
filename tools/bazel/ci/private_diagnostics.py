"""Project bounded private runtime observations into fixed public diagnostic codes."""

import json
import sys
from collections.abc import Collection
from pathlib import Path
from typing import TypeGuard

try:
    from jobkit import FAILURE_CODES
except ImportError:  # run as a script from the checkout (the private workflows): the kit is one stdlib file
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "packages" / "py-jobkit" / "src"))
    from jobkit import FAILURE_CODES

PHASES = {"before_rollout": "BEFORE_ROLLOUT", "verification": "VERIFICATION"}
CAUSES = {
    "duckdb_memory": "DATABASE_MEMORY",
    "duckdb": "DATABASE",
    "python_memory": "PROCESS_MEMORY",
    "sqlite": "METADATA_DATABASE",
    "local_io": "LOCAL_IO",
    "local_data": "LOCAL_DATA",
    "durability": "DURABILITY",
}
CODES = {
    "STORAGE_RECOVERY_REQUIRED": "RECOVERY_REQUIRED",
    "STORAGE_DATA_INVALID": "CACHE_INVALID",
    "STORAGE_UNAVAILABLE": "STORAGE_UNAVAILABLE",
    "STORAGE_DENIED": "STORAGE_DENIED",
    "STORAGE_RATE_LIMITED": "STORAGE_RATE_LIMITED",
}
AUTH_PROBE_CODES = frozenset(
    {
        "ORIGIN_UNAUTHENTICATED",
        "ORIGIN_OTHER_401",
        "UPSTREAM_HTML_401",
        "UPSTREAM_OTHER_401",
        "HEALTH_200",
        "HEALTH_NON_200",
        "TOKEN_COOKIE_PRESENT",
        "TOKEN_COOKIE_MISSING",
        "ALG_RS256",
        "ALG_OTHER",
        "KID_PRESENT",
        "KID_MISSING",
        "ISS_MATCH",
        "ISS_MISMATCH",
        "AUD_MATCH",
        "AUD_MISMATCH",
        "CLAIM_TYPE_APP",
        "CLAIM_TYPE_MISSING",
        "CLAIM_TYPE_OTHER",
        "CLAIM_SUB_EMPTY",
        "CLAIM_SUB_MISSING",
        "CLAIM_SUB_NONEMPTY",
        "CLAIM_SUB_OTHER",
        "CLAIM_CN_OK",
        "CLAIM_CN_MISSING",
        "CLAIM_CN_EMPTY",
        "CLAIM_EMAIL_PRESENT",
        "CLAIM_EMAIL_ABSENT",
        "CLAIM_STID_PRESENT",
        "JWKS_KID_OK",
        "JWKS_KID_MISSING",
        "JWKS_FETCH_ERROR",
        "POLICY_OK",
        "POLICY_MISSING",
        "POLICY_ISSUER_MISMATCH",
        "POLICY_AUDIENCE_MISMATCH",
        "POLICY_INVALID",
        "CONNECTOR_CONFIG_OK",
        "CONNECTOR_CONFIG_MISMATCH",
        "CONNECTOR_NO_TOKEN",
        "CONNECTOR_WRONG_AUDIENCE",
        "CONNECTOR_VERIFY_ERROR",
        "POD_VERIFY_OK",
        "POD_SIG_ERROR",
        "POD_EXP_ERROR",
        "POD_IAT_ERROR",
        "POD_AUD_ERROR",
        "POD_ISS_ERROR",
        "POD_MISSING_CLAIM",
        "POD_SHAPE_ERROR",
        "POD_JWKS_KEY_ERROR",
        "POD_JWKS_CONN_ERROR",
        "POD_OTHER_ERROR",
        "POD_EXEC_FAILED",
        "LOOPBACK_200",
        "LOOPBACK_401",
        "LOOPBACK_503",
        "LOOPBACK_OTHER",
    }
)

# A transient dependency failure the private release retried, in fixed words only. It carries no phase: a retry is
# not evidence about the running service, only about the release's own reads.
RETRY_DEPENDENCIES = frozenset({"github", "registry", "cloudflare", "collector", "worker", "other"})
RETRY_OPERATIONS = frozenset({"read", "login"})
RETRY_REASONS = frozenset(
    {"http_429", "http_500", "http_502", "http_503", "http_504", "connection", "timeout", "command"}
)

# The private cluster session's scope and its failed commands, in fixed words only. They carry no phase: they are
# evidence about the release's own cluster access. While cluster-admin remains, a rehearsal run shows
# K3S,SCOPE,REHEARSAL and any command outside the release scope as K3S,FAILURE,<OPERATION>_PERMISSION. The
# administration workflow's own user shows K3S,SCOPE,ADMINISTRATION.
K3S_SCOPES = frozenset({"administrator", "administration", "rehearsal", "release"})
K3S_OPERATIONS = frozenset(
    {
        "auth_whoami",
        "auth_can_i",
        "rollout_status",
        "get",
        "create",
        "delete",
        "wait",
        "patch",
        "apply",
        "apply_kustomize",
        "diff",
        "kustomize",
        "other",
    }
)
# The check operation's comparison of the issued Actions token with the cluster's authentication policy, made before
# the API verifies anything: whether every rule matched, whether the token is the administration workflow's, and the
# names of the rules that did not match. Claim values never leave the boundary.
K3S_CLAIMS = frozenset(
    {
        "repository_id",
        "repository_owner_id",
        "repository",
        "ref",
        "environment",
        "job_workflow_ref",
        "administration_dispatch",
    }
)
K3S_REASONS = frozenset(
    {
        "oidc_context",
        "oidc_response",
        "oidc_expired",
        "oidc_request",
        "certificate",
        "permission",
        "credential",
        "handshake",
        "progress_deadline",
        "timeout",
        "conflict",
        "transport",
        "process",
        "other",
    }
)


# The fixed codes a private operation's batch jobs log when they fail; the operation reports one as job_<code>. The job
# kit's own (packages/py-jobkit FAILURE_CODES: deadline, internal and its Storage codes) come from the kit, so a code it
# adds is known here at once; the private jobs' own are listed, because a code leaves the private boundary only once it
# is reviewed here.
PRIVATE_JOB_CODES = (
    "snapshot_failed",
    "snapshot_unreadable",
    "notebooks_unreadable",
    "snapshot_index_missing",
    "manifest_refused",
    "configuration_missing",
    "file_error",
    "kernel_not_ready",
    "gateway_unreachable",
    "listing_failed",
    "download_failed",
    "drill_report_refused",
    "checkout_failed",
    "notebooks_mismatch",
    "no_recorded_snapshot",
    "mode_invalid",
    "copy_unconfigured",
    "copy_conflict",
    "copy_too_large",
    "copy_missing",
    "copy_quota",
    "copy_unavailable",
    "copy_bad_request",
    "copy_not_allowed",
    "copy_connection_invalid",
    "copy_answer_invalid",
    "copy_internal",
    "copy_state_lost",
    "copy_call_failed",
    "copy_refused",
    "copy_failed",
    "copy_record_refused",
    "restore_pending",
    "workspace_diverged",
    "tags_unreadable",
    "tag_failed",
    "tag_snapshot_missing",
    "key_unreadable",
    "object_refused",
    "store_newer_than_engine",
    "chain_broken",
    "digest_mismatch",
    "text_missing",
    "gateway_url_invalid",
    "copy_unreadable",
    "edgar_unreadable",
    "insights_failed",
    "insights_refused",
    "insights_unavailable",
    "model_unusable",
    "notes_unavailable",
    "replica_unavailable",
    "replica_unreadable",
    "run_record_refused",
)
# What the job framework itself ends a run with, whatever the job (packages/go-jobkit/durable/job.go declares them; the
# test reads that file, so a code added there is added here).
JOB_FRAMEWORK_CODES = (
    "job_busy",
    "job_invalid",
    "job_late",
    "job_log_unavailable",
    "job_starts_over_twice",
    "job_superseded",
    "job_timeout",
    "job_too_late",
    "step_name_invalid",
    "step_result_too_large",
)
# What the operation adds itself: no_reason (the job logged no code) and still_<phase> (it was still running).
OPERATION_JOB_CODES = (
    "no_reason",
    "still_uploading",
    "still_copying",
    "still_pruning",
    "still_retiring",
    "still_downloading",
    "still_running",
)
JOB_CODES = tuple(dict.fromkeys((*FAILURE_CODES, *JOB_FRAMEWORK_CODES, *PRIVATE_JOB_CODES, *OPERATION_JOB_CODES)))
# A private operation's fixed steps, so a failed run shows how far it got: PRIVATE_DIAGNOSTIC=STEP,<STEP>,<OUTCOME>.
# oidc_client, oidc_secret, owner and service_tokens are the checks of the edge configuration before any Secret is
# written; each fails alone, so a run names the value that is wrong without showing it. A failed backup job adds
# job_<code>, the fixed code it logged (no_reason when it logged none); one still running when the release stops
# waiting adds job_still_<phase> (uploading, copying, pruning, retiring, downloading) or job_still_running. repo_key
# is the check of the data repository key a new disk must not make again; image is the publishing of the jobs' image;
# restore is the release's restore job, run before any snapshot; archive_layout is the gateway moving earlier archive
# notebooks into the one archive notebook, right after it; replica is the run that fills a gateway's read-only query
# copy after a release; weekly is the weekly run a release starts again, and does not wait for, when its last
# scheduled turn failed; structure is the long run a release starts last and does not wait for.
STEPS = frozenset(
    {
        *("job_" + code for code in JOB_CODES),
        "source",
        "configuration",
        "oidc_client",
        "oidc_secret",
        "owner",
        "service_tokens",
        "tunnel_token",
        "repo_key",
        "image",
        "namespace",
        "secrets",
        "apply",
        "rollout",
        "access_boundary",
        "gateway",
        "gateway_health",
        "restore",
        "archive_layout",
        "replica",
        "weekly",
        "structure",
        "snapshot",
        "copy",
        "drill",
    }
)
STEP_OUTCOMES = frozenset({"ok", "failed"})
# One public diagnostic line: its area, its kind and its code.
Observation = tuple[str, str, str]


def count(value: object, maximum: int) -> TypeGuard[int]:
    return type(value) is int and 0 <= value <= maximum


def allowed(value: object, values: Collection[str]) -> TypeGuard[str]:
    return isinstance(value, str) and value in values


def release_retry(event: dict) -> set[Observation]:
    dependency, operation, reason = event.get("dependency"), event.get("operation"), event.get("reason")
    attempt = event.get("attempt")
    if not (
        allowed(dependency, RETRY_DEPENDENCIES)
        and allowed(operation, RETRY_OPERATIONS)
        and allowed(reason, RETRY_REASONS)
        and type(attempt) is int
        and 1 <= attempt <= 9
    ):
        return set()
    return {("RELEASE", "RETRY", f"{dependency}_{operation}_{reason}".upper())}


def cluster_access(event: dict) -> set[Observation]:
    if event.get("event") == "k3s_identity":
        scope = event.get("scope")
        return {("K3S", "SCOPE", scope.upper())} if allowed(scope, K3S_SCOPES) else set()
    operation, reason = event.get("operation"), event.get("reason")
    if not (allowed(operation, K3S_OPERATIONS) and allowed(reason, K3S_REASONS)):
        return set()
    return {("K3S", "FAILURE", f"{operation}_{reason}".upper())}


def claim_metadata(event: dict) -> set[Observation]:
    matches, claims = event.get("matches"), event.get("claim_matches")
    if type(matches) is not bool or not isinstance(claims, dict):
        return set()
    result = {("K3S", "CLAIMS", "MATCH" if matches else "MISMATCH")}
    if event.get("administrator") is True:
        result.add(("K3S", "CLAIMS", "ADMINISTRATOR"))
    result.update(
        ("K3S", "CLAIMS", name.upper() + "_MISMATCH")
        for name, value in claims.items()
        if allowed(name, K3S_CLAIMS) and value is False
    )
    for field, name in (("issuer_matches", "ISSUER"), ("audience_matches", "AUDIENCE")):
        if event.get(field) is False:
            result.add(("K3S", "CLAIMS", name + "_MISMATCH"))
    return result


def operation_step(event: dict) -> set[Observation]:
    name, outcome = event.get("step"), event.get("outcome")
    if not (allowed(name, STEPS) and allowed(outcome, STEP_OUTCOMES)):
        return set()
    return {("STEP", name.upper(), outcome.upper())}


def admission(event: dict) -> set[Observation]:
    """Project the decision, never the caller's free text or the application's kind of work."""
    flags = ("admitted", "observed", "bypass")
    if any(type(event.get(name)) is not bool for name in flags):
        return set()
    reason = event.get("reason")
    if not allowed(
        reason,
        {
            "open",
            "freeze_window",
            "production_execution_active",
            "research_execution_active",
            "weekly_freeze_queued",
            "weekly_freezing",
            "weekly_awaiting_archive",
            "weekly_training",
            "weekly_waiting_for_session_stop",
            "release_locked",
            "administration_pending",
            "collection_active",
            "collection_soon",
        },
    ):
        return set()
    fields = [f"{name}={str(event[name]).lower()}" for name in flags]
    fields.append("reason=open" if reason == "open" else "reason=busy")
    return {("RELEASE", "private_release_admission", " ".join(fields))}


def observations(event: object) -> set[Observation]:
    if not isinstance(event, dict):
        return set()
    if event.get("event") == "k3s_actions_claim_metadata":
        return claim_metadata(event)
    if event.get("event") == "private_release_admission":
        return admission(event)
    if event.get("event") == "private_release_retry":
        return release_retry(event)
    if event.get("event") in {"k3s_identity", "k3s_kubectl_failure"}:
        return cluster_access(event)
    if event.get("event") == "private_step":
        return operation_step(event)
    phase = event.get("phase")
    if not isinstance(phase, str) or phase not in PHASES:
        return set()
    phase = PHASES[phase]
    name = event.get("event")
    if name == "private_runtime_auth_probe":
        codes = event.get("codes")
        if not isinstance(codes, list) or not 0 < len(codes) <= 32 or not all(isinstance(code, str) for code in codes):
            return set()
        return {(phase, "AUTH_PROBE", code) for code in codes if code in AUTH_PROBE_CODES}
    if name != "private_ingress_collector_logs_probe" or event.get("available") is not True:
        return set()
    result: set[Observation] = set()
    for field, tail in (("current", "ACTIVE_LOG"), ("previous", "PRIOR_LOG")):
        summary = event.get(field)
        if not isinstance(summary, dict) or summary.get("available") is not True:
            continue
        lines = summary.get("line_count")
        if not count(lines, 100):
            continue
        durable = summary.get("durable_failures")
        causes = durable.get("causes") if isinstance(durable, dict) else None
        for values, allowed in (
            (summary.get("exception_classes"), CAUSES),
            (causes, CAUSES),
            (summary.get("codes"), CODES),
        ):
            if isinstance(values, dict):
                result.update(
                    (phase, tail, allowed[key])
                    for key, value in values.items()
                    if key in allowed and count(value, lines) and value > 0
                )
        tracebacks = summary.get("traceback_count")
        if count(tracebacks, lines) and tracebacks > 0:
            result.add((phase, tail, "TRACEBACK_PRESENT"))
    return result


def project(path: str) -> set[Observation]:
    result: set[Observation] = set()
    try:
        with open(path, "rb") as source:
            while line := source.readline(65537):
                if len(line) > 65536:
                    while line and not line.endswith(b"\n"):
                        line = source.readline(65537)
                    continue
                try:
                    result.update(observations(json.loads(line)))
                except (ValueError, TypeError, UnicodeDecodeError, RecursionError):
                    continue
    except OSError:
        return set()
    return result


if __name__ == "__main__" and len(sys.argv) == 2:
    for observation in sorted(project(sys.argv[1])):
        print("::notice::PRIVATE_DIAGNOSTIC=" + ",".join(observation))
