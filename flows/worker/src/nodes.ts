/**
 * Outbound node execution for flows: every app call goes over a bound service (limited by timeout), every model call
 * goes through @ziyixi/ai-kit, and every task description passes through inertMarkdown + link validation.
 */
import { AiError, ask } from '@ziyixi/ai-kit';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_State, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { createHttpClient, RpcStatusError, type HttpCall } from '@ziyixi/proto/http-client';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { Watch_NotifyPolicy, Watch_PauseReason, Watch_State, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { limited, within } from '@ziyixi/worker-kit/dependency';
import { cutEscaped, inertMarkdown } from '@ziyixi/worker-kit/task-input';
import { paperSummary } from '../ai/paper-summary.ts';
import { worthALook } from '../ai/worth-a-look.ts';
import type { Env } from './env.ts';
import { asText, type Fields } from './expressions.ts';
import {
  BOOKS_WAIT_MS,
  BROKEN_AFTER_FAILURES,
  MAX_CHANGE_PAGES,
  MAX_DESCRIPTION_CHARS,
  MAX_PASSAGE_CHARS,
  MAX_TITLE_CHARS,
  TASKS_WAIT_MS,
  WATCH_WAIT_MS,
} from './limits.ts';

export type NodeOutcome =
  | { readonly ok: true; readonly output: Fields; readonly uri?: string; readonly costMicros?: number }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly failure: string;
      readonly retryAt?: number;
      readonly costMicros?: number;
    };

// eslint-disable-next-line no-control-regex
const LINE_BREAKS = /[\u0000-\u001f\u007f\u2028\u2029\s]+/gu;

function oneLine(text: string, max: number): string {
  const flat = text.toWellFormed().replace(LINE_BREAKS, ' ').trim();
  const points = Array.from(flat);
  return points.length <= max
    ? flat
    : `${points
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
}

function boundSend(name: string, binding: Fetcher, waitMs: number) {
  const checked = limited(name, binding, waitMs);
  return (call: HttpCall) =>
    checked.fetch(
      new Request(`https://${name}.internal${call.url}`, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: call.body }),
      }),
    );
}

function bookState(state: Book_State): string {
  switch (state) {
    case Book_State.UPLOADING:
      return 'uploading';
    case Book_State.WAITING:
      return 'waiting';
    case Book_State.CONVERTING:
      return 'converting';
    case Book_State.READY:
      return 'ready';
    case Book_State.FAILED:
      return 'failed';
    default:
      return 'unspecified';
  }
}

function bookFields(book: Book): Fields {
  return {
    name: book.name,
    title: book.title,
    state: bookState(book.state),
    create_time: book.createTime ? timestampMs(book.createTime) : 0,
  };
}

function notifyPolicy(policy: Watch_NotifyPolicy): string {
  if (policy === Watch_NotifyPolicy.NONE) return 'none';
  if (policy === Watch_NotifyPolicy.URGENT) return 'urgent';
  return 'digest';
}

/**
 * The owner's name for a page, as a task may carry it. One that holds the page's host gives way to the watch's ID: the
 * address stays in Watch (watch/AGENTS.md). Every longer form of the address holds the host's last two labels.
 */
function pageName(watch: Watch): string {
  const host = URL.canParse(watch.uri) ? new URL(watch.uri).hostname : '';
  const site = host.split('.').slice(-2).join('.');
  if (site && !watch.displayName.toLowerCase().includes(site)) return watch.displayName;
  return `监视 ${watch.name.slice('watches/'.length)}`;
}

function watchFields(watch: Watch): Fields {
  const failureStart = watch.health?.failureStartTime ? timestampMs(watch.health.failureStartTime) : 0;
  // Paused for its failures, a watch stays so when a check the owner asked for succeeds. Its failures count anew then.
  const broken =
    (watch.health?.consecutiveFailureCount ?? 0) >= BROKEN_AFTER_FAILURES &&
    (watch.state === Watch_State.BROKEN ||
      (watch.state === Watch_State.PAUSED && watch.pauseReason === Watch_PauseReason.BROKEN_TOO_LONG));
  const problem =
    watch.state === Watch_State.PAUSED && watch.pauseReason === Watch_PauseReason.BROKEN_TOO_LONG
      ? '连续失败过久已自动暂停'
      : '网页检查连续失败';
  return {
    name: watch.name,
    display_name: pageName(watch),
    intent: watch.intent,
    has_intent: watch.intent.trim() !== '',
    notify_policy: notifyPolicy(watch.notifyPolicy),
    broken,
    failure_start_time: failureStart,
    problem,
    shadow: watch.shadowMode,
  };
}

function changeFields(change: Change): Fields {
  return {
    name: change.name,
    watch_display_name: change.watchDisplayName,
    shadow: change.shadow,
    resolve_time: change.resolveTime ? timestampMs(change.resolveTime) : 0,
    summary: change.summary,
    before_context: change.beforeContext,
    after_context: change.afterContext,
    context_available: change.contextAvailable,
    context_truncated: change.contextTruncated,
  };
}

function httpFailure(error: unknown): { retryable: boolean; failure: string } {
  if (error instanceof RpcStatusError) {
    const http = error.status.httpStatus;
    const reason = (error.status.reason ?? error.status.status ?? 'rpc_error').toLowerCase();
    return { retryable: http >= 500 || http === 429, failure: reason };
  }
  return { retryable: true, failure: 'unavailable' };
}

function nextUtcMidnight(now: number): number {
  return now - (now % 86_400_000) + 86_400_000;
}

function trustedTaskLink(link: string, runInputLink: string): string {
  if (link === runInputLink && link.startsWith('https://')) return link;
  if (link.startsWith('https://books.ziyixi.science/') || link.startsWith('https://watch.ziyixi.science/')) return link;
  throw new Error('unsafe_destination');
}

function buildDescription(raw: string, link: string): string {
  const safe = raw.trim() ? cutEscaped(inertMarkdown(raw.trim()), MAX_DESCRIPTION_CHARS) : '';
  return safe ? `${safe}\n\n${link}` : link;
}

export async function pollSource(
  env: Env,
  methodName: string,
): Promise<{ readonly ok: true; readonly items: Fields[] } | { readonly ok: false; readonly failure: string }> {
  if (!env.WATCH) return { ok: false, failure: 'watch_not_configured' };
  const client = createHttpClient(WatchUiService, boundSend('watch', env.WATCH, WATCH_WAIT_MS));
  try {
    if (methodName === 'watch.ListChanges') {
      const items: Fields[] = [];
      let pageToken = '';
      for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
        const response = await client.listChanges({ parent: 'watches/-', filter: 'state = NEW', pageToken });
        items.push(...response.changes.map(changeFields));
        pageToken = response.nextPageToken;
        if (!pageToken) break;
      }
      return { ok: true, items };
    }
    if (methodName === 'watch.ListWatches') {
      const response = await client.listWatches({});
      return { ok: true, items: response.watches.map(watchFields) };
    }
    return { ok: false, failure: 'unknown_source' };
  } catch (error) {
    return { ok: false, failure: httpFailure(error).failure };
  }
}

export interface CallArgs {
  readonly env: Env;
  readonly methodName: string;
  readonly input: Fields;
  readonly requestId: string;
  readonly runInputLink: string;
  readonly now: number;
}

export async function callMethod(args: CallArgs): Promise<NodeOutcome> {
  const { env, methodName, input, requestId, runInputLink, now } = args;
  if (methodName.startsWith('books.')) return callBooks(env, methodName, input);
  if (methodName.startsWith('watch.')) return callWatch(env, methodName, input);
  if (methodName === 'tasks.CreateInboxTask') return callTasks(env, input, requestId, runInputLink, now);
  return { ok: false, retryable: false, failure: 'unknown_method' };
}

async function callBooks(env: Env, methodName: string, input: Fields): Promise<NodeOutcome> {
  if (!env.BOOKS) return { ok: false, retryable: true, failure: 'books_not_configured' };
  const client = createHttpClient(BooksUiService, boundSend('books', env.BOOKS, BOOKS_WAIT_MS));
  try {
    if (methodName === 'books.CreateBook') {
      // Without a book_id the shelf names the book by its address, so the same link is the same book, in every run.
      const book = await client.createBook({ book: { sourceUri: asText(input['source_uri'] ?? '') } });
      const uri = book.name.startsWith('books/') ? `https://books.ziyixi.science/#book/${book.name.slice(6)}` : '';
      return { ok: true, output: bookFields(book), ...(uri ? { uri } : {}) };
    }
    if (methodName === 'books.GetBook') {
      const book = await client.getBook({ name: asText(input['name'] ?? '') });
      return { ok: true, output: bookFields(book) };
    }
    if (methodName === 'books.ListPassages') {
      const answer = await client.listPassages({ parent: asText(input['parent'] ?? ''), pageSize: 40 });
      const passages: string[] = [];
      let total = 0;
      for (const item of answer.passages) {
        if (total + item.text.length > MAX_PASSAGE_CHARS) break;
        passages.push(item.text);
        total += item.text.length;
      }
      return { ok: true, output: { passages } };
    }
    return { ok: false, retryable: false, failure: 'unknown_method' };
  } catch (error) {
    return { ok: false, ...httpFailure(error) };
  }
}

async function callWatch(env: Env, methodName: string, input: Fields): Promise<NodeOutcome> {
  if (!env.WATCH) return { ok: false, retryable: true, failure: 'watch_not_configured' };
  const client = createHttpClient(WatchUiService, boundSend('watch', env.WATCH, WATCH_WAIT_MS));
  try {
    if (methodName === 'watch.GetWatch') {
      const watch = await client.getWatch({ name: asText(input['name'] ?? '') });
      return { ok: true, output: watchFields(watch) };
    }
    if (methodName === 'watch.GetChange') {
      const change = await client.getChange({ name: asText(input['name'] ?? '') });
      return { ok: true, output: changeFields(change) };
    }
    return { ok: false, retryable: false, failure: 'unknown_method' };
  } catch (error) {
    return { ok: false, ...httpFailure(error) };
  }
}

async function callTasks(
  env: Env,
  input: Fields,
  requestId: string,
  runInputLink: string,
  now: number,
): Promise<NodeOutcome> {
  if (!env.TASKS) return { ok: false, retryable: true, failure: 'tasks_not_configured' };
  try {
    const link = trustedTaskLink(asText(input['link'] ?? ''), runInputLink);
    // Tasks shows a title as plain text, so nothing in it becomes a link and no escape would be read.
    const title = oneLine(asText(input['title'] ?? ''), MAX_TITLE_CHARS);
    const description = buildDescription(asText(input['description'] ?? ''), link);
    const created = await within(
      'tasks',
      TASKS_WAIT_MS,
      env.TASKS.createInboxTask({ request_id: requestId, title, description }),
    );
    return { ok: true, output: { name: `tasks/${created.task_id}` }, uri: link };
  } catch (error) {
    const code = error instanceof Error ? error.message : 'unavailable';
    if (code === 'daily_limit')
      return { ok: false, retryable: true, failure: 'daily_limit', retryAt: nextUtcMidnight(now) };
    if (code === 'invalid_input' || code === 'unsafe_destination')
      return { ok: false, retryable: false, failure: code };
    return { ok: false, retryable: true, failure: 'unavailable' };
  }
}

export function fallbackOutput(featureName: string): Fields {
  if (featureName === 'worth-a-look') {
    return { decision: 'unknown', reason: '暂时无法询问模型，已直接放入收件箱。' };
  }
  return { text: '暂时未能生成导读，请直接打开书架阅读。' };
}

export async function askModel(env: Env, featureName: string, input: Fields): Promise<NodeOutcome> {
  try {
    if (featureName === 'paper-summary') {
      const answer = await ask(env.MODEL_ROUTER, paperSummary, {
        vars: { title: asText(input['title'] ?? ''), text: asText(input['text'] ?? '') },
      });
      return { ok: true, output: { text: answer.output.text }, costMicros: answer.usage?.costMicros ?? 0 };
    }
    if (featureName === 'worth-a-look') {
      const answer = await ask(env.MODEL_ROUTER, worthALook, {
        vars: {
          title: asText(input['title'] ?? ''),
          intent: asText(input['intent'] ?? ''),
          before: asText(input['before'] ?? ''),
          after: asText(input['after'] ?? ''),
        },
      });
      return {
        ok: true,
        output: { decision: answer.output.decision, reason: answer.output.reason },
        costMicros: answer.usage?.costMicros ?? 0,
      };
    }
    return { ok: false, retryable: false, failure: 'unknown_feature' };
  } catch (error) {
    if (error instanceof AiError) {
      return {
        ok: false,
        retryable: error.kind === 'infrastructure' || error.kind === 'timeout',
        failure: error.code,
        costMicros: error.usage?.costMicros ?? 0,
      };
    }
    return { ok: false, retryable: true, failure: 'unavailable' };
  }
}
