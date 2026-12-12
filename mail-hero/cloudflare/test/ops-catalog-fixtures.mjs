// The ops.catalog.v1 ledger's fixtures for ops-catalog.test.mjs: the clock, inputs, the Durable Object storage
// surface on real SQLite, and hosts that record what the run store asked of them.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OpRunStore } from '../src/native/ops-catalog.ts';

export const NOW = Date.parse('2026-11-28T12:00:00.000Z');
export const HOUR = 3600_000,
  DAY = 24 * HOUR;
export const iso = (offset) => new Date(NOW + offset).toISOString();
/** `value` after a strict read with the contract's rules (it throws on anything the contract refuses). */
export function valid(value) {
  fromWire(OpRunSchema, value, { strict: true });
  return value;
}
export const input = (fields = {}) => ({
  run_id: 'op-2026-11-28-3f9c1a2b',
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...fields,
});
export async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof Error && error.message === code);
}

/** The Durable Object storage surface OpRunStore uses, on real SQLite. */
export function storage() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    sql: {
      exec(sql, ...args) {
        const query = db.prepare(sql),
          rows = query.columns().length ? query.all(...args).map((row) => ({ ...row })) : (query.run(...args), []);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    transactionSync(callback) {
      db.exec('BEGIN');
      try {
        const value = callback();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
export const RETRY_FACTS = { maintenance: false, forceSendPaused: false, opPaused: false, backupActive: false };
export const TARGET = {
  sendPaused: false,
  forwarding: true,
  endpointPaused: false,
  endpointBlocked: false,
  eligible: true,
};
/** The hosts of backup_now and retry_failed_deliveries with settable facts that record what the store asked of them. */
export function host(facts = {}) {
  const calls = { lastComplete: 0, started: [], target: 0, retry: 0, enqueued: [], ended: 0 };
  const value = {
    facts: { maintenance: false, configured: true, enabled: true, active: false, manualRequired: false, ...facts },
    lastComplete: null,
    progress: new Map(),
    calls,
    retryFacts: { ...RETRY_FACTS },
    target: { ...TARGET },
    retried: ['3b8d6a3e-0d47-4c5f-9a3b-8f0e2f1c7d11', '5c2e9b1f-6a8d-4e3c-b7f2-1d4a9e8c3b22'],
    retry: null,
    pauseMaintenance: false,
  };
  value.hosts = {
    backupNow: {
      facts: () => value.facts,
      lastComplete: async () => {
        calls.lastComplete++;
        return value.lastComplete;
      },
      start: (runId) => {
        calls.started.push(runId);
        value.progress.set(runId, 'queued');
      },
      progress: (runId) => value.progress.get(runId) ?? null,
    },
    retryFailed: {
      facts: () => value.retryFacts,
      target: async (now) => {
        calls.target++;
        calls.targetAt = now;
        return value.target;
      },
      retry: async (now) => {
        calls.retry++;
        calls.retryAt = now;
        return value.retry ? value.retry() : value.retried;
      },
      enqueue: (ids) => {
        calls.enqueued.push(...ids);
      },
    },
    pauseSending: {
      maintenance: () => value.pauseMaintenance,
      ended: () => {
        calls.ended++;
      },
    },
  };
  return value;
}
/** The hosts' state (`facts`, `lastComplete`, `progress`, `retryFacts`, `target`, `retried`, `retry`, `calls`), the
 * ledger's SQLite and the store. */
export function ledger(facts) {
  const s = storage(),
    h = host(facts);
  return Object.assign(h, { db: s.db, storage: s, store: new OpRunStore(s, h.hosts) });
}
export const retryInput = (fields = {}) =>
  input({ op: 'retry_failed_deliveries', reason: 'delivery_failed', ...fields });
export const pauseInput = (fields = {}) =>
  input({ op: 'pause_sending', reason: 'endpoint_blocked', until: iso(2 * HOUR), ...fields });
