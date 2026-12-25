/**
 * An in-memory stand-in for the Worker's owner API (proto/mailhero/ui/v2), served by the same shared transcoder the
 * Worker uses: every request the UI makes is routed, decoded strictly and answered in the wire JSON profile exactly as
 * in production, so a request the Worker would refuse (an unknown field or query parameter, a missing request_id, a
 * malformed name) fails here too. The answers come from `state`, which a test sets up with the fixtures
 * (test/fixtures.ts); `answer` overrides one method, `fail` makes one throw a google.rpc.Status, and `calls` lists every
 * decoded request in order; an error's localized copy is `服务端拒绝：<reason>`. Mutations need the fixed CSRF header the UI's transport sends.
 */
import { vi } from 'vitest';
import { create, type Message as ProtoMessage } from '@ziyixi/proto/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { HttpTranscoder, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  DeliveryPayloadSchema,
  DeliverySchema,
  type Delivery,
  type DeliveryAttempt,
  type DeliveryPayload,
} from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { EndpointSchema, type Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import {
  AnnotateMessagePageResponseSchema,
  AnnotateMessagesResponseSchema,
  CheckEndpointResponse_CheckResult,
  CheckEndpointResponseSchema,
  ListDeliveriesResponseSchema,
  ListDeliveryAttemptsResponseSchema,
  ListEndpointsResponseSchema,
  ListMessagesResponseSchema,
  MailHeroUiService,
  MessageExcerptSchema,
  PreviewRetentionPolicyResponseSchema,
  RotateEndpointCredentialResponseSchema,
  SendMessageResponseSchema,
  ResendDeliveryResponseSchema,
  SummarizeDeliveriesResponseSchema,
  SummarizeDeliveryAttemptsResponseSchema,
  SummarizeMessagesResponseSchema,
  TestEndpointResponseSchema,
  UnblockEndpointResponseSchema,
  type AnnotateMessagesResponse,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { MessageContentSchema, type Message, type MessageContent } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import {
  OverviewSchema,
  SettingsSchema,
  SetupStatusSchema,
  type Overview,
  type Settings,
  type SetupStatus,
} from '@ziyixi/proto/mailhero/ui/v2/settings_pb';

/** One decoded request: the rpc's name (`listMessages`) and its request message. */
export interface Call {
  readonly method: string;
  readonly request: Record<string, unknown>;
}

/** What the fake answers from. Lists are answered whole (a test pages with `answer`). */
export interface FakeState {
  settings: Settings;
  overview: Overview;
  setup: SetupStatus;
  messages: Message[];
  /** What the neighbours know of the messages; nobody answered when left out. */
  notes: AnnotateMessagesResponse;
  contents: Map<string, MessageContent>;
  deliveries: Delivery[];
  attempts: Map<string, DeliveryAttempt[]>;
  payloads: Map<string, DeliveryPayload>;
  endpoints: Endpoint[];
}

type Handlers = ServiceHandlers<ShapeOf<typeof MailHeroUiService>, unknown>;
type Method = keyof Handlers;
/** One rpc's answer as a test writes it: its request in, its response message (or a promise of one) out. */
type Answer<K extends Method> = (
  request: Parameters<Handlers[K]>[0],
) => Awaited<ReturnType<Handlers[K]>> | ReturnType<Handlers[K]>;
type Answers = { [K in Method]: Answer<K> };

export interface FakeServer {
  readonly state: FakeState;
  readonly calls: Call[];
  /** Overrides one rpc's answer (its request in, its response message out). */
  readonly answer: Partial<Answers>;
  /** Makes one rpc answer this error. */
  readonly fail: Partial<Record<Method, RpcError>>;
  /** The decoded requests of one rpc. */
  callsOf(method: Method): Record<string, unknown>[];
  /** The first decoded request of one rpc; a test whose UI never sent it fails here. */
  firstCallOf(method: Method): Record<string, unknown>;
}

/** A google.rpc.Status error as the Worker answers it (errors.proto). */
export function rpcError(code: Code, reason: string, metadata: Record<string, string> = {}): RpcError {
  return new RpcError(code, reason, reason, { metadata });
}

function notFound(): never {
  throw rpcError(Code.NOT_FOUND, 'NOT_FOUND');
}

/** The times by day of the browser's zone, as the Worker's summaries group them. */
function byDay(times: readonly number[]): [day: string, times: number[]][] {
  const days = new Map<string, number[]>();
  for (const at of times.toSorted((a, b) => a - b)) {
    const date = new Date(at);
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((part) => String(part).padStart(2, '0'))
      .join('-');
    days.set(day, [...(days.get(day) ?? []), at]);
  }
  return [...days];
}
const oldest = (times: readonly number[]) =>
  times.length === 0 ? {} : { startTime: timestampFromDate(new Date(Math.min(...times))) };

/** The hours a summary was asked for, with how many of the times each has; null when it was asked for the days. */
function byHour(
  times: readonly number[],
  from: Timestamp | undefined,
): { startTime: Timestamp; count: number }[] | null {
  if (from === undefined) return null;
  const start = timestampDate(from).getTime();
  const hours = new Map<number, number>();
  for (const at of times.toSorted((a, b) => a - b)) {
    const hour = start + Math.floor((at - start) / 3_600_000) * 3_600_000;
    if (hour >= start) hours.set(hour, (hours.get(hour) ?? 0) + 1);
  }
  return [...hours].map(([hour, count]) => ({ startTime: timestampFromDate(new Date(hour)), count }));
}

/** Installs a fake owner API as `fetch` (vi.stubGlobal) and answers it. */
export function installFakeServer(initial: Partial<FakeState> = {}): FakeServer {
  const state: FakeState = {
    settings: create(SettingsSchema, { name: 'settings', etag: '1' }),
    overview: create(OverviewSchema, { name: 'overview' }),
    setup: create(SetupStatusSchema, { name: 'setupStatus' }),
    messages: [],
    notes: create(AnnotateMessagesResponseSchema),
    contents: new Map(),
    deliveries: [],
    attempts: new Map(),
    payloads: new Map(),
    endpoints: [],
    ...initial,
  };
  const calls: Call[] = [];
  const answer: FakeServer['answer'] = {};
  const fail: FakeServer['fail'] = {};
  const defaults: Answers = {
    getOverview: () => state.overview,
    getSetupStatus: () => state.setup,
    getSettings: () => state.settings,
    updateSettings: (request) => {
      // Only the masked fields change, as in the Worker (the etag is compared, not stored).
      const next: Record<string, unknown> = { ...state.settings };
      for (const path of request.updateMask?.paths ?? []) {
        const field = path.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
        if (field !== 'etag') next[field] = (request.settings as unknown as Record<string, unknown>)[field];
      }
      state.settings = create(SettingsSchema, { ...next, etag: String(Number(state.settings.etag) + 1) });
      return state.settings;
    },
    previewRetentionPolicy: (request) =>
      create(PreviewRetentionPolicyResponseSchema, {
        etag: state.settings.etag,
        rawRetentionDays: request.rawRetentionDays,
        contentRetentionDays: request.contentRetentionDays,
        ledgerRetentionDays: request.ledgerRetentionDays,
        resolvedRetentionDays: request.resolvedRetentionDays,
        applyExisting: request.applyExisting,
        confirmationToken: 'synthetic-confirmation',
      }),
    listMessages: () => create(ListMessagesResponseSchema, { messages: state.messages }),
    summarizeMessages: ({ hoursStartTime }) => {
      const times = state.messages.map((item) => (item.receiveTime ? timestampDate(item.receiveTime).getTime() : 0));
      const hours = byHour(times, hoursStartTime);
      if (hours !== null)
        return create(SummarizeMessagesResponseSchema, {
          hours: hours.map(({ startTime, count }) => ({ startTime, messageCount: count })),
        });
      return create(SummarizeMessagesResponseSchema, {
        ...oldest(times),
        days: byDay(times).map(([day, at]) => ({ day, messageCount: at.length })),
      });
    },
    annotateMessages: () => state.notes,
    annotateMessagePage: () => {
      const { notes, tiersKnown, briefsKnown } = state.notes;
      return create(AnnotateMessagePageResponseSchema, { notes, tiersKnown, briefsKnown });
    },
    getMessage: (request) => state.messages.find((item) => item.name === request.name) ?? notFound(),
    updateMessage: (request) => state.messages.find((item) => item.name === request.message?.name) ?? notFound(),
    getMessageContent: (request) =>
      state.contents.get(request.name) ?? create(MessageContentSchema, { name: request.name }),
    getMessageExcerpt: (request) => {
      const message = state.messages.find((item) => item.name === request.name) ?? notFound();
      const content = state.contents.get(`${request.name}/content`);
      return create(MessageExcerptSchema, {
        name: message.name,
        subject: message.subject,
        sender: message.sender,
        recipients: content?.recipients ?? [],
        receiveTime: message.receiveTime,
        sendTime: content?.sendTime,
        text: content?.text ?? '',
        textTruncated: content?.textTruncated ?? false,
        attachmentNames: (content?.attachments ?? []).map((item) => item.filename).filter((name) => name !== ''),
        warnings: content?.warnings ?? [],
      });
    },
    sendMessage: (request) =>
      create(SendMessageResponseSchema, {
        delivery: create(DeliverySchema, {
          name: 'deliveries/sent',
          message: request.name,
          endpoint: request.endpoint,
        }),
      }),
    reparseMessage: (request) => state.messages.find((item) => item.name === request.name) ?? notFound(),
    clearMessageContent: (request) => state.messages.find((item) => item.name === request.name) ?? notFound(),
    listDeliveries: (request) => {
      const message = /^message = "([^"]+)"$/.exec(request.filter)?.[1];
      return create(ListDeliveriesResponseSchema, {
        deliveries: state.deliveries.filter((item) => message === undefined || item.message === message),
      });
    },
    summarizeDeliveries: ({ hoursStartTime }) => {
      const times = state.deliveries.map((item) => (item.createTime ? timestampDate(item.createTime).getTime() : 0));
      const hours = byHour(times, hoursStartTime);
      if (hours !== null)
        return create(SummarizeDeliveriesResponseSchema, {
          hours: hours.map(({ startTime, count }) => ({ startTime, deliveredCount: count })),
        });
      return create(SummarizeDeliveriesResponseSchema, {
        ...oldest(times),
        days: byDay(times).map(([day, at]) => ({ day, deliveredCount: at.length })),
      });
    },
    getDelivery: (request) => state.deliveries.find((item) => item.name === request.name) ?? notFound(),
    retryDelivery: (request) => state.deliveries.find((item) => item.name === request.name) ?? notFound(),
    cancelDelivery: (request) => state.deliveries.find((item) => item.name === request.name) ?? notFound(),
    resendDelivery: (request) =>
      create(ResendDeliveryResponseSchema, {
        delivery: { name: 'deliveries/resent', endpoint: request.endpoint, sourceDelivery: request.name },
      }),
    listDeliveryAttempts: (request) =>
      create(ListDeliveryAttemptsResponseSchema, { deliveryAttempts: state.attempts.get(request.parent) ?? [] }),
    getDeliveryAttempt: () => notFound(),
    getDeliveryPayload: (request) =>
      state.payloads.get(request.name) ?? create(DeliveryPayloadSchema, { name: request.name }),
    summarizeDeliveryAttempts: (request) =>
      create(SummarizeDeliveryAttemptsResponseSchema, {
        startTime: request.startTime,
        endTime: request.endTime,
        granularity: request.granularity,
        timeZone: request.timeZone || 'UTC',
      }),
    listEndpoints: () => create(ListEndpointsResponseSchema, { endpoints: state.endpoints }),
    getEndpoint: (request) => state.endpoints.find((item) => item.name === request.name) ?? notFound(),
    createEndpoint: ({ endpoint }) =>
      create(EndpointSchema, {
        displayName: endpoint?.displayName,
        uri: endpoint?.uri,
        authType: endpoint?.authType,
        ratePerMinute: endpoint?.ratePerMinute,
        timeoutSeconds: endpoint?.timeoutSeconds,
        name: 'endpoints/created',
        credentialConfigured: true,
        etag: '1',
      }),
    updateEndpoint: (request) => state.endpoints.find((item) => item.name === request.endpoint?.name) ?? notFound(),
    rotateEndpointCredential: (request) =>
      create(RotateEndpointCredentialResponseSchema, {
        endpoint: state.endpoints.find((item) => item.name === request.name) ?? notFound(),
        affectedRevisionCount: 1,
      }),
    unblockEndpoint: (request) =>
      create(UnblockEndpointResponseSchema, {
        endpoint: state.endpoints.find((item) => item.name === request.name) ?? notFound(),
      }),
    checkEndpoint: () =>
      create(CheckEndpointResponseSchema, {
        uriAllowed: true,
        dns: CheckEndpointResponse_CheckResult.NOT_CHECKED,
        tls: CheckEndpointResponse_CheckResult.NOT_CHECKED,
        consumer: CheckEndpointResponse_CheckResult.NOT_CHECKED,
      }),
    testEndpoint: (request) =>
      create(TestEndpointResponseSchema, { delivery: { name: 'deliveries/test-event', endpoint: request.name } }),
  };
  const handlers = Object.fromEntries(
    (Object.keys(defaults) as Method[]).map((method) => [
      method,
      async (request: ProtoMessage) => {
        calls.push({ method, request });
        const failure = fail[method];
        if (failure !== undefined) throw failure;
        const run = (answer[method] ?? defaults[method]) as (
          request: ProtoMessage,
        ) => ProtoMessage | Promise<ProtoMessage>;
        return await run(request);
      },
    ]),
  ) as unknown as Handlers;
  const transcoder = new HttpTranscoder(MailHeroUiService, handlers, {
    domain: 'mail-hero.ziyixi.science',
    maxBodyBytes: 64 * 1024,
    // The Worker localizes every reason in Chinese; here the copy names the reason so a test can see which one arrived.
    localize: (reason) => ({ locale: 'zh-CN', message: `服务端拒绝：${reason}` }),
    authorize: (request) => {
      if (
        request.method !== 'GET' &&
        (request.headers.get('X-CSRF-Token') !== '1' ||
          request.headers.get('Content-Type')?.split(';', 1)[0] !== 'application/json')
      )
        throw rpcError(Code.PERMISSION_DENIED, 'CSRF_FAILED');
    },
  });

  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://mail-hero.example.test');
    const result = await transcoder.handle(new Request(url, init), undefined);
    return result?.response ?? transcoder.errorResponse(rpcError(Code.NOT_FOUND, 'NOT_FOUND'));
  });
  const callsOf = (method: Method) => calls.filter((call) => call.method === method).map((call) => call.request);
  return {
    state,
    calls,
    answer,
    fail,
    callsOf,
    firstCallOf: (method) => {
      const [request] = callsOf(method);
      if (request === undefined) throw new Error(`the UI sent no ${method} request`);
      return request;
    },
  };
}
