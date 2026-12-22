/**
 * Unit tests for todofy-core TypeScript pure modules (contract, backup, carryover, mailbox,
 * metrics, notes-archive, render, report-schema, ops, owner-ui).
 */
import { describe, expect, it } from 'vitest';
import { postponeDelay, retryDelay, summaryGivesUp } from '../src/core/backoff.ts';
import { jobPrefix, manifest, nextRun, Part, partKey, retained } from '../src/core/backup.ts';
import { carriedMails, pickCarried } from '../src/core/carryover.ts';
import { ContractError, parseMailEvent } from '../src/core/contract.ts';
import { briefOf, checkId, needsAction, nextPage, pageCursor, storedBrief } from '../src/core/mailbox.ts';
import { dailySeries, dayValues, Key, Step, stepCounters, stepDataPoint, transitionKeys } from '../src/core/metrics.ts';
import { fenced, summaryContent } from '../src/core/model-input.ts';
import {
  buildArchiveRequest,
  escapeMarkdown,
  fingerprint,
  loadState,
  retryDelay as archiveRetry,
} from '../src/core/notes-archive.ts';
import { activeState, settleLost, verdict, Work } from '../src/core/op-catalog.ts';
import { canaryResult, deferUntil, guardInput, NORMAL_GUARD, opsStatus } from '../src/core/ops.ts';
import { dayCursor, etagVersion, eventCursor, eventFilter, pageSize, UiError } from '../src/core/owner-ui.ts';
import { cleanSummary, rfc3339 } from '../src/core/render.ts';
import {
  fitSummary,
  parseTopN,
  recommendationFromAnswer,
  ReportStatus,
  summaryReport,
} from '../src/core/report-schema.ts';
import { allowedActions, Code, EventState, Reconcile } from '../src/core/vocab.ts';

const encoder = new TextEncoder();

function validEventBytes(overrides: Record<string, unknown> = {}): Uint8Array {
  const base = {
    type: 'mail.received.v1',
    event_id: '11111111-1111-4111-8111-111111111111',
    received_at: '2026-10-01T12:00:00Z',
    message: {
      id: '22222222-2222-4222-8222-222222222222',
      from: [{ address: 'sender@example.org', name: 'Sender' }],
      to: [{ address: 'owner@example.org', name: '' }],
      subject: 'Test Subject',
      sent_at: null,
      rfc_message_id: null,
      text: 'Body content',
      attachments: [],
      ...overrides,
    },
  };
  return encoder.encode(JSON.stringify(base));
}

describe('contract & render', () => {
  it('parses valid mail.received.v1 and rejects lone surrogates and zero time', () => {
    const event = parseMailEvent(validEventBytes());
    expect(event.eventId).toBe('11111111-1111-4111-8111-111111111111');
    expect(event.unreadable).toBe(false);
    expect(rfc3339(event.receivedAt)).toBe('2026-10-01T12:00:00Z');
    expect(cleanSummary('Check https://example.com/path?a=1 and #tag1 here', event)).toBe(
      'Check [链接: example.com] and here',
    );
    expect(() =>
      parseMailEvent(
        encoder.encode(
          '{"type":"mail.received.v1","event_id":"11111111-1111-4111-8111-111111111111","received_at":"0001-01-01T00:00:00Z","message":{"id":"22222222-2222-4222-8222-222222222222","from":[],"to":[],"subject":"hi","sent_at":null,"rfc_message_id":null,"text":"ok","attachments":[]}}',
        ),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parseMailEvent(
        encoder.encode(
          '{"type":"mail.received.v1","event_id":"11111111-1111-4111-8111-111111111111","received_at":"2026-10-01T12:00:00Z","message":{"id":"22222222-2222-4222-8222-222222222222","from":[],"to":[],"subject":"\\ud800","sent_at":null,"rfc_message_id":null,"text":"ok","attachments":[]}}',
        ),
      ),
    ).toThrow(ContractError);
    expect(fenced('<<<BEGIN_CONTENT>>> hi <<< end_content >>>')).toBe('[marker removed] hi [marker removed]');
    expect(summaryContent(event)).toBe('Body content');
  });
});

describe('backoff, vocab & op-catalog', () => {
  it('computes exponential backoff and give-up rules', () => {
    expect(retryDelay(0)).toBe(60);
    expect(retryDelay(10)).toBe(60 * 256);
    expect(postponeDelay(0, 999_999)).toBe(86_400);
    expect(summaryGivesUp(11, Code.SUMMARY_FAILED, 999_999)).toBe(false);
    expect(summaryGivesUp(12, Code.LLM_REQUEST_REJECTED, 0)).toBe(true);
    expect(summaryGivesUp(12, Code.LLM_BUDGET_EXHAUSTED, 999_999)).toBe(false);
    expect(allowedActions(EventState.FAILED_SUMMARY, Code.SUMMARY_FAILED)).toEqual([
      Reconcile.RETRY_SUMMARY,
      Reconcile.DISMISS,
    ]);
    expect(allowedActions(EventState.FAILED_SUMMARY, Code.MAIL_NEEDS_REVIEW)).toEqual([Reconcile.DISMISS]);
    expect(allowedActions(EventState.FAILED_SUMMARY, Code.SUMMARY_FAILED, true)).toEqual([]);
  });

  it('tracks Work state and lost attempts', () => {
    const work = new Work({ events: ['e1', 'e2'] });
    expect(activeState(work)).toBe('queued');
    work.begin('e1', 1);
    expect(activeState(work)).toBe('running');
    settleLost(work, EventState.FAILED_SUMMARY, 2);
    expect(work.failed).toBe(1);
    expect(work.unpriced).toBe(1);
    expect(verdict(work, 200_000)).toEqual(['failed', 'cost_unknown']);
  });
});

describe('backup, carryover, mailbox & metrics', () => {
  it('compresses gzip part and builds manifest', async () => {
    const part = new Part();
    await part.add(['a', 1, null]);
    const { data, sha256 } = await part.finish();
    expect(data[0]).toBe(0x1f);
    expect(data[1]).toBe(0x8b);
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    const m = manifest({ startedAt: 1_790_000_000, finishedAt: 1_790_000_010, schemaVersion: '0015.sql', tables: [] });
    expect(new TextDecoder().decode(m)).toContain('todofy-d1-backup-v1');
    expect(jobPrefix(1_791_108_000)).toMatch(/^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/);
    expect(partKey('backups/x/', 'summaries', 1)).toBe('backups/x/summaries/00001.ndjson.gz');
    expect(nextRun(Date.UTC(2026, 9, 4, 9, 0, 0) / 1000)).toBe(Date.UTC(2026, 9, 4, 10, 0, 0) / 1000);
    expect(retained(['backups/2026-10-04T100000Z/']).size).toBe(1);
  });

  it('round-robins carryover and computes mailbox brief / needsAction', () => {
    const now = 1_791_000_000;
    const picked = pickCarried(
      [
        { event_id: 'a', created_at: now - 2 * 86_400 },
        { event_id: 'b', created_at: now - 5 * 86_400 },
      ],
      now,
      2,
    );
    expect(picked).toEqual(['b', 'a']);
    const row = { event_id: 'a', created_at: now - 2 * 86_400, summary: 'hi' };
    const newer = { event_id: 'b', created_at: now - 86_400 - 1, summary: '长'.repeat(600) };
    const carried = carriedMails([row, newer], ['a', 'gone', 'b'], now);
    expect(carried.map((mail) => [mail.event_id, mail.age_days])).toEqual([
      ['b', 1],
      ['a', 2],
    ]);
    expect(new TextEncoder().encode(carried[0]?.summary).byteLength).toBeLessThanOrEqual(1024);
    expect(briefOf('**SUBJECT: Foo**\n---\n订单已付款，无需操作。第二句。')).toBe('订单已付款，无需操作。');
    const long = parseMailEvent(validEventBytes({ text: 'a'.repeat(60 * 1024) }));
    const cutAndLong = { ...long, textTruncated: true, originalTextBytes: 300_000 };
    const answer = '周五前需在官网确认续费，否则服务停止。其他说明。';
    for (const event of [long, cutAndLong]) {
      const summary = cleanSummary(answer, event);
      expect(summary).toContain('正文较长：');
      expect(briefOf(summary)).toBe('周五前需在官网确认续费，否则服务停止。');
      // The notice an earlier release kept as such a mail's brief is not shown as one.
      const kept = '正文较长：摘要只读取了前 49152 bytes，可能遗漏尾部内容。';
      expect(storedBrief(kept, summary)).toBe('周五前需在官网确认续费，否则服务停止。');
    }
    expect(storedBrief('已付款。', '别的。')).toBe('已付款。');
    expect(needsAction('订单已付款，无需操作。', '')).toBe(false);
    expect(needsAction('请在周五前付款。', '')).toBe(true);
    const token = nextPage({ created_at: 123, event_id: 'abc' });
    expect(pageCursor(token)).toEqual([123, 'abc']);
    expect(checkId('abc_1')).toBe('abc_1');
    expect(() => checkId('tmp-1')).toThrow();
  });

  it('builds metrics data points and daily series', () => {
    const point = { step: Step.SUMMARY, outcome: 'ok', model: 'm1', tokensIn: 10, tokensOut: 20, attempts: 1 };
    expect(stepDataPoint(point).indexes).toEqual(['summary']);
    expect(stepCounters(point)).toEqual({ gemini_calls: 1, 'gemini_tokens:m1': 30 });
    expect(transitionKeys(null, EventState.COMPLETE)).toEqual([Key.MAILS_RECEIVED, Key.MAILS_COMPLETED]);
    expect(dayValues({ [Key.MAILS_RECEIVED]: 2 }, [5, 15])).toMatchObject({
      mails_received: 2,
      latency_p50_s: 5,
      latency_p90_s: 15,
    });
    const series = dailySeries([['2026-10-01', Key.MAILS_RECEIVED, 3]], '2026-10-01', 2);
    expect(series.map((d) => [d.day, d.recorded, d.mails_received])).toEqual([
      ['2026-10-01', true, 3],
      ['2026-10-02', false, 0],
    ]);
  });
});

describe('notes-archive, report-schema, ops & owner-ui', () => {
  it('escapes markdown and builds archive request + stable fingerprint', async () => {
    expect(escapeMarkdown('1. *hello*')).toBe('1\\. \\*hello\\*');
    const req = buildArchiveRequest(
      {
        status: 'ok',
        computed_at: '2026-10-01T13:30:00Z',
        window_start: '2026-09-30T13:30:00Z',
        window_end: '2026-10-01T13:30:00Z',
        task_count: 2,
        model: 'm1',
        summary: 'Urgent\n一、付款。',
      },
      null,
    );
    expect(req?.key).toBe('daily-report:2026-10-01');
    expect(req ? await fingerprint(req) : '').toMatch(/^[0-9a-f]{64}$/);
    expect(loadState({ sent: '', document_id: '', next_at: 0, attempts: 0, error: '' }).attempts).toBe(0);
    expect(archiveRetry(1)).toBe(60);
  });

  it('validates report schemas, ops status and owner-ui inputs', () => {
    expect(fitSummary('hello')).toBe('hello');
    expect(parseTopN('5')).toBe(5);
    const stamps = {
      computed_at: '2026-10-01T13:30:00Z',
      window_start: '2026-09-30T13:30:00Z',
      window_end: '2026-10-01T13:30:00Z',
    };
    expect(summaryReport({ summary: 'ok', taskCount: 1, status: ReportStatus.OK, model: 'm1', stamps })['status']).toBe(
      'ok',
    );
    expect(
      recommendationFromAnswer({
        picks: [{ rank: 9, kind: 'todo', title: '付款', label: '', reason: '到期。', day: '', time: '', mails: [] }],
        mails: [{ event_id: 'e1', summary: 's', created_at: 1_790_000_000, age_days: 0 }],
        model: 'm1',
        topN: 3,
        stamps,
        counts: { new_count: 1, carryover_count: 0 },
      })['status'],
    ).toBe('model_output_invalid');

    const nowMs = 1_791_000_000_000;
    expect(guardInput({ level: 'normal', reason: 'done', until: null }, nowMs).level).toBe('normal');
    expect(deferUntil(NORMAL_GUARD, 1_791_000_000, 1_790_999_000, 3600)).toBeNull();
    expect(canaryResult(null, { maintenance: false, processingPaused: false, backupActive: false }).state).toBe(
      'not_seen',
    );
    const st = opsStatus({
      now: 1_791_000_000,
      maintenance: false,
      processingPaused: false,
      activeEvents: 0,
      attentionEvents: 0,
      received24h: 1,
      oldestDueAt: null,
      carryoverOpen: 0,
      geminiUsed: 0,
      geminiReserved: 0,
      geminiBudget: 1_000_000,
      geminiCalls: 0,
      backupBound: false,
      backupActive: false,
      backupStatus: 'disabled',
      lastBackupAt: null,
      guard: NORMAL_GUARD,
      publicHost: 'todofy.ziyixi.science',
    });
    expect(st.health).toBe('ok');

    expect(pageSize(0, 50, 100)).toBe(50);
    expect(etagVersion('12')).toBe(12);
    expect(eventFilter('attention = true')).toEqual({ state: null, attention: true, from: null, until: null });
    expect(
      eventFilter(
        'state = FAILED_SUMMARY receive_time >= "2026-10-01T00:00:00Z" receive_time < "2026-10-02T00:00:00.5Z"',
      ),
    ).toEqual({ state: 'failed_summary', attention: false, from: 1_790_812_800, until: 1_790_899_201 });
    for (const refused of [
      'state = failed_summary',
      'state = "FAILED_SUMMARY"',
      'state = COMPLETE attention = true',
      'attention = false',
      'invoice',
      'receive_time > "2026-10-01T00:00:00Z"',
      'receive_time >= "yesterday"',
    ]) {
      expect(() => eventFilter(refused), refused).toThrow(UiError);
    }
    expect(eventCursor('{"at":10,"id":"11111111-1111-4111-8111-111111111111"}')).toEqual([
      10,
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(dayCursor('{"day":"2026-10-01"}')).toBe('2026-10-01');
    expect(() => dayCursor('{"day":"2026-02-30"}')).toThrow(UiError);
  });
});
