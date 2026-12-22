/**
 * todofy.ui.v1's handlers (TodofyUiService, proto/todofy/ui/v1); owner.ts serves them behind the owner's login.
 *
 * The work runs in todofy-core: each rpc but GetIntegration is one call of TodofyCore.owner_ui (the coordinator's
 * RPC method) with the rpc's name and the decoded request in wire JSON. TodofyCore writes every answer with the wire
 * profile (core/owner-ui.ts), so an answer goes out as it came (PreEncoded), unless it is a list's page: that is
 * read leniently with the generated code, given its page token and written again by the transcoder. The gateway adds
 * only what is transport: AIP-158 page tokens (proto/ts/page-token.ts, bound to the list's other parameters;
 * TodofyCore sees and returns the cursor inside), a made-up request_id for a mutation sent without one (so it is not
 * deduplicated), Retry-After, and the mapping of each reason to its google.rpc.Code and the owner's copy. A core call
 * that fails or does not answer in time (coordinator.ts) is UNAVAILABLE; TodofyCore answers its own bugs as the reason
 * INTERNAL, and a page the generated code here cannot read is INTERNAL too.
 * GetIntegration is composed here from the gateway's own facts and TodofyCore's setup().
 */
import { asciiLowerCase } from '@ziyixi/edge-auth';
import { PreEncoded, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { decodePageToken, encodePageToken, PageTokenError, type PageParameters } from '@ziyixi/proto/page-token';
import {
  create,
  type DescMessage,
  type DescMethod,
  type JsonObject,
  type JsonValue,
  type Message,
} from '@ziyixi/proto/protobuf';
import { Code, errorDetail, RpcError, type ErrorDetail } from '@ziyixi/proto/rpc-status';
import type { ErrorReason } from '@ziyixi/proto/todofy/ui/v1/errors_pb';
import { MailEventSchema } from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import { ConfiguredSecretsSchema, IntegrationSchema } from '@ziyixi/proto/todofy/ui/v1/status_pb';
import { TodofyUiService } from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { coordinator, REPORT_MS, type CoreSetup, type UiAnswer, type UiRefusal } from './coordinator.ts';
import { csv, variable, type Env } from './env.ts';

/** ErrorInfo.domain: the API's name (TodofyUiService's default_host), whatever host serves it. */
export const API_DOMAIN = 'todofy.ziyixi.science';
/** Seconds a write waits in maintenance (the UI shows MAINTENANCE until then). */
export const MAINTENANCE_RETRY_AFTER_S = '300';

/** Todofy's own reasons, besides the common ones (errors.proto lists their codes); a new ErrorReason fails here. */
export const REASONS = {
  ETAG_MISMATCH: {
    code: Code.ABORTED,
    message: 'the event changed since its etag',
    zh: '事件已被更新，请刷新后重试',
  },
  ACTION_NOT_ALLOWED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the event does not allow this action now',
    zh: '该事件当前状态不允许此操作',
  },
  RATE_LIMITED: {
    code: Code.RESOURCE_EXHAUSTED,
    message: "the hour's report computations are used up",
    zh: '请求过于频繁，请稍后再试',
  },
  MAINTENANCE: { code: Code.UNAVAILABLE, message: 'maintenance mode: writes wait', zh: '服务维护中，请稍后再试' },
} satisfies Record<Exclude<keyof typeof ErrorReason, 'UNSPECIFIED'>, ReasonEntry>;

const ALL_REASONS = { ...COMMON_REASONS, ...REASONS };
type Reason = keyof typeof ALL_REASONS;

const isReason = (value: string): value is Reason => Object.hasOwn(ALL_REASONS, value);

export function uiError(
  reason: Reason,
  details: readonly ErrorDetail[] = [],
  headers: Readonly<Record<string, string>> = {},
): RpcError {
  const { code, message } = ALL_REASONS[reason];
  return new RpcError(code, reason, message, { details, headers });
}

type Call = OwnerCall<Env>;

/** The canonical owner, as the login compares it: the only account it lets in, whichever alias signed in. */
const ownerOf = (env: Env): string => asciiLowerCase(variable(env, 'ACCESS_OWNER'));

const PAGE_FIELDS = new Set(['page_size', 'page_token']);

/** A list's parameters a page token is bound to: every field of the request but page_size and page_token. */
function pageParameters(wire: JsonObject): PageParameters {
  const parameters: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(wire)) {
    if (
      !PAGE_FIELDS.has(name) &&
      (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    )
      parameters[name] = value;
  }
  return parameters;
}

/** A reason TodofyCore answered, with its MailEvent detail and Retry-After. */
function coreRefusal(answer: UiRefusal): RpcError {
  const reason: Reason = isReason(answer.error) ? answer.error : 'INTERNAL';
  const details =
    answer.detail === null
      ? []
      : [errorDetail(MailEventSchema, fromWire(MailEventSchema, JSON.parse(answer.detail)).message)];
  const headers: Record<string, string> =
    answer.retry_after === null ? {} : { 'retry-after': String(answer.retry_after) };
  return uiError(reason, details, headers);
}

/** Whether an rpc is an AIP-158 list, whose answer gets the page token the gateway makes from TodofyCore's cursor. */
export function isPaged(method: DescMethod): boolean {
  return method.input.fields.some((field) => field.name === 'page_token');
}

/** The handler of an rpc TodofyCore answers: one owner_ui call, with the page token and request_id handled here. */
function forwarded(method: DescMethod): (request: Message, call: Call) => Promise<Message | PreEncoded> {
  const paged = isPaged(method);
  const idempotent = method.input.fields.some((field) => field.name === 'request_id');
  // The one rpc that may wait for a model.
  const limitMs = method.name === 'RecomputeReport' ? REPORT_MS : undefined;
  return async (request, { env }) => {
    const wire: JsonObject = { ...toWire<DescMessage>(method.input, request) };
    const parameters = paged ? pageParameters(wire) : {};
    let cursor: JsonValue | null = null;
    if (paged && typeof wire['page_token'] === 'string') {
      try {
        cursor = decodePageToken(wire['page_token'], parameters);
      } catch (error) {
        if (error instanceof PageTokenError) throw uiError('BAD_REQUEST');
        throw error;
      }
      delete wire['page_token'];
    }
    // AIP-155: without an ID nothing is deduplicated; TodofyCore keys every owner action by one.
    if (idempotent && wire['request_id'] === undefined) wire['request_id'] = crypto.randomUUID();
    let answer: UiAnswer;
    try {
      answer = await coordinator(env, limitMs).owner_ui(
        ownerOf(env),
        method.name,
        JSON.stringify(wire),
        cursor === null ? null : JSON.stringify(cursor),
      );
    } catch {
      throw uiError('UNAVAILABLE');
    }
    if ('error' in answer) throw coreRefusal(answer);
    // Already the bytes toWire would write (test/owner.test.ts): the largest is a legacy text of 1.9 MB.
    if (!paged) return new PreEncoded(answer.ok);
    const message = fromWire(method.output, JSON.parse(answer.ok)).message as Message & { nextPageToken?: string };
    if (answer.next_cursor !== null)
      message.nextPageToken = encodePageToken(JSON.parse(answer.next_cursor) as JsonValue, parameters);
    return message;
  };
}

/** GetIntegration: the gateway's facts and TodofyCore's (whether each secret is set, never its value). */
async function getIntegration(_request: Message, { env }: Call): Promise<Message> {
  let core: CoreSetup;
  try {
    core = await coordinator(env).setup();
  } catch {
    throw uiError('UNAVAILABLE');
  }
  return create(IntegrationSchema, {
    name: 'integration',
    build: variable(env, 'BUILD_SHA', 'unknown'),
    publicHost: variable(env, 'PUBLIC_HOST'),
    hooksHosts: csv(env, 'TODOFY_HOOKS_HOSTS'),
    webhookPath: '/hooks/mail',
    mailSourceId: core.mail_source_id,
    accessOwner: ownerOf(env),
    configured: create(ConfiguredSecretsSchema, {
      mailWebhookToken: Boolean(variable(env, 'MAIL_WEBHOOK_TOKEN_SHA256')),
      reportBasicAuth: Boolean(variable(env, 'REPORT_BASIC_AUTH_SHA256')),
      modelRouter: core.configured['model_router'] === true,
    }),
  });
}

/** Every rpc of the API; the ones TodofyCore answers differ only by name. */
export const handlers = Object.fromEntries(
  TodofyUiService.methods.map((method) => [
    method.localName,
    method.name === 'GetIntegration' ? getIntegration : forwarded(method),
  ]),
) as unknown as ServiceHandlers<ShapeOf<typeof TodofyUiService>, Call>;
