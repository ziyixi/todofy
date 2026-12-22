/**
 * contracts/ops-v1: exact wire JSON answers from Todofy's Ops core against golden/ops-v1.json.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BackupFacts } from '@ziyixi/backup-kit';
import {
  canaryResult,
  guardState,
  NORMAL_GUARD,
  opsStatus,
  unavailableStatus,
  type CanaryRow,
  type Guard,
  type OpsFacts,
  type Switches,
} from '../src/core/ops.ts';

const GOLDEN_PATH = resolve(import.meta.dirname, '../../tests/unit/golden/ops-v1.json');
const NOW = Date.UTC(2026, 8, 29, 15, 0, 0) / 1000;
const NOW_MS = NOW * 1000;
const HOUR = 3600;

/** The backup as the kit's host reports it; `last` and `since` in seconds. */
function backup(status: BackupFacts['status'], last: number | null, since = last): BackupFacts {
  const ms = (seconds: number | null) => (seconds === null ? null : seconds * 1000);
  return { status, last_backup_at: ms(last), last_key: '', since: ms(since) };
}

const FACTS: OpsFacts = {
  now: NOW,
  maintenance: false,
  processingPaused: false,
  activeEvents: 2,
  attentionEvents: 0,
  received24h: 63,
  oldestDueAt: null,
  carryoverOpen: 9,
  geminiUsed: 412_880,
  geminiReserved: 0,
  geminiBudget: 3_000_000,
  geminiCalls: 64,
  backup: { backup: backup('ok', NOW - 104_400), verify: null, copy: null },
  guard: NORMAL_GUARD,
  publicHost: 'todofy.example.com',
};

const SHED: Guard = {
  level: 'shed',
  reason: 'd1_reads_high',
  untilMs: NOW_MS + 9 * HOUR * 1000,
  setMs: NOW_MS - 3_300_000,
};

function row(state: string, code = '', updated = NOW - 60): CanaryRow {
  return { state, last_error_code: code, updated_at: updated, canary_run_id: 'canary-2026-09-29' };
}

function canary(
  state: string | null,
  code = '',
  holds: { maintenance?: boolean; processingPaused?: boolean; backupActive?: boolean } = {},
) {
  return canaryResult(state === null ? null : row(state, code), {
    maintenance: holds.maintenance ?? false,
    processingPaused: holds.processingPaused ?? false,
    backupActive: holds.backupActive ?? false,
  });
}

function cases(): Record<string, unknown> {
  const switches: Switches = { maintenance: false, processingPaused: true, opPaused: false };
  return {
    'status/ok': opsStatus(FACTS),
    'status/degraded': opsStatus({
      ...FACTS,
      attentionEvents: 2,
      oldestDueAt: NOW - 2 * HOUR,
      geminiUsed: 2_460_000,
      geminiReserved: 12_000,
      backup: { ...FACTS.backup, backup: { ...backup('running', NOW - 792_000), retrying: true } },
      guard: SHED,
    }),
    'status/every-switch': opsStatus({
      ...FACTS,
      maintenance: true,
      processingPaused: true,
      geminiUsed: 2_990_000,
      geminiBudget: 3_000_000,
      backup: { ...FACTS.backup, backup: null },
      publicHost: '',
      carryoverOpen: 0,
    }),
    'status/no-backup-yet': opsStatus({
      ...FACTS,
      backup: { ...FACTS.backup, backup: backup('never', null, NOW - 73 * HOUR) },
      geminiBudget: 0,
    }),
    'status/unavailable': unavailableStatus(NOW, switches, NORMAL_GUARD, 'todofy.example.com'),
    'status/unavailable-shed': unavailableStatus(NOW, switches, SHED, 'Bad Host'),
    'guard/normal': guardState(NORMAL_GUARD, NOW_MS),
    'guard/shed': guardState(SHED, NOW_MS),
    'guard/shed-millis': guardState(
      { level: 'shed', reason: 'r', untilMs: NOW_MS + 1_001, setMs: NOW_MS + 250 },
      NOW_MS,
    ),
    'guard/expired': guardState(SHED, NOW_MS + 10 * HOUR * 1000),
    'canary/not-seen': canary(null),
    'canary/real-mail': canaryResult(
      { ...row('complete'), canary_run_id: null },
      { maintenance: false, processingPaused: false, backupActive: false },
    ),
    'canary/processing': canary('pending'),
    'canary/processing-maintenance': canary('summarizing', '', { maintenance: true }),
    'canary/processing-paused': canary('pending', '', { processingPaused: true }),
    'canary/processing-backup': canary('pending', '', { backupActive: true }),
    'canary/processing-retry': canary('pending', 'llm_quota'),
    'canary/ok': canary('complete'),
    'canary/failed': canary('ignored', 'llm_quota'),
    'canary/side-effect': canary('created'),
  };
}

describe('ops-v1 golden parity', () => {
  it('matches every synthetic case in golden/ops-v1.json byte for byte', () => {
    const actual = cases();
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(actual)).toEqual(Object.keys(golden));
    for (const [name, value] of Object.entries(actual)) {
      expect(JSON.stringify(value), name).toBe(JSON.stringify(golden[name]));
    }
  });
});
