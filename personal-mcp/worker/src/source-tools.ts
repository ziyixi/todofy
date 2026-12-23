/** Shared replies and generated-client transport for the source-owned MCP tools. */
import { ProtocolError, type CallToolResult } from '@modelcontextprotocol/server';
import { RpcStatusError, type HttpSend } from '@ziyixi/proto/http-client';

export function bindingTransport(binding: Fetcher, origin: string): HttpSend {
  return (call) =>
    binding.fetch(
      new Request(`${origin}${call.url}`, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { body: call.body, headers: { 'content-type': 'application/json' } }),
      }),
    );
}

/** A call that reads or writes only this Durable Object's own records: a refusal keeps its message. */
export async function localAnswer(
  action: () => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    const result = await action();
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(-32603, 'Could not reach the records. Retry with the same input.');
  }
}

const REASON_MESSAGES: Readonly<Record<string, string>> = {
  ETAG_MISMATCH: 'The source changed. Read its current state and review the requested change before retrying.',
  NOT_FOUND: 'The requested record is no longer available.',
  QUERY_NOT_SEARCHABLE: 'Use a searchable phrase; one Chinese, Japanese or Korean character alone is not enough.',
  SEARCH_OVER_BUDGET: 'Recall has reached its daily read budget. Search is available after the next UTC midnight.',
  MAINTENANCE: 'The source is under maintenance. Repeat the request later; keep the same request_id for a collection.',
  UNAVAILABLE:
    'The source is temporarily unavailable. Repeat the request later; keep the same request_id for a collection.',
};

/**
 * The codes Home's ops entrypoint throws instead of answering a call at all (dashboard/worker/src/ops-agent.ts, state.ts),
 * each with its own fixed message: none of Home's text reaches the model.
 */
const HOME_REFUSALS: Readonly<Record<string, string>> = {
  invalid_input:
    'Home refused an input this connection accepted, so the two read this request differently, as during a release. Repeating it unchanged fails the same way.',
  connection_not_allowed: 'Home does not take this call from this connection. Repeating it fails the same way.',
  restore_running:
    'Home is restoring a backup and answers no operations call until it ends. Read again later; repeat an owner write with the same request_id then.',
};
/** Any other failure of an operations call: Home may or may not have carried out a write. */
const OPS_UNANSWERED =
  'Home did not answer this call. Read the current state before repeating a write; repeat an owner write with the same request_id.';

const UNCONFIRMED = {
  read: 'Could not read the source. Try the same read again later.',
  collect: 'Could not confirm the Mail collection. Retry with the same request_id, etag and input.',
  write:
    'The change could not be confirmed. Read the current state. Retry only with the same input and original request_id where applicable.',
};

export async function answer(
  /** Names the code of a source that does not answer, `${source}_UNAVAILABLE`: an app or a kind of read. */
  source: string,
  action: () => Promise<Record<string, unknown>>,
  operation: 'read' | 'write' | 'collect' = 'read',
): Promise<CallToolResult> {
  const collect = operation === 'collect';
  try {
    const result = await action();
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    // Home's ops entrypoint refuses a whole call by throwing one of its codes; any other message stays out of the answer.
    const homeCode =
      source === 'OPS' && error instanceof Error && Object.hasOwn(HOME_REFUSALS, error.message)
        ? error.message
        : undefined;
    const code =
      error instanceof RpcStatusError
        ? (error.status.reason ?? error.status.status ?? `${source}_REQUEST_FAILED`)
        : collect
          ? 'MAIL_COLLECTION_UNCONFIRMED'
          : (homeCode ?? `${source}_UNAVAILABLE`);
    const sourceMessage =
      code === 'ETAG_MISMATCH' && source === 'MAIL'
        ? 'The Mail entry changed. Read mail_list again and review the requested collection before retrying.'
        : REASON_MESSAGES[code];
    const message =
      error instanceof RpcStatusError
        ? (sourceMessage ?? error.status.message)
        : source === 'OPS'
          ? ((homeCode === undefined ? undefined : HOME_REFUSALS[homeCode]) ?? OPS_UNANSWERED)
          : UNCONFIRMED[operation];
    const result = { error: { code, message } };
    return { isError: true, structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  }
}
