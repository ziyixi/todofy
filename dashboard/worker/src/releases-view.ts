/**
 * GetReleasesView (dashboard.ui.v1 ReleasesView; docs/design.md "Releases"): the ledger Home's tick read
 * (release-ledger.ts) as the 发布 page shows it, each unit judged against main's newest decided CI run. Pure: it reads
 * the stored document and calls nothing.
 *
 * A unit is
 * - stuck: its deploy job in that run failed (or timed out, or was cancelled) and it still runs another commit, or a
 *   newer release receipt failed;
 * - converging: a newer release receipt is in progress, or its deploy job succeeded and the ledger still names an older
 *   commit (written before the receipt was verified);
 * - unknown: no verified release;
 * - in sync otherwise: it runs what that run asked of it (a unit the run did not select keeps its release).
 */
import type {
  CiRun,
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

/** A unit's state and since when, against main's newest decided CI run. */
export function unitState(
  name: string,
  unit: LedgerUnit,
  ci: LedgerCi | null,
): { readonly state: UnitRelease['state']; readonly since: number | null } {
  const job = ci?.deploy_jobs[name] ?? null;
  const pending = unit.unverified;
  if (ci !== null && job !== null && FAILED_JOB.has(job) && unit.source !== ci.source) {
    return { state: 'stuck', since: ci.at };
  }
  if (pending?.state === 'failed') return { state: 'stuck', since: pending.at };
  if (pending?.state === 'in_progress') return { state: 'converging', since: pending.at };
  if (unit.source === null) return { state: 'unknown', since: null };
  if (ci !== null && job === 'success' && unit.source !== ci.source) return { state: 'converging', since: ci.at };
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

function units(doc: LedgerDoc): UnitRelease[] {
  const ci = doc.checks?.ci ?? null;
  const rows = Object.entries(doc.units ?? {}).map(([name, unit]): UnitRelease => {
    const { state, since } = unitState(name, unit, ci);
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
  };
}
