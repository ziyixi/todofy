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
  ReleasesView,
  SwitchState,
  UnitRelease,
} from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import {
  LEDGER_STALE_MS,
  LEDGER_UNAVAILABLE_AFTER_FAILURES,
  nextFile,
  type Conclusion,
  type LedgerCi,
  type LedgerDesired,
  type LedgerDesiredUnit,
  type LedgerDoc,
  type LedgerRun,
  type LedgerUnit,
} from './release-ledger.ts';
import { isoOrNull } from './time.ts';

const FAILED_JOB: ReadonlySet<Conclusion> = new Set<Conclusion>(['failure', 'timed_out', 'cancelled']);
const ORDER: Readonly<Record<UnitRelease['state'], number>> = { stuck: 0, converging: 1, unknown: 2, in_sync: 3 };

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
 * unit the ledger has since caught up counts, as in unitState). */
export function desiredState(
  desired: LedgerDesired | null,
  released: Readonly<Record<string, LedgerUnit>> | null = null,
): DesiredState | null {
  if (desired === null) return null;
  const verdicts = Object.entries(desired.units).filter(([, unit]) => unit.verdict !== 'untracked');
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

function units(doc: LedgerDoc): UnitRelease[] {
  const ci = doc.checks?.ci ?? null;
  const rows = Object.entries(doc.units ?? {}).map(([name, unit]): UnitRelease => {
    const { state, since } = unitState(name, unit, ci, doc.desired);
    return {
      unit: name,
      kind: unit.kind,
      state,
      since: isoOrNull(since),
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
    };
  });
  return rows.sort((a, b) => ORDER[a.state] - ORDER[b.state] || (a.unit < b.unit ? -1 : 1));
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
export function releasesView(doc: LedgerDoc, repository: string | null, now: number): ReleasesView {
  const pending = doc.checks?.ci_pending ?? null;
  const desired = desiredState(doc.desired, doc.units);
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
    units: units(doc),
    infra: infraState(doc),
    switches: switches(doc),
    // Output only: left out before the ledger has a desired state.
    ...(desired === null ? {} : { desired }),
  };
}
