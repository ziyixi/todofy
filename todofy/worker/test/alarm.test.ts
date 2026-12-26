/** The real alarm gate and background steps with a local clock and synthetic dependencies. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as ai from '@ziyixi/ai-kit';
import { mailSummary } from '../ai/mail-summary.ts';
import { parseMailEvent } from '../src/core/contract.ts';
import { Code } from '../src/core/vocab.ts';
import * as ledger from '../src/runtime/ledger.ts';
import { setNextFlush } from '../src/runtime/metrics.ts';
import { setPause } from '../src/runtime/ops.ts';
import * as reports from '../src/runtime/reports.ts';
import { generate } from '../src/runtime/model.ts';
import { validEventBytes } from './event.ts';
import type { Env } from '../src/env.ts';
import { TodofyCore } from '../src/runtime/coordinator.ts';
import * as archive from '../src/runtime/notes-archive.ts';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    readonly ctx: DurableObjectState;
    readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const NOW = Date.parse('2026-12-02T12:00:00Z');
afterEach(() => {
  vi.restoreAllMocks();
});

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => {
    db.close();
  });
  const setAlarm = vi.fn().mockResolvedValue(undefined);
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      const statement = db.prepare(query);
      const rows = statement.all(...args);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error('expected a single row');
          return rows[0];
        },
        rowsWritten: Number(db.prepare('SELECT changes() AS n').get()?.['n'] ?? 0),
      };
    },
  };
  const values = new Map<string, unknown>();
  const kv = {
    get: (key: string) => values.get(key),
    put: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  };
  const storage = { sql, kv, getAlarm: () => Promise.resolve(null), setAlarm };
  const env = {
    DB: {
      prepare: (statement: string) => {
        if (statement.includes('FROM model_settings')) return { first: () => Promise.resolve(null) };
        throw new Error('unexpected database request');
      },
    },
    NOTES_ARCHIVE: { archiveDocument: () => Promise.reject(new Error('no network')) },
  } as unknown as Env;
  const core = new TodofyCore({ storage } as unknown as DurableObjectState, env);
  return { db, core, setAlarm, env };
}

it('remembers a second wake during a pass and accepts a new alarm after failure', async () => {
  const { core, setAlarm } = fixture();
  const released = Promise.withResolvers<undefined>();
  const pass = vi.fn().mockReturnValueOnce(released.promise).mockResolvedValue(undefined);
  Object.assign(core, { runLoop: pass });
  const first = core.alarm();
  await core.alarm();
  expect(pass).toHaveBeenCalledOnce();
  released.reject(new Error('interrupted'));
  await expect(first).rejects.toThrow('interrupted');
  expect(setAlarm).toHaveBeenCalledWith(NOW);
  await core.alarm();
  expect(pass).toHaveBeenCalledTimes(2);
});

it('wakes a stored mail when a lost first answer causes redelivery', async () => {
  const { core, setAlarm } = fixture();
  vi.spyOn(core.backup, 'serves').mockResolvedValue(true);
  const bytes = validEventBytes();
  const { eventId } = parseMailEvent(bytes);
  const store = vi.spyOn(ledger, 'ingest').mockResolvedValue(ledger.Stored.DUPLICATE);
  const result = await core.ingest(eventId, new Response(new TextDecoder().decode(bytes)).body);
  expect(result.status).toBe(204);
  expect(store).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventId }));
  expect(setAlarm).toHaveBeenCalledWith(NOW);
});

it('runs a due report during a mail pause and wakes when the pause ends before the retry', async () => {
  const { db, core, setAlarm } = fixture();
  const now = NOW / 1000;
  setPause(core.sql, 'pause', NOW + 60_000, NOW);
  setNextFlush(core.sql, now + 3600);
  core.sql.exec('UPDATE control SET next_maintenance = ? WHERE id = 1', now + 3600);
  vi.spyOn(core.backup, 'serves').mockResolvedValue(true);
  vi.spyOn(core.backup, 'due').mockReturnValue(Infinity);
  vi.spyOn(core.backup, 'jobDue').mockReturnValue(Infinity);
  vi.spyOn(core.backup, 'holdsLedger').mockReturnValue(false);
  vi.spyOn(archive, 'archiveDueS').mockReturnValue(Infinity);
  vi.spyOn(ledger, 'recoverInterrupted').mockResolvedValue(undefined);
  const due = vi.spyOn(ledger, 'nextDue').mockResolvedValue(null);
  const tick = vi.spyOn(reports, 'tickReports').mockRejectedValue(new Error('report unavailable'));
  await core.alarm();
  expect(due).not.toHaveBeenCalled();
  expect(tick).toHaveBeenCalledOnce();
  expect(db.prepare('SELECT next_report FROM control').get()).toEqual({ next_report: now + 600 });
  expect(setAlarm).toHaveBeenLastCalledWith(NOW + 60_000);
});

it('a failed second copy leaves the archive its turn, and a failed archive waits before retrying', async () => {
  const { core, setAlarm } = fixture();
  vi.spyOn(core.backup, 'due').mockReturnValue(NOW);
  const copy = vi.spyOn(core.backup, 'step').mockRejectedValue(new Error('copy unavailable'));
  const write = vi.spyOn(archive, 'runNotesArchive').mockRejectedValue(new Error('archive unavailable'));
  await core['runIdleBackgroundTasks']();
  expect(copy).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(setAlarm).toHaveBeenCalledTimes(2);
  expect(archive.loadArchiveState(core.sql).next_at).toBeGreaterThan(NOW / 1000);
  await core['runIdleBackgroundTasks']();
  expect(write).toHaveBeenCalledOnce();
});

it('allows a new daily report attempt after midnight without borrowing yesterday’s failures', () => {
  const { core } = fixture();
  core.countReportFailure('recommendation', 5, '2026-12-01');
  expect(core.reportFailures('recommendation', 5, '2026-12-01')).toBe(1);
  expect(core.reportFailures('recommendation', 5, '2026-12-02')).toBe(0);
  core.countReportFailure('recommendation', 5, '2026-12-02');
  expect(core.reportFailures('recommendation', 5, '2026-12-02')).toBe(1);
});

it('counts open reservations before admitting a second call against the same limit', () => {
  const { core } = fixture();
  const now = NOW / 1000;
  expect(core.reserveTokens(8, now, 10)).toBe(true);
  expect(core.reserveTokens(3, now, 10)).toBe(false);
  core.settleTokens(8, 7, now);
  expect(core.reserveTokens(3, now, 10)).toBe(true);
});

it('reserves only the summary share and settles an unreported attempt conservatively', async () => {
  const { core } = fixture();
  const now = NOW / 1000;
  const row = ledger.eventRowFromD1({
    event_id: 'synthetic',
    payload: new TextDecoder().decode(validEventBytes()),
    attempt_count: 0,
    created_at: now,
  });
  vi.spyOn(ledger, 'transition').mockResolvedValue(row);
  vi.spyOn(core.ending, 'store').mockResolvedValue('stored');
  vi.spyOn(core, 'recordStep').mockImplementation(() => undefined);
  const reserve = vi.spyOn(core, 'reserveTokens');
  const settle = vi.spyOn(core, 'settleTokens');
  const ask = vi.spyOn(ai, 'ask').mockRejectedValue(new ai.AiError('MODEL_UNAVAILABLE', 14));
  await core.summarizeEvent(row, now, null);
  const [amount, , limit] = reserve.mock.calls[0] ?? [];
  expect(amount).toBeGreaterThan(0);
  expect(limit).toBe(2_400_000);
  expect(settle).toHaveBeenCalledWith(amount, amount, now);
  settle.mockClear();
  ask.mockRejectedValueOnce(new Error('interrupted after admission'));
  await expect(core.summarizeEvent(row, now, null)).rejects.toThrow('interrupted after admission');
  expect(settle).toHaveBeenCalledWith(amount, amount, now);
});

it('counts reported usage on a refusal and leaves an unpriced request unknown', async () => {
  const { env } = fixture();
  const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, costMicros: undefined };
  vi.spyOn(ai, 'ask')
    .mockRejectedValueOnce(new ai.AiError('MODEL_NOT_ALLOWED', 7, { usage }))
    .mockRejectedValueOnce(new ai.AiError('CALLER_SPEND_LIMIT', 8));
  const question = { vars: { notice: '', content: 'synthetic' }, model: mailSummary.model };
  expect(await generate(env, mailSummary, question)).toMatchObject({
    code: Code.LLM_REQUEST_REJECTED,
    tokens: 10,
    costMicrousd: null,
    usageAvailable: true,
  });
  expect(await generate(env, mailSummary, question)).toMatchObject({ code: Code.LLM_QUOTA });
});

it('charges time spent on the primary model against the next attempt', async () => {
  const { env } = fixture();
  const ask = vi
    .spyOn(ai, 'ask')
    .mockImplementationOnce(() => {
      vi.mocked(Date.now).mockReturnValue(NOW + 300);
      return Promise.reject(new ai.AiError('MODEL_UNAVAILABLE', 14));
    })
    .mockRejectedValue(new ai.AiError('MODEL_UNAVAILABLE', 14));
  await generate(env, mailSummary, {
    vars: { notice: '', content: 'synthetic' },
    model: mailSummary.model,
    fallbackModels: ['fallback'],
    budgetMs: 1000,
  });
  expect(ask.mock.calls.map(([, , question]) => question.timeoutMs)).toEqual([1000, 700]);
});
