/**
 * An in-memory stand-in for the Worker's owner API (proto/mailsort/ui/v2), served by the same shared transcoder the
 * Worker uses, so every request is routed, decoded strictly and answered in the wire JSON profile as in production. It
 * keeps a few labels, examples, review items, ledger entries, the mail of the overview, the label report, the status and the settings;
 * a method it does not model answers UNIMPLEMENTED. Every request must be a same-origin /api
 * path, and a mutation must carry the CSRF header.
 */
import { vi } from 'vitest';
import { updatePaths } from '@ziyixi/proto/field-mask';
import { HttpTranscoder, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { create } from '@ziyixi/proto/protobuf';
import { ModelSchema } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { EmptySchema, timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { Label_GmailState, LabelSchema, type Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { ClassificationPromptSchema, type ClassificationPrompt } from '@ziyixi/proto/mailsort/ui/v2/prompt_pb';
import {
  ListExamplesResponseSchema,
  ListLabelsResponseSchema,
  ListLedgerEntriesResponseSchema,
  ListReviewItemsResponseSchema,
  MailsortUiService,
  InitializePrioritiesResponseSchema,
  InspectMailResponseSchema,
  PreviewUnreadClassificationResponseSchema,
  SummarizeMailResponseSchema,
  type InitializePrioritiesResponse,
  type InspectMailRequest,
  type InspectMailResponse,
  type SummarizeMailResponse,
  UndoLedgerEntriesResponseSchema,
} from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import {
  MailDigestSchema,
  MailIntakeSchema,
  MailLetterSchema,
  MailPlace,
  MailSenderSchema,
  MailSeriesSchema,
  type MailSeries,
} from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import {
  ReplayEvaluation_State,
  ReplayEvaluationSchema,
  type ReplayEvaluation,
} from '@ziyixi/proto/mailsort/ui/v2/replay_pb';
import {
  ExampleSchema,
  LedgerEntry_State,
  LedgerEntrySchema,
  ReviewItem_State,
  ReviewItemSchema,
  type Example,
  type LedgerEntry,
  type ReviewItem,
} from '@ziyixi/proto/mailsort/ui/v2/review_pb';
import {
  ClaudeBudgetSchema,
  ClassificationProvider,
  LabelCountSchema,
  LabelReportSchema,
  Mode,
  ServiceStatus_AuthState,
  ServiceStatusSchema,
  SettingsSchema,
  UnreadClassification_State,
  UnreadClassificationSchema,
  type LabelCount,
  type ServiceStatus,
  type Settings,
  type UnreadClassification,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';

export const NOW = Date.parse('2026-10-01T08:00:00Z');

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | null;
}

export function label(id: string, displayName: string): Label {
  return create(LabelSchema, {
    name: `labels/${id}`,
    displayName,
    description: `${displayName} 的说明`,
    enabled: true,
    gmailState: Label_GmailState.LINKED,
    descriptionVersion: 1,
    keepInInbox: id === 'p1',
    etag: `etag-${id}`,
  });
}

export function reviewItem(id: string, init: Partial<ReviewItem> = {}): ReviewItem {
  return Object.assign(
    create(ReviewItemSchema, {
      name: `reviewItems/${id}`,
      state: ReviewItem_State.PENDING,
      subject: `主题 ${id}`,
      sender: 'Sender <example.com>',
      candidates: [
        { label: 'labels/p2', probability: 0.6 },
        { label: '', probability: 0.3 },
        { label: 'labels/p3', probability: 0.1 },
      ],
      reason: 'low_confidence',
      receiveTime: timestampFromMs(NOW - 3_600_000),
    }),
    init,
  );
}

export function ledgerEntry(id: string, init: Partial<LedgerEntry> = {}): LedgerEntry {
  return Object.assign(
    create(LedgerEntrySchema, {
      name: `ledgerEntries/${id}`,
      messageId: `m${id}`,
      label: 'labels/p2',
      archived: true,
      origin: 'auto',
      state: LedgerEntry_State.APPLIED,
      undoable: true,
      subject: `主题 ${id}`,
      sender: 'Sender <example.com>',
      createTime: timestampFromMs(NOW - 3_600_000),
    }),
    init,
  );
}

export function example(id: string, labelId: string, summary = `例子 ${id} 的摘要`): Example {
  return create(ExampleSchema, {
    name: `examples/${id}`,
    label: `labels/${labelId}`,
    summary,
    embedded: true,
    createTime: timestampFromMs(NOW - 86_400_000),
  });
}

const HOUR = 3_600_000;
/** The first hour SummarizeMail counts. */
export const COUNTED_FROM = NOW - 29 * 24 * HOUR;

/** Mails of one tier ('' for none) that came `hoursAgo`, one count per hour. */
export function mailSeries(
  tier: string,
  place: MailPlace,
  counts: Readonly<Record<number, number>>,
  decider: ClassificationProvider = ClassificationProvider.CLAUDE,
): MailSeries {
  const hours = Object.entries(counts).map(([ago, n]) => [29 * 24 - Number(ago), n] as const);
  return create(MailSeriesSchema, {
    label: tier === '' ? '' : `labels/${tier}`,
    decider,
    place,
    hourOffsets: hours.map(([offset]) => offset),
    mailCounts: hours.map(([, n]) => n),
  });
}

/** NOW is 16:00 on a Thursday in the tests' zone: 16 hours ago is midnight, 17 hours ago yesterday. */
function mailOfTheWeeks(): MailSeries[] {
  return [
    mailSeries('p1', MailPlace.INBOX, { 1: 2, 30: 1 }),
    mailSeries('p2', MailPlace.ARCHIVED, { 2: 3, 17: 4 }),
    mailSeries('p4', MailPlace.ARCHIVED, { 15: 5, 200: 9 }),
  ];
}

/** One page of `items` after the item named by `token` (the fake's page token is the last item's index). */
function page<T>(items: readonly T[], size: number, token: string): { items: T[]; next: string } {
  const start = token === '' ? 0 : Number(token);
  const end = start + (size === 0 ? 50 : size);
  return { items: items.slice(start, end), next: end < items.length ? String(end) : '' };
}

function unimplemented(): never {
  throw new RpcError(Code.UNIMPLEMENTED, 'METHOD_NOT_ALLOWED', 'not modelled by the fake server');
}

export class FakeServer {
  readonly calls: Call[] = [];
  labels: Label[] = [label('p1', 'P1'), label('p2', 'P2'), label('p3', 'P3'), label('p4', 'P4')];
  reviewItems: ReviewItem[] = [];
  examples: Example[] = [];
  ledgerEntries: LedgerEntry[] = [];
  /** Entries whose mail is gone from Gmail: an undo of them fails. */
  readonly refused = new Set<string>();
  /** SummarizeMail's answer. */
  summary: SummarizeMailResponse = create(SummarizeMailResponseSchema, {
    startTime: timestampFromMs(COUNTED_FROM),
    series: mailOfTheWeeks(),
    senders: [
      create(MailSenderSchema, { key: 'a'.repeat(16), displayName: 'Shop <shop.example>', mailCount: 12 }),
      create(MailSenderSchema, { key: 'b'.repeat(16), mailCount: 2 }),
    ],
    waitingCount: 2,
    waitingTodayCount: 2,
    decideTime: timestampFromMs(NOW - 120_000),
    intake: create(MailIntakeSchema, { receivedCount: 11, parsedCount: 11, deliveredCount: 11 }),
    digest: create(MailDigestSchema, {
      receivedCount: 11,
      summarizedCount: 10,
      taskCount: 1,
      summaryMedianSeconds: 6,
      reportTime: timestampFromMs(NOW - 9 * HOUR),
    }),
  });
  /** What InspectMail was asked, and what it answers besides the weeks of `summary`. */
  readonly inspected: InspectMailRequest[] = [];
  letters: InspectMailResponse['letters'] = [
    create(MailLetterSchema, {
      sender: 'Shop <shop.example>',
      subject: '合成主题',
      reason: '合成理由',
      receiveTime: timestampFromMs(NOW - 2 * HOUR),
      label: 'labels/p2',
      place: MailPlace.ARCHIVED,
    }),
    create(MailLetterSchema, { receiveTime: timestampFromMs(NOW - 500 * HOUR), label: 'labels/p4' }),
  ];
  summaryFails = false;
  inspectFails = false;
  /** GetLabelReport's rows; null: every label with 10 automatic labels and 1 uncertain mail. */
  report: LabelCount[] | null = null;
  /** The label report's decided mails of 7 days (the other totals follow the defaults). */
  reportDecidedCount = 50;
  /** GetLabelReport answers UNAVAILABLE. */
  reportFails = false;
  /** Fields of GetServiceStatus that a test sets (the rest as below; review_count counts the pending items). */
  status: Partial<ServiceStatus> = {};
  settings: Settings = create(SettingsSchema, {
    name: 'settings',
    mode: Mode.SHADOW,
    effectiveMode: Mode.SHADOW,
    classificationIntervalMinutes: 15,
    runWriteLimit: 10,
    dailyWriteLimit: 150,
    etag: 's1',
    availableModels: [
      create(ModelSchema, {
        id: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        kind: 'text',
        configured: true,
        efforts: ['low', 'medium', 'high'],
      }),
      create(ModelSchema, {
        id: 'gpt-6.1-sol',
        displayName: 'Sol 6.1',
        provider: 'codex',
        kind: 'text',
        configured: true,
        efforts: ['low', 'medium', 'high'],
      }),
      create(ModelSchema, {
        id: 'openai/gpt-6.1-sol',
        displayName: 'Sol 6.1',
        provider: 'openai',
        kind: 'text',
        configured: true,
        efforts: ['low', 'medium', 'high'],
      }),
      create(ModelSchema, {
        id: 'openai/gpt-6-astra',
        displayName: 'GPT-6 Astra',
        provider: 'openai',
        kind: 'text',
        configured: false,
        efforts: ['low', 'medium', 'high'],
      }),
    ],
  });
  settingsSaveFails = false;
  classificationPrompt = create(ClassificationPromptSchema, {
    name: 'classificationPrompt',
    baseText: '按 P1、P2、P3、P4 判断合成邮件。',
    personalRules: '合成个人规则。',
    etag: 'initial',
  });
  promptReadFails = false;
  promptSaveFails = false;
  private readonly promptUpdates = new Map<string, ClassificationPrompt>();
  initializationCompleted = true;
  initializeIncompleteRounds = 0;
  initializeFails = false;
  private readonly initializationRequests = new Map<string, InitializePrioritiesResponse>();
  unreadClassification: UnreadClassification | undefined;
  unreadStartFails = false;
  unreadCount = 529;
  statusFails = false;
  private readonly unreadStarts = new Map<string, UnreadClassification>();
  replay: ReplayEvaluation | null = null;
  replayFails = false;
  replayStartFails = false;
  replaySamples = 0;
  private readonly replayStarts = new Map<string, ReplayEvaluation>();
  private readonly transcoder: HttpTranscoder<ShapeOf<typeof MailsortUiService>, null>;

  constructor() {
    const handlers: Partial<ServiceHandlers<ShapeOf<typeof MailsortUiService>, null>> = {
      listLabels: () => Promise.resolve(create(ListLabelsResponseSchema, { labels: this.labels })),
      initializePriorities: (request) => {
        if (this.initializeFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '分级设置暂不可用');
        const previous = this.initializationRequests.get(request.requestId);
        if (previous !== undefined) return Promise.resolve(previous);
        const completed = this.initializeIncompleteRounds === 0;
        if (!completed) this.initializeIncompleteRounds -= 1;
        const removedLabelCount = this.labels.filter((item) => !/^labels\/p[1-4]$/.test(item.name)).length;
        this.labels = [label('p1', 'P1'), label('p2', 'P2'), label('p3', 'P3'), label('p4', 'P4')];
        if (!completed) this.labels[3]!.gmailState = Label_GmailState.PENDING;
        this.initializationCompleted = completed;
        const answer = create(InitializePrioritiesResponseSchema, {
          labels: completed ? this.labels : [],
          completed,
          removedLabelCount,
        });
        this.initializationRequests.set(request.requestId, answer);
        return Promise.resolve(answer);
      },
      previewUnreadClassification: () =>
        Promise.resolve(create(PreviewUnreadClassificationResponseSchema, { messageCount: this.unreadCount })),
      stopUnreadClassification: (request) => {
        const current = this.unreadClassification;
        if (current === undefined || request.etag !== current.etag)
          throw new RpcError(Code.ABORTED, 'ETAG_MISMATCH', '批次已更新');
        this.unreadClassification = create(UnreadClassificationSchema, {
          ...current,
          state: UnreadClassification_State.STOPPED,
          pendingCount: 0,
        });
        return Promise.resolve(this.unreadClassification);
      },
      startUnreadClassification: (request) => {
        if (this.unreadStartFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '未读整理暂不可用');
        const previous = this.unreadStarts.get(request.requestId);
        if (previous !== undefined) return Promise.resolve(previous);
        if (
          this.unreadClassification?.state !== UnreadClassification_State.SCANNING &&
          this.unreadClassification?.state !== UnreadClassification_State.RUNNING
        ) {
          this.unreadClassification = create(UnreadClassificationSchema, {
            name: 'unreadClassification',
            etag: request.requestId,
            state: UnreadClassification_State.SCANNING,
            startedTime: timestampFromMs(NOW),
          });
        }
        this.unreadStarts.set(request.requestId, this.unreadClassification);
        return Promise.resolve(this.unreadClassification);
      },
      listExamples: (request) => {
        const examples =
          request.label === '' ? this.examples : this.examples.filter((item) => item.label === request.label);
        const { items, next } = page(examples, request.pageSize, request.pageToken);
        return Promise.resolve(create(ListExamplesResponseSchema, { examples: items, nextPageToken: next }));
      },
      deleteExample: (request) => {
        const found = this.examples.find((item) => item.name === request.name);
        if (found === undefined) throw new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'no such example');
        this.examples = this.examples.filter((item) => item !== found);
        const owner = this.labels.find((item) => item.name === found.label);
        if (owner !== undefined) owner.exampleCount -= 1;
        return Promise.resolve(create(EmptySchema, {}));
      },
      listReviewItems: () =>
        Promise.resolve(
          create(ListReviewItemsResponseSchema, {
            reviewItems: this.reviewItems.filter((item) => item.state === ReviewItem_State.PENDING),
          }),
        ),
      resolveReviewItem: (request) =>
        Promise.resolve(this.resolve(request.name, ReviewItem_State.RESOLVED, request.label)),
      skipReviewItem: (request) => Promise.resolve(this.resolve(request.name, ReviewItem_State.SKIPPED, '')),
      listLedgerEntries: (request) => {
        const entries =
          request.label === '' ? this.ledgerEntries : this.ledgerEntries.filter((item) => item.label === request.label);
        const { items, next } = page(entries, request.pageSize, request.pageToken);
        return Promise.resolve(create(ListLedgerEntriesResponseSchema, { ledgerEntries: items, nextPageToken: next }));
      },
      undoLedgerEntry: (request) => {
        const found = this.ledgerEntries.find((item) => item.name === request.name);
        if (found === undefined || !found.undoable)
          throw new RpcError(Code.FAILED_PRECONDITION, 'NOT_UNDOABLE', 'not undoable');
        Object.assign(found, { state: LedgerEntry_State.UNDONE, undoable: false });
        return Promise.resolve(found);
      },
      // As the Worker: the range's entries (of the label when set) older than the resume token (here the entries already
      // tried), at most 20 per call, newest first; Gmail refuses those of `refused`, which stay applied.
      undoLedgerEntries: (request) => {
        const from = request.startTime === undefined ? 0 : timestampMs(request.startTime);
        const to = request.endTime === undefined ? 0 : timestampMs(request.endTime);
        const inRange = (item: LedgerEntry) =>
          item.createTime !== undefined && timestampMs(item.createTime) >= from && timestampMs(item.createTime) < to;
        const open = this.ledgerEntries.filter(
          (item) =>
            item.undoable &&
            inRange(item) &&
            (request.label === '' || item.label === request.label) &&
            !request.resumeToken.split(' ').includes(item.name),
        );
        const batch = open.slice(0, 20);
        const undone = batch.filter((item) => !this.refused.has(item.name));
        for (const item of undone) Object.assign(item, { state: LedgerEntry_State.UNDONE, undoable: false });
        const remainingCount = open.length - batch.length;
        return Promise.resolve(
          create(UndoLedgerEntriesResponseSchema, {
            undoneCount: undone.length,
            failedCount: batch.length - undone.length,
            remainingCount,
            nextResumeToken:
              remainingCount === 0 ? '' : [request.resumeToken, ...batch.map(({ name }) => name)].join(' ').trim(),
          }),
        );
      },
      summarizeMail: () => {
        if (this.summaryFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '总览读取失败');
        return Promise.resolve(this.summary);
      },
      inspectMail: (request) => {
        this.inspected.push(request);
        if (this.inspectFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '邮件读取失败');
        const { senders, series, startTime } = this.summary;
        return Promise.resolve(
          create(InspectMailResponseSchema, {
            letters: this.letters,
            totalCount: 40,
            senders: senders.filter(({ key }) => request.sender === '' || key === request.sender),
            series,
            seriesStartTime: startTime,
          }),
        );
      },
      getLabelReport: () => {
        if (this.reportFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'the store is busy');
        return Promise.resolve(
          create(LabelReportSchema, {
            name: 'labelReport',
            labels:
              this.report ??
              this.labels.map((item) => create(LabelCountSchema, { label: item.name, autoCount: 10, unsureCount: 1 })),
            decidedCount: this.reportDecidedCount,
            autoCount: 40,
            noLabelCount: 5,
            unsureCount: 5,
            shownCount: 2,
          }),
        );
      },
      getReplayEvaluation: () => {
        if (this.replayFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '回放状态暂不可用');
        if (this.replay === null) throw new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'no replay');
        return Promise.resolve(this.replay);
      },
      startReplayEvaluation: (request) => {
        if (this.replayStartFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '回放启动失败，请重试');
        const prior = this.replayStarts.get(request.requestId);
        if (prior !== undefined) return Promise.resolve(prior);
        this.replay = create(ReplayEvaluationSchema, {
          name: 'replayEvaluation',
          state: this.replaySamples === 0 ? ReplayEvaluation_State.SUCCEEDED : ReplayEvaluation_State.RUNNING,
          totalCount: this.replaySamples,
          createTime: timestampFromMs(NOW),
          ...(this.replaySamples === 0 ? { completeTime: timestampFromMs(NOW) } : {}),
        });
        this.replayStarts.set(request.requestId, this.replay);
        return Promise.resolve(this.replay);
      },
      getServiceStatus: () => {
        if (this.statusFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '状态读取失败');
        return Promise.resolve(
          Object.assign(
            create(ServiceStatusSchema, {
              name: 'serviceStatus',
              effectiveMode: this.settings.effectiveMode,
              authState: ServiceStatus_AuthState.OK,
              writeScope: false,
              lastSyncTime: timestampFromMs(NOW - 120_000),
              nextAlarmTime: timestampFromMs(NOW + 300_000),
              pendingCount: 2,
              reviewCount: this.reviewItems.filter((item) => item.state === ReviewItem_State.PENDING).length,
              prioritiesInitialized: this.initializationCompleted,
              unreadClassification: this.unreadClassification,
              decidedTodayCount: 12,
              decisionModel: 'claude-opus-5-5',
              claudeBudget: create(ClaudeBudgetSchema, {
                model: 'claude-opus-5-5',
                effort: 'medium',
                month: '2026-10',
                limitUsd: 20,
                spentUsd: 0.5234,
                inputTokens: 24000,
                outputTokens: 1200,
                lastRequestTime: timestampFromMs(NOW - 600_000),
                nextBatchTime: timestampFromMs(NOW + 3_600_000),
              }),
              recentErrorCodes: ['gmail_429'],
              build: 'test',
            }),
            this.status,
          ),
        );
      },
      getClassificationPrompt: () => {
        if (this.promptReadFails) throw new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', '提示词读取失败');
        return Promise.resolve(this.classificationPrompt);
      },
      updateClassificationPrompt: (request) => {
        const prior = this.promptUpdates.get(request.requestId);
        if (prior !== undefined) return Promise.resolve(prior);
        if (this.promptSaveFails) throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', '提示词保存失败');
        const input = request.classificationPrompt;
        if (input === undefined) throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', '缺少提示词');
        if (input.etag !== this.classificationPrompt.etag)
          throw new RpcError(Code.ABORTED, 'ETAG_MISMATCH', '提示词已改变');
        const mask = updatePaths(request.updateMask);
        const paths = mask === '*' ? [] : mask;
        const next = create(ClassificationPromptSchema, {
          ...this.classificationPrompt,
          etag: `prompt-${String(this.promptUpdates.size + 1)}`,
          updateTime: timestampFromMs(NOW),
        });
        if (paths.includes('base_text')) next.baseText = input.baseText;
        if (paths.includes('personal_rules')) next.personalRules = input.personalRules;
        this.classificationPrompt = next;
        this.promptUpdates.set(request.requestId, next);
        return Promise.resolve(next);
      },
      getSettings: () => Promise.resolve(this.settings),
      updateSettings: (request) => {
        if (this.settingsSaveFails) throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', '设置保存失败');
        if (request.settings === undefined) throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', 'settings');
        // As the Worker: only the masked fields change.
        const mask = updatePaths(request.updateMask);
        const paths = mask === '*' ? [] : mask;
        const next = Object.assign(create(SettingsSchema), this.settings, { etag: 's2' });
        if (paths.includes('mode')) next.mode = request.settings.mode;
        if (paths.includes('run_write_limit')) next.runWriteLimit = request.settings.runWriteLimit;
        if (paths.includes('classification_provider'))
          next.classificationProvider = request.settings.classificationProvider;
        if (paths.includes('classification_model')) {
          next.classificationModel = request.settings.classificationModel;
          const provider = next.availableModels.find((model) => model.id === next.classificationModel)?.provider;
          next.classificationProvider =
            provider === 'codex'
              ? ClassificationProvider.CODEX
              : provider === 'openai'
                ? ClassificationProvider.OPENAI
                : provider === 'google'
                  ? ClassificationProvider.GOOGLE
                  : ClassificationProvider.CLAUDE;
        }
        if (paths.includes('classification_effort')) next.classificationEffort = request.settings.classificationEffort;
        if (paths.includes('classification_interval_minutes'))
          next.classificationIntervalMinutes = request.settings.classificationIntervalMinutes;
        next.effectiveMode = next.mode;
        this.settings = next;
        return Promise.resolve(this.settings);
      },
    };
    const all = new Proxy(handlers, {
      get: (target, key: string) => (target as Record<string, unknown>)[key] ?? unimplemented,
    }) as ServiceHandlers<ShapeOf<typeof MailsortUiService>, null>;
    this.transcoder = new HttpTranscoder(MailsortUiService, all, {
      domain: 'sort.ziyixi.science',
      maxBodyBytes: 262144,
      authorize: () => undefined,
    });
  }

  private resolve(name: string, state: ReviewItem_State, chosen: string): ReviewItem {
    const item = this.reviewItems.find((candidate) => candidate.name === name);
    if (item === undefined) throw new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'no such item');
    if (item.state !== ReviewItem_State.PENDING)
      throw new RpcError(Code.FAILED_PRECONDITION, 'ALREADY_RESOLVED', 'resolved');
    item.state = state;
    item.resolvedLabel = chosen;
    return item;
  }

  /** Installs this server as the page's fetch. */
  install(): void {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      if (!input.startsWith('/api/')) throw new Error(`a request outside the page's API: ${input}`);
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      this.calls.push({ method: init.method ?? 'GET', path: input, headers, body });
      if (
        (init.method ?? 'GET') !== 'GET' &&
        (headers['x-csrf-token'] !== '1' || headers['content-type']?.split(';', 1)[0] !== 'application/json')
      )
        return new Response('{}', { status: 403 });
      const request = new Request(`https://sort.ziyixi.science${input}`, {
        method: init.method ?? 'GET',
        headers,
        ...(typeof init.body === 'string' ? { body: init.body } : {}),
      });
      const result = await this.transcoder.handle(request, null, 'req-1');
      return result?.response ?? new Response('{}', { status: 404 });
    });
  }
}

/** Waits until the page's pending promises settle. */
export async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
