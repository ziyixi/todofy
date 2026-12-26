/**
 * GetReleasesView (dashboard.ui.v1 ReleasesView; docs/design.md "Releases"): the ledger Home's tick read
 * (release-ledger.ts) as the 发布 page shows it, each unit judged against the desired state Deploy releases toward
 * (desired.json) and, in a ledger written before CI stopped deploying, main's newest decided CI run. Pure: it reads
 * the stored document and calls nothing.
 *
 * A unit is
 * - stuck: its deploy job in that run failed (or timed out, or was cancelled) and it still runs another commit, a
 *   newer release receipt failed, or Deploy's release of its desired commit failed and waits before trying again
 *   (`failed`);
 * - converging: a newer release receipt is in progress, the desired state names a commit it does not run yet (`due`:
 *   Deploy releases it until it does), or its deploy job succeeded and the ledger still names an older commit
 *   (written before the receipt was verified);
 * - unknown: no verified release;
 * - in sync otherwise: it runs what it is asked to (a unit the run did not select keeps its release).
 *
 * Deploy judges `due` when it records desired.json, before its own releases and before the private lane settles, and
 * judges again only at its next record (hourly at best: GitHub delays and skips schedules). A `due` unit whose newest
 * verified receipt in releases.json is already the desired commit (verified at or after a dispatch that asked for it)
 * has caught up and counts as converged, as Deploy's next record will judge it.
 */
import type {
  CiRun,
  DesiredState,
  FinishedRun,
  InfraState,
  LedgerRead,
  PrivateWorkflowStatus,
  ReleasesView,
  SwitchState,
  UnitRelease,
} from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { privateOverdueSince } from './github-actions.ts';
import type { PrivateReleaseUnit, PrivateWorkflowDef } from './private-catalog.ts';
import {
  LEDGER_STALE_MS,
  LEDGER_UNAVAILABLE_AFTER_FAILURES,
  nextFile,
  privateObservedAt,
  type Conclusion,
  type LedgerCi,
  type LedgerDesired,
  type LedgerDesiredUnit,
  type LedgerDoc,
  type LedgerPrivateUnit,
  type LedgerPrivateWorkflow,
  type LedgerRun,
  type LedgerUnit,
} from './release-ledger.ts';
import { HOUR_MS, isoOrNull } from './time.ts';

const FAILED_JOB: ReadonlySet<Conclusion> = new Set<Conclusion>(['failure', 'timed_out', 'cancelled']);
const ORDER: Readonly<Record<UnitRelease['state'], number>> = { stuck: 0, converging: 1, unknown: 2, in_sync: 3 };
const WORKFLOW_ORDER: Readonly<Record<PrivateWorkflowStatus['state'], number>> = {
  failed: 0,
  disabled: 1,
  overdue: 2,
  unknown: 3,
  ok: 4,
};

export interface ReleasesViewCatalog {
  readonly releaseUnits?: readonly PrivateReleaseUnit[];
  readonly privateWorkflows?: readonly PrivateWorkflowDef[];
}

/** How Home's read of the branch stands. */
export function ledgerStatus(doc: LedgerDoc, now: number): LedgerRead['status'] {
  if (!doc.configured) return 'not_configured';
  if (doc.branch === false) return 'missing';
  const stale = doc.checked_at === null || now - doc.checked_at > LEDGER_STALE_MS;
  if (stale || doc.consecutive_failures >= LEDGER_UNAVAILABLE_AFTER_FAILURES) return 'unavailable';
  return nextFile(doc) === null ? 'ok' : 'reading';
}

type Judged = { readonly state: UnitRelease['state']; readonly since: number | null };

/** What main's newest decided CI run says of a unit, from a ledger written before CI stopped deploying; null: nothing. */
function ciState(name: string, unit: LedgerUnit, ci: LedgerCi | null): { failed: Judged | null; done: Judged | null } {
  const job = ci?.deploy_jobs[name] ?? null;
  if (ci === null || job === null || unit.source === ci.source) return { failed: null, done: null };
  if (FAILED_JOB.has(job)) return { failed: { state: 'stuck', since: ci.at }, done: null };
  return { failed: null, done: job === 'success' ? { state: 'converging', since: ci.at } : null };
}

/** A `due` verdict the ledger has since met: the newest verified receipt is the desired commit (and, after a dispatch,
 * verified at or after it). */
export function caughtUp(unit: LedgerUnit | undefined, wanted: LedgerDesiredUnit): boolean {
  if (unit === undefined || wanted.source === null || unit.source !== wanted.source) return false;
  if (Object.values(unit.private_units ?? {}).some((row) => row.action === 'deferred' || row.action === 'held'))
    return false;
  if (wanted.after === undefined) return true;
  return unit.verified_at !== null && unit.verified_at >= wanted.after;
}

/** A unit's state and since when, against the desired state and main's newest decided CI run. */
export function unitState(
  name: string,
  unit: LedgerUnit,
  ci: LedgerCi | null,
  desired: LedgerDesired | null = null,
): Judged {
  const pending = unit.unverified;
  const run = ciState(name, unit, ci);
  if (run.failed !== null) return run.failed;
  const wanted = desired?.units[name];
  if (wanted?.verdict === 'failed') return { state: 'stuck', since: wanted.failed_at ?? null };
  if (pending?.state === 'failed') return { state: 'stuck', since: pending.at };
  if (pending?.state === 'in_progress') return { state: 'converging', since: pending.at };
  if (unit.source === null) return { state: 'unknown', since: null };
  if (run.done !== null) return run.done;
  if (wanted?.verdict === 'due' && !caughtUp(unit, wanted)) return { state: 'converging', since: null };
  return { state: 'in_sync', since: null };
}

const finished = (run: LedgerRun | null): FinishedRun | null =>
  run === null
    ? null
    : { source: run.source, conclusion: run.conclusion, finished_at: isoOrNull(run.at), run_id: run.run_id };

function ciRun(ci: LedgerCi | null): CiRun | null {
  if (ci === null) return null;
  const jobs = Object.values(ci.deploy_jobs).filter((job) => job !== 'skipped');
  return {
    source: ci.source,
    conclusion: ci.conclusion,
    finished_at: isoOrNull(ci.at),
    run_id: ci.run_id,
    selected: jobs.length,
    released: jobs.filter((job) => job === 'success').length,
  };
}

/** The desired state's header: the controller, the green run it folds and how many units run what it asks (a `due`
 * unit the ledger has since caught up counts, as in unitState). `infra/` is no release and has its own state
 * (infraState). */
export function desiredState(
  desired: LedgerDesired | null,
  released: Readonly<Record<string, LedgerUnit>> | null = null,
): DesiredState | null {
  if (desired === null) return null;
  const verdicts = Object.entries(desired.units).filter(
    ([name, unit]) => unit.verdict !== 'untracked' && name !== 'infra',
  );
  const settled = ([name, unit]: [string, LedgerDesiredUnit]): boolean =>
    unit.verdict === 'converged' ||
    unit.verdict === 'held' ||
    (unit.verdict === 'due' &&
      released?.[name]?.unverified?.state !== 'in_progress' &&
      caughtUp(released?.[name], unit));
  return {
    controller: desired.controller,
    source: desired.source,
    run_id: desired.run_id,
    converged: verdicts.filter(settled).length,
    units: verdicts.length,
  };
}

const desiredSource = (desired: LedgerDesired | null, name: string): { desired?: string } => {
  const source = desired?.units[name]?.source ?? null;
  return source === null ? {} : { desired: source };
};

function privateHoldUntil(
  opaqueId: string,
  sub: LedgerPrivateUnit,
  desired: LedgerDesired | null,
  now: number,
): number | null {
  const configHold = desired?.private_holds?.[opaqueId];
  if (configHold !== undefined && configHold > now) return configHold;
  return sub.hold_until !== null && sub.hold_until > now ? sub.hold_until : null;
}

function privateSubUnitState(
  sub: LedgerPrivateUnit,
  parent: { readonly unit: LedgerUnit; readonly judged: Judged },
  behind: boolean,
  deferred: boolean,
): { readonly state: UnitRelease['state']; readonly since: number | null } {
  if (deferred) return { state: 'in_sync', since: null };
  if (parent.judged.state === 'stuck' && behind) return { state: 'stuck', since: parent.judged.since };
  if (parent.judged.state === 'converging' && (behind || parent.unit.unverified?.state === 'in_progress')) {
    return { state: 'converging', since: parent.judged.since };
  }
  return { state: sub.source === null ? 'unknown' : 'in_sync', since: null };
}

function privateSubUnitRow(
  opaqueId: string,
  sub: LedgerPrivateUnit,
  parent: { readonly unit: LedgerUnit; readonly judged: Judged; readonly desired: LedgerDesired | null },
  entryById: ReadonlyMap<string, string>,
  now: number,
): UnitRelease {
  const holdUntil = privateHoldUntil(opaqueId, sub, parent.desired, now);
  const deferReason = holdUntil !== null ? 'hold' : sub.action === 'deferred' ? 'busy' : undefined;
  // An unchanged one runs what its inputs ask for: the later commit the lane released is not asked of it.
  const desiredSha = sub.action === 'unchanged' ? null : (sub.desired ?? parent.desired?.units.private?.source ?? null);
  const { state, since } = privateSubUnitState(
    sub,
    parent,
    desiredSha !== null && desiredSha !== sub.source,
    deferReason !== undefined,
  );
  const pending = deferReason !== undefined ? null : parent.unit.unverified;
  const holdUntilIso = isoOrNull(holdUntil);
  return {
    unit: entryById.get(opaqueId) ?? `private-${opaqueId.slice(0, 8)}`,
    kind: 'private',
    state,
    since: isoOrNull(since),
    source: sub.source,
    verified_at: isoOrNull(sub.verified_at),
    run_id: sub.run_id,
    deploy_job: null,
    unverified:
      pending === null ? null : { source: pending.source, state: pending.state, created_at: isoOrNull(pending.at) },
    ...(desiredSha === null ? {} : { desired: desiredSha }),
    ...(deferReason === undefined ? {} : { defer_reason: deferReason }),
    ...(holdUntilIso === null ? {} : { hold_until: holdUntilIso }),
    ...(sub.duration_s === null ? {} : { last_duration_seconds: sub.duration_s }),
    last_action: holdUntil !== null ? 'held' : sub.action,
    last_reason: deferReason ?? sub.reason,
  };
}

function units(doc: LedgerDoc, now: number, releaseUnits: readonly PrivateReleaseUnit[]): UnitRelease[] {
  const ci = doc.checks?.ci ?? null;
  const entryById = new Map(releaseUnits.map((item) => [item.id, item.entry]));
  const rows: UnitRelease[] = [];
  for (const [name, unit] of Object.entries(doc.units ?? {})) {
    const judged = unitState(name, unit, ci, doc.desired);
    if (name === 'private' && unit.private_units !== undefined && Object.keys(unit.private_units).length > 0) {
      const parent = { unit, judged, desired: doc.desired };
      for (const [opaqueId, sub] of Object.entries(unit.private_units)) {
        rows.push(privateSubUnitRow(opaqueId, sub, parent, entryById, now));
      }
      continue;
    }
    rows.push({
      unit: name,
      kind: unit.kind,
      state: judged.state,
      since: isoOrNull(judged.since),
      source: unit.source,
      verified_at: isoOrNull(unit.verified_at),
      run_id: unit.run_id,
      deploy_job: ci?.deploy_jobs[name] ?? null,
      unverified:
        unit.unverified === null
          ? null
          : { source: unit.unverified.source, state: unit.unverified.state, created_at: isoOrNull(unit.unverified.at) },
      // Output only: left out where the desired state names no commit.
      ...desiredSource(doc.desired, name),
    });
  }
  return rows.sort((a, b) => ORDER[a.state] - ORDER[b.state] || (a.unit < b.unit ? -1 : 1));
}

function privateWorkflowRow(
  workflow: string,
  overdueHours: number,
  observed: LedgerPrivateWorkflow | undefined,
  observedAt: number | null,
  now: number,
): PrivateWorkflowStatus {
  const conclusion = observed?.conclusion ?? null;
  const finishedAt = observed?.at ?? null;
  const check = { overdue_hours: overdueHours, finished_at: finishedAt, observed_at: observedAt };
  let state: PrivateWorkflowStatus['state'];
  if (observed?.disabled === true) state = 'disabled';
  else if (conclusion !== null && FAILED_JOB.has(conclusion)) state = 'failed';
  else if (privateOverdueSince(check) !== null) state = 'overdue';
  // A run was due since the receipt was written: nothing says yet whether it ran.
  else if (overdueHours > 0 && finishedAt !== null && now - finishedAt > overdueHours * HOUR_MS) state = 'unknown';
  else if (observed === undefined || conclusion === null) state = 'unknown';
  else state = 'ok';
  return {
    workflow,
    state,
    conclusion,
    finished_at: isoOrNull(finishedAt),
    overdue_hours: overdueHours,
  };
}

/** Private repository workflows unblinded via the private catalogue; empty when none are declared or observed. */
export function privateWorkflowStatuses(
  doc: LedgerDoc,
  now: number,
  defs: readonly PrivateWorkflowDef[],
): PrivateWorkflowStatus[] {
  const observed = doc.units?.private?.private_workflows ?? {};
  const observedAt = privateObservedAt(doc.units?.private);
  const defById = new Map(defs.map((item) => [item.id, item]));
  const ids = new Set<string>([...defById.keys(), ...Object.keys(observed)]);
  if (ids.size === 0) return [];
  return [...ids]
    .map((id) => {
      const def = defById.get(id);
      const name = def?.name ?? `private-${id.slice(0, 8)}`;
      return privateWorkflowRow(name, def?.overdue_hours ?? 0, observed[id], observedAt, now);
    })
    .sort((a, b) => WORKFLOW_ORDER[a.state] - WORKFLOW_ORDER[b.state] || (a.workflow < b.workflow ? -1 : 1));
}

/** The infrastructure's state from the newest reconcile that judged it. */
export function infraState(doc: LedgerDoc): InfraState {
  const checks = doc.checks;
  const reconcile = checks?.reconcile ?? null;
  let state: InfraState['state'] = 'unknown';
  if (reconcile !== null) {
    if (reconcile.infrastructure === 'success') state = 'in_sync';
    else if (reconcile.comparison === 'success') state = 'drift';
    else state = 'no_verdict';
  }
  return {
    state,
    reconcile: finished(reconcile),
    infra_apply: finished(checks?.infra_apply ?? null),
    infra_auto_apply: finished(checks?.infra_auto_apply ?? null),
  };
}

function switches(doc: LedgerDoc): SwitchState[] {
  return Object.entries(doc.variables ?? {})
    .map(([name, variable]): SwitchState => ({ name, ...variable }))
    .sort((a, b) => Number(b.drift) - Number(a.drift) || (a.name < b.name ? -1 : 1));
}

/** The view; `repository` is null without the token. */
export function releasesView(
  doc: LedgerDoc,
  repository: string | null,
  now: number,
  catalog: ReleasesViewCatalog = {},
): ReleasesView {
  const pending = doc.checks?.ci_pending ?? null;
  const desired = desiredState(doc.desired, doc.units);
  const workflows = privateWorkflowStatuses(doc, now, catalog.privateWorkflows ?? []);
  return {
    name: 'releasesView',
    ledger: {
      status: ledgerStatus(doc, now),
      checked_at: isoOrNull(doc.checked_at),
      repository_url: doc.configured && repository !== null ? `https://github.com/${repository}` : null,
    },
    ci: ciRun(doc.checks?.ci ?? null),
    ci_pending:
      pending === null ? null : { source: pending.source, started_at: isoOrNull(pending.at), run_id: pending.run_id },
    units: units(doc, now, catalog.releaseUnits ?? []),
    infra: infraState(doc),
    switches: switches(doc),
    // Output only: left out before the ledger has a desired state.
    ...(desired === null ? {} : { desired }),
    ...(workflows.length === 0 ? {} : { private_workflows: workflows }),
  };
}
