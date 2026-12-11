/** The selected subscription classifier through real workerd SQLite and the closed Gmail fake. */
import { afterEach, describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { MailFlow_Stage } from '@ziyixi/proto/mailsort/ui/v2/flow_pb';
import { ClassificationPromptSchema } from '@ziyixi/proto/mailsort/ui/v2/prompt_pb';
import { ClassificationProvider, Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { PRIORITY_LABELS } from '../../src/priority.ts';
import { MAILS, type SyntheticMail } from '../fakes/fixtures.ts';
import { MODEL_ENDPOINT } from '../fakes/upstream.ts';
import { HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, decision, deliver, gmailLabels, modifies, setMode } from './helpers.ts';

let h: Harness;
async function initialize(bindings: Record<string, string | undefined> = {}): Promise<void> {
  h = await startHarness({ bindings });
  for (const [i, label] of PRIORITY_LABELS.entries()) {
    const gmail = h.up.gmail.createUserLabel(label.displayName, true);
    await h.sql(
      `INSERT INTO labels (id, seq, display_name, description, enabled, gmail_id, gmail_state, keep_in_inbox, create_time, update_time, etag) VALUES (?, ?, ?, ?, 1, ?, 'linked', ?, ?, ?, 'e')`,
      label.id,
      i + 1,
      label.displayName,
      label.description,
      gmail,
      label.keepInInbox ? 1 : 0,
      T0,
      T0,
    );
  }
  await h.sql(`INSERT INTO meta (key, value) VALUES ('priority_started_at', ?)`, String(T0));
  await h.step(T0);
  await setMode(h, Mode.LIVE);
}
async function select(provider: ClassificationProvider) {
  const current = await h.api.getSettings({ name: 'settings' });
  return h.api.updateSettings({
    settings: create(SettingsSchema, { name: 'settings', classificationProvider: provider, etag: current.etag }),
    updateMask: { paths: ['classification_provider', 'etag'] },
    requestId: op(),
  });
}
async function savePrompt(baseText: string, personalRules: string): Promise<void> {
  const current = await h.api.getClassificationPrompt({ name: 'classificationPrompt' });
  await h.api.updateClassificationPrompt({
    classificationPrompt: create(ClassificationPromptSchema, {
      name: 'classificationPrompt',
      baseText,
      personalRules,
      etag: current.etag,
    }),
    updateMask: { paths: ['base_text', 'personal_rules', 'etag'] },
    requestId: op(),
  });
}
const mail = (i: number, fields: Partial<SyntheticMail> = {}): SyntheticMail => ({
  ...MAILS.bankEn,
  id: `cde${i.toString(16).padStart(13, '0')}`,
  ...fields,
});
afterEach(async () => {
  checkGoogleCalls(h);
  await h.dispose();
});

describe('Codex priority pipeline', () => {
  it.each([
    ['openai/gpt-6.1-sol', ClassificationProvider.OPENAI, 'openai'],
    ['gemini-3.8-flash', ClassificationProvider.GOOGLE, 'google'],
    ['claude-opus-5-5', ClassificationProvider.CLAUDE, 'claude'],
  ] as const)(
    'writes valid %s classifications when the Router has no API estimate',
    async (model, provider, decider) => {
      await initialize();
      const current = await h.api.getSettings({ name: 'settings' });
      await h.api.updateSettings({
        settings: create(SettingsSchema, {
          name: 'settings',
          classificationModel: model,
          classificationEffort: 'medium',
          etag: current.etag,
        }),
        updateMask: { paths: ['classification_model', 'classification_effort'] },
        requestId: op(),
      });
      h.up.api.costAvailable = false;
      h.up.claude.costAvailable = false;
      const input = mail(95);
      const at = T0 + 16 * MINUTE;
      deliver(h, input, at - MINUTE);
      expect(await h.step(at)).toMatchObject({ code: 'ok', decided: 1, applied: 1 });
      expect(gmailLabels(h, input.id)).toContain(h.up.gmail.labelIdByName('P2'));
      expect(gmailLabels(h, input.id)).not.toContain('INBOX');
      expect(await decision(h, input.id)).toMatchObject({ outcome: 'applied', decider, model });
      expect(await h.sql(`SELECT state FROM ledger WHERE message_id = ?`, input.id)).toEqual([{ state: 'applied' }]);
      expect(await h.sql(`SELECT * FROM claude_usage`)).toEqual([]);
      expect(await h.sql(`SELECT * FROM codex_usage`)).toEqual([]);
      expect(await h.api.getServiceStatus({ name: 'serviceStatus' })).toMatchObject({
        decidedTodayCount: 1,
        appliedTodayCount: 1,
        classifier: { provider, model, lastErrorCode: '', lastSuccessTime: timestampFromMs(at) },
      });
      if (decider === 'claude') {
        expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).claudeBudget?.lastRequestTime).toEqual(
          timestampFromMs(at),
        );
      }
    },
  );

  it('also asks the comparison model, counts how it compares in Ops, and labels by the selected model alone', async () => {
    await initialize({ COMPARISON_MODEL: 'claude-haiku-5-5' });
    const current = await h.api.getSettings({ name: 'settings' });
    await h.api.updateSettings({
      settings: create(SettingsSchema, {
        name: 'settings',
        classificationModel: 'claude-opus-5-5',
        classificationEffort: 'medium',
        etag: current.etag,
      }),
      updateMask: { paths: ['classification_model', 'classification_effort'] },
      requestId: op(),
    });
    h.up.codex.bucket = 'P1';
    const input = mail(97);
    const at = T0 + 16 * MINUTE;
    deliver(h, input, at - MINUTE);
    expect(await h.step(at)).toMatchObject({ code: 'ok', decided: 1, applied: 1 });
    expect(gmailLabels(h, input.id)).toContain(h.up.gmail.labelIdByName('P2'));
    expect(h.up.codex.requests.map((request) => request.model)).toEqual(['claude-haiku-5-5']);
    expect(h.up.claude.calls).toHaveLength(1);
    const status = (await h.opsStatus()) as { counters: Record<string, number> };
    expect(status.counters).toMatchObject({
      comparison_7d_total: 1,
      comparison_7d_agree: 0,
      comparison_7d_p1_extra: 1,
      comparison_7d_p1_missed: 0,
      comparison_7d_failed: 0,
    });
    expect((await h.sql(`SELECT requests FROM claude_usage`)) as unknown).toEqual([{ requests: 2 }]);

    h.up.codex.errorReason = 'MODEL_UNAVAILABLE';
    h.up.codex.errorCode = 14;
    const second = mail(98);
    const later = at + 20 * MINUTE;
    deliver(h, second, later - MINUTE);
    expect(await h.step(later)).toMatchObject({ code: 'ok', decided: 1, applied: 1 });
    expect(gmailLabels(h, second.id)).toContain(h.up.gmail.labelIdByName('P2'));
    expect(((await h.opsStatus()) as { counters: Record<string, number> }).counters).toMatchObject({
      comparison_7d_total: 2,
      comparison_7d_failed: 1,
    });
  });

  it.each([
    ['openai/gpt-6.1-sol', ClassificationProvider.OPENAI, 'openai', MailFlow_Stage.OPENAI],
    ['gemini-3.8-flash', ClassificationProvider.GOOGLE, 'google', MailFlow_Stage.GOOGLE],
  ] as const)(
    'uses the saved API route %s without changing Claude budget or Codex history',
    async (model, provider, decider, stage) => {
      await initialize();
      await select(ClassificationProvider.CODEX);
      const first = mail(93);
      deliver(h, first, T0 + MINUTE);
      await h.step(T0 + 2 * MINUTE);
      const frozen = await decision(h, first.id);
      await h.sql(`INSERT INTO claude_usage(day,requests,cost_micros) VALUES('2026-10-01',1,20000000)`);
      await h.sql(
        `INSERT OR REPLACE INTO meta(key,value) VALUES('claude_limited_month','2026-10'),('claude_error','claude_spend_limit')`,
      );
      const current = await h.api.getSettings({ name: 'settings' });
      await h.api.updateSettings({
        settings: create(SettingsSchema, {
          name: 'settings',
          classificationModel: model,
          classificationEffort: 'high',
          etag: current.etag,
        }),
        updateMask: { paths: ['classification_model', 'classification_effort'] },
        requestId: op(),
      });
      expect(h.up.api.calls).toHaveLength(0);
      expect(await h.api.getSettings({ name: 'settings' })).toMatchObject({
        classificationProvider: provider,
        classificationModel: model,
        classificationEffort: 'high',
        mode: current.mode,
      });
      const second = mail(94);
      deliver(h, second, T0 + 3 * MINUTE);
      expect(await h.step(T0 + 4 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
      expect(h.up.api.requests).toHaveLength(1);
      expect(h.up.api.requests[0]).toMatchObject({ model, effort: 'high', allowFallback: false });
      expect(h.up.codex.calls).toHaveLength(1);
      expect(h.up.claude.calls).toHaveLength(0);
      expect(await decision(h, second.id)).toMatchObject({ decider, model });
      expect(await decision(h, first.id)).toEqual(frozen);
      expect(await h.sql(`SELECT cost_micros FROM claude_usage`)).toEqual([{ cost_micros: 20000000 }]);
      const flow = await h.api.getMailFlow({ name: 'mailFlows/today' });
      expect(flow.counts.some((count) => count.stage === stage && count.mailCount === 1)).toBe(true);
      expect(await h.api.getServiceStatus({ name: 'serviceStatus' })).toMatchObject({
        classifier: { provider, model, effort: 'high', configured: true },
        claudeBudget: { spentUsd: 20, providerLimitReached: true },
      });
      h.up.api.configured = false;
      expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).classifier).toMatchObject({
        provider,
        configured: false,
        lastErrorCode: `${decider}_not_configured`,
      });
    },
  );

  it('uses the saved interval for new automatic batches while Gmail maintenance stays at five minutes', async () => {
    await initialize();
    await select(ClassificationProvider.CODEX);
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    const handle = h.up.handle.bind(h.up);
    h.up.handle = async (request) => {
      if (request.url === MODEL_ENDPOINT) {
        started();
        await held;
      }
      return handle(request);
    };
    deliver(h, mail(91), T0 + MINUTE);
    const running = h.step(T0 + 2 * MINUTE);
    await requested;
    // A settings save stays responsive while the existing classifier request is in flight.
    const current = await h.api.getSettings({ name: 'settings' });
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', classificationIntervalMinutes: 60, etag: current.etag }),
      updateMask: { paths: ['classification_interval_minutes'] },
      requestId: op(),
    });
    release();
    expect(await running).toMatchObject({ decided: 1, applied: 1, next: T0 + 7 * MINUTE });
    deliver(h, mail(92), T0 + 3 * MINUTE);
    await h.step(T0 + 6 * MINUTE);
    expect(h.up.codex.calls).toHaveLength(1);
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).classifier).toMatchObject({
      classificationIntervalMinutes: 60,
      nextBatchTime: timestampFromMs(T0 + 62 * MINUTE),
    });
    await h.step(T0 + 61 * MINUTE);
    expect(h.up.codex.calls).toHaveLength(1);
    expect(await h.step(T0 + 62 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
    expect(h.up.codex.calls).toHaveLength(2);
    expect(h.up.claude.calls).toEqual([]);
    expect(h.up.codex.calls.flat().map((email) => email.id)).toEqual([mail(91).id, mail(92).id]);
  });

  it('applies all four priorities and records Codex flow', async () => {
    await initialize();
    await select(ClassificationProvider.CODEX);
    const owner = h.up.gmail.createUserLabel('Synthetic owner tag');
    for (const [i, bucket] of (['P1', 'P2', 'P3', 'P4'] as const).entries()) {
      h.up.codex.bucket = bucket;
      const at = T0 + i * HOUR;
      const input = mail(i + 1, { labels: ['INBOX', 'UNREAD', 'STARRED', owner] });
      deliver(h, input, at + MINUTE);
      expect(await h.step(at + 2 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
      expect(gmailLabels(h, input.id)).toEqual(
        ['UNREAD', 'STARRED', owner, h.up.gmail.labelIdByName(bucket), ...(bucket === 'P1' ? ['INBOX'] : [])].sort(),
      );
      expect(await decision(h, input.id)).toMatchObject({
        outcome: 'applied',
        label_id: bucket.toLowerCase(),
        decider: 'codex',
        model: 'gpt-6.1-sol',
        confidence: null,
        probabilities: '{}',
        probabilities2: '{}',
      });
    }
    expect(h.up.codex.calls).toHaveLength(4);
    expect(h.up.codex.requests.every((request) => request.model === 'gpt-6.1-sol')).toBe(true);
    expect(h.up.claude.calls).toEqual([]);
    expect(await h.sql(`SELECT requests FROM claude_usage`)).toEqual([]);
    const flow = await h.api.getMailFlow({ name: 'mailFlows/today' });
    expect(
      flow.counts.filter((row) => row.stage === MailFlow_Stage.CODEX).reduce((sum, row) => sum + row.mailCount, 0),
    ).toBe(4);
    expect(flow.counts.some((row) => row.stage === MailFlow_Stage.CLAUDE)).toBe(false);
    const status = await h.api.getServiceStatus({ name: 'serviceStatus' });
    expect(status.classifier).toMatchObject({
      provider: ClassificationProvider.CODEX,
      model: 'gpt-6.1-sol',
      effort: 'medium',
      configured: true,
      lastErrorCode: '',
      lastSuccessTime: timestampFromMs(T0 + 3 * HOUR + 2 * MINUTE),
    });
    expect(status.codexUsage).toBeUndefined();
    expect(await h.sql(`SELECT count(*) AS n FROM codex_usage`)).toEqual([{ n: 0 }]);
    expect(h.up.claude.calls).toEqual([]);
  });

  it('uses editable prompt snapshots and masked input for read and unread mail while leaving labelled mail unchanged', async () => {
    await initialize();
    await select(ClassificationProvider.CODEX);
    await savePrompt('Saved synthetic classification base.', 'Synthetic owner rules: personal reports are P3.');
    h.up.codex.bucket = 'P3';
    const oldPriority = h.up.gmail.labelIdByName('P4') ?? '';
    deliver(h, mail(11, { labels: ['INBOX', 'UNREAD', oldPriority] }), T0 + MINUTE);
    deliver(h, mail(12, { labels: ['INBOX'] }), T0 + MINUTE);
    deliver(
      h,
      mail(13, { text: 'Synthetic account owner@example.com uses https://example.com/private?secret=1 for 12345678.' }),
      T0 + MINUTE,
    );
    await h.step(T0 + 2 * MINUTE);
    expect(h.up.codex.calls[0]?.map((email) => email.id)).toEqual([mail(12).id, mail(13).id]);
    expect(h.up.codex.requests[0]?.instructions.map((block) => block.text).join('\n\n')).toBe(
      'Saved synthetic classification base.\n\nSynthetic owner rules: personal reports are P3.',
    );
    expect(JSON.stringify(h.up.codex.calls)).not.toContain('owner@example.com');
    expect(JSON.stringify(h.up.codex.calls)).not.toContain('/private?secret');
    expect(await decision(h, mail(11).id)).toBeUndefined();
    expect(await decision(h, mail(12).id)).toMatchObject({ outcome: 'applied', label_id: 'p3' });
    expect(gmailLabels(h, mail(11).id)).toEqual(['INBOX', 'UNREAD', oldPriority].sort());
    await savePrompt('Updated synthetic base.', 'Updated synthetic rules.');
    deliver(h, mail(14), T0 + HOUR + MINUTE);
    await h.step(T0 + HOUR + 2 * MINUTE);
    expect(h.up.codex.requests[1]?.instructions.map((block) => block.text).join('\n\n')).toBe(
      'Updated synthetic base.\n\nUpdated synthetic rules.',
    );
    expect(h.up.codex.calls.flat().map((email) => email.id)).toEqual([mail(12).id, mail(13).id, mail(14).id]);
    expect(modifies(h)).toHaveLength(3);
  });

  it('escapes a Claude monthly hold with Codex without charging it and retains the hold when switching back', async () => {
    await initialize();
    await h.sql(
      `INSERT INTO claude_usage (day, requests, input_tokens, output_tokens, cost_micros) VALUES ('2026-10-01', 1, 500, 100, 20000000)`,
    );
    await h.sql(`INSERT INTO meta (key, value) VALUES ('claude_limited_month', '2026-10')`);
    deliver(h, mail(21), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'claude_spend_limit', decided: 0, deferred: 1 });
    const usage = await h.sql(`SELECT * FROM claude_usage`);
    await h.clock(T0 + 3 * MINUTE);
    await select(ClassificationProvider.CODEX);
    expect(h.up.codex.calls).toEqual([]);
    expect(modifies(h)).toEqual([]);
    expect(await h.step(T0 + 3 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
    expect(await decision(h, mail(21).id)).toMatchObject({ decider: 'codex', model: 'gpt-6.1-sol' });
    expect(await h.sql(`SELECT * FROM claude_usage`)).toEqual(usage);
    const flow = await h.api.getMailFlow({ name: 'mailFlows/today' });
    expect(
      flow.counts.filter((row) => row.stage === MailFlow_Stage.DEFERRED).reduce((sum, row) => sum + row.mailCount, 0),
    ).toBe(0);
    expect(
      flow.counts.filter((row) => row.stage === MailFlow_Stage.CODEX).reduce((sum, row) => sum + row.mailCount, 0),
    ).toBe(1);
    await h.clock(T0 + 4 * MINUTE);
    await select(ClassificationProvider.CLAUDE);
    deliver(h, mail(22), T0 + 5 * MINUTE);
    expect(await h.step(T0 + 6 * MINUTE)).toMatchObject({ code: 'claude_spend_limit', decided: 0 });
    expect(h.up.codex.calls).toHaveLength(1);
    expect(h.up.claude.calls).toEqual([]);
    expect(await h.sql(`SELECT * FROM claude_usage`)).toEqual(usage);
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).claudeBudget).toMatchObject({
      spentUsd: 20,
      providerLimitReached: true,
    });
    expect(await decision(h, mail(22).id)).toBeUndefined();
    expect(modifies(h)).toHaveLength(1);
  });

  it('backs off an invalid Codex batch without partial priorities or falling back to Claude', async () => {
    await initialize();
    await select(ClassificationProvider.CODEX);
    h.up.codex.badItems = true;
    deliver(h, mail(31), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'codex_bad_answer', decided: 0, applied: 0 });
    expect(await h.sql(`SELECT attempts, not_before FROM pending`)).toEqual([
      { attempts: 1, not_before: T0 + 7 * MINUTE },
    ]);
    expect(await decision(h, mail(31).id)).toBeUndefined();
    expect(modifies(h)).toEqual([]);
    expect(h.up.claude.calls).toEqual([]);
    expect(await h.sql(`SELECT requests FROM claude_usage`)).toEqual([]);
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).classifier?.lastErrorCode).toBe(
      'codex_bad_answer',
    );
    h.up.codex.badItems = false;
    expect(await h.step(T0 + 7 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).classifier?.lastErrorCode).toBe('');
    expect(h.up.claude.calls).toEqual([]);
  });

  it('leaves missing Codex configuration pending without trying the configured Claude API', async () => {
    await initialize();
    h.up.codex.configured = false;
    await select(ClassificationProvider.CODEX);
    deliver(h, mail(41), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'codex_not_configured', decided: 0, applied: 0 });
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 0 }]);
    expect(h.up.codex.calls).toEqual([]);
    expect(h.up.claude.calls).toEqual([]);
    expect(modifies(h)).toEqual([]);
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).classifier).toMatchObject({
      provider: ClassificationProvider.CODEX,
      configured: false,
      lastErrorCode: 'codex_not_configured',
    });
  });

  it('switches only the model and its deferred work while retaining write limits and Gmail retry times', async () => {
    await initialize();
    await h.sql(
      `UPDATE meta SET value = json_set(value, '$.runWriteLimit', 2, '$.dailyWriteLimit', 7) WHERE key = 'settings'`,
    );
    await h.sql(
      `INSERT INTO pending (message_id, added_at, not_before, attempts, deferred) VALUES ('model-held', ?, ?, 0, ?), ('gmail-retry', ?, ?, 2, 0)`,
      T0,
      T0 + HOUR,
      T0,
      T0,
      T0 + HOUR,
    );
    await h.sql(
      `INSERT INTO meta (key, value) VALUES ('next_model_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      String(T0 + HOUR),
    );
    const before = await h.api.getSettings({ name: 'settings' });
    const googleCalls = h.up.gmail.calls.length;
    await h.clock(T0 + 3 * MINUTE);
    const saved = await select(ClassificationProvider.CODEX);
    expect(saved).toMatchObject({
      classificationProvider: ClassificationProvider.CODEX,
      mode: before.mode,
      effectiveMode: before.effectiveMode,
      runWriteLimit: 2,
      dailyWriteLimit: 7,
    });
    expect(await h.sql(`SELECT value FROM meta WHERE key = 'next_model_at'`)).toEqual([
      { value: String(T0 + 3 * MINUTE) },
    ]);
    expect(await h.sql(`SELECT message_id, not_before, attempts, deferred FROM pending ORDER BY message_id`)).toEqual([
      { message_id: 'gmail-retry', not_before: T0 + HOUR, attempts: 2, deferred: 0 },
      { message_id: 'model-held', not_before: T0 + 3 * MINUTE, attempts: 0, deferred: T0 },
    ]);
    expect(h.up.gmail.calls).toHaveLength(googleCalls);
    expect(h.up.codex.calls).toEqual([]);
    expect(h.up.claude.calls).toEqual([]);
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).unreadClassification).toBeUndefined();
  });
});
