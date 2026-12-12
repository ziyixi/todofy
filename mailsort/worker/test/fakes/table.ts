/**
 * An independent copy of mailsort's closed table of Google operations (../../src/gmail.ts), written from the design
 * (../../../docs/design.md §2) rather than from the code, as the oracle of the guard tests: every request the fakes
 * receive must be one of these. It knows the owned labels and the ledger only through what the test passes in.
 */

export interface TableContext {
  /** Gmail IDs of mailsort's labels: the ones it created or adopted. */
  readonly owned: ReadonlySet<string>;
  /**
   * Exact single-level English names planned by the store. Creating grouping parents is forbidden.
   */
  readonly planned: ReadonlySet<string>;
  /** The ledger row's state and archive flag for (message, Gmail label), or null. */
  readonly ledger: (
    messageId: string,
    labelId: string,
  ) => {
    state: string;
    archived: boolean;
    baseInbox?: boolean;
    replaceLabels?: readonly string[];
    baseSpam?: boolean;
  } | null;
  /** Explicit frozen owned retirement set from priority setup, never inferred from the requested label. */
  readonly priorityDeletes?: ReadonlySet<string>;
}

const MESSAGE_ID = /^[0-9a-f]{6,32}$/;

/** Independent single-level English name check. */
function okName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 40 &&
    name.trim() === name &&
    /[A-Za-z]/.test(name) &&
    /^[A-Za-z0-9 &'().,+_-]+$/.test(name)
  );
}

function okCreateName(name: unknown, planned: ReadonlySet<string>): boolean {
  return okName(name) && planned.has(name);
}

/** labels.patch: a planned path (the guard narrows it to the one planned for that label). */
function okPatchName(name: unknown, planned: ReadonlySet<string>): boolean {
  return okName(name) && planned.has(name);
}

/** A JSON object body exactly as JSON.stringify writes its parsed value (no duplicate keys, no other spelling), or null. */
function canonicalObject(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value) && JSON.stringify(value) === body
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A Gmail request as the table reads it: its method, its URL parsed and as sent, its body and its path's segments. */
interface Call {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly body: string;
  readonly path: readonly string[];
  readonly ctx: TableContext;
}

type LedgerRow = NonNullable<ReturnType<TableContext['ledger']>>;

/** Whether every query parameter of the call is one of `names`. */
function only(call: Call, ...names: string[]): boolean {
  return [...call.url.searchParams.keys()].every((name) => names.includes(name));
}

function tokenOperation(method: string, url: URL, body: string): string | null {
  const form = new URLSearchParams(body);
  return method === 'POST' &&
    url.pathname === '/token' &&
    form.get('grant_type') === 'refresh_token' &&
    [...form.keys()].length === 4
    ? 'token'
    : null;
}

function historyOperation(call: Call): string | null {
  const types = call.url.searchParams.getAll('historyTypes');
  const label = call.url.searchParams.get('labelId');
  return only(call, 'startHistoryId', 'historyTypes', 'maxResults', 'pageToken', 'labelId') &&
    types.length > 0 &&
    types.every((type) => ['messageAdded', 'labelAdded', 'labelRemoved'].includes(type)) &&
    (label === null || label === 'INBOX')
    ? 'history'
    : null;
}

/** The unread batch's listing: every unread mail, 100 a page. */
function unreadListOperation(call: Call): string | null {
  const { url } = call;
  const token = url.searchParams.get('pageToken');
  return only(call, 'labelIds', 'maxResults', 'pageToken') &&
    url.searchParams.getAll('labelIds').length === 1 &&
    url.searchParams.getAll('maxResults').length === 1 &&
    url.searchParams.getAll('pageToken').length <= 1 &&
    url.searchParams.get('maxResults') === '100' &&
    (token === null || /^[0-9A-Za-z_-]{1,256}$/.test(token)) &&
    call.body === ''
    ? 'unread_list'
    : null;
}

/** Spam rescue: the two-day Spam window without a priority, one page of at most 25. */
function spamListOperation(call: Call): string | null {
  const { url } = call;
  const max = Number(url.searchParams.get('maxResults'));
  return only(call, 'labelIds', 'q', 'maxResults') &&
    [...url.searchParams.keys()].length === 3 &&
    url.searchParams.get('q') === 'newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4' &&
    Number.isInteger(max) &&
    max >= 1 &&
    max <= 25 &&
    call.body === ''
    ? 'spam_list'
    : null;
}

function listOperation(call: Call): string | null {
  const { url } = call;
  if (url.searchParams.get('labelIds') === 'UNREAD') return unreadListOperation(call);
  if (url.searchParams.get('labelIds') === 'SPAM') return spamListOperation(call);
  return only(call, 'labelIds', 'q', 'maxResults', 'pageToken') &&
    url.searchParams.get('labelIds') === 'INBOX' &&
    ['newer_than:2d', 'newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4 -in:sent'].includes(
      url.searchParams.get('q') ?? '',
    )
    ? 'messages_list'
    : null;
}

function deleteOperation(call: Call): string | null {
  const id = call.path[1] ?? '';
  return /^Label_[0-9]{1,24}$/.test(id) &&
    call.rawUrl === `https://gmail.googleapis.com/gmail/v1/users/me/labels/${id}` &&
    call.body === '' &&
    call.ctx.priorityDeletes?.has(id) === true
    ? 'labels_delete'
    : null;
}

function createOperation(call: Call): string | null {
  const value = canonicalObject(call.body);
  if (value === null) return null;
  return okCreateName(value['name'], call.ctx.planned) &&
    value['labelListVisibility'] === 'labelShow' &&
    value['messageListVisibility'] === 'show' &&
    Object.keys(value).every((key) => ['name', 'labelListVisibility', 'messageListVisibility'].includes(key))
    ? 'labels_create'
    : null;
}

function patchOperation(call: Call): string | null {
  const value = canonicalObject(call.body);
  if (value === null) return null;
  return call.ctx.owned.has(call.path[1] ?? '') &&
    okPatchName(value['name'], call.ctx.planned) &&
    Object.keys(value).join() === 'name'
    ? 'labels_patch'
    : null;
}

/** A modify body's two label lists: arrays of distinct strings, and no other key. */
function modifyLists(body: string): { add: string[]; remove: string[] } | null {
  const value = canonicalObject(body) as { addLabelIds?: string[]; removeLabelIds?: string[] } | null;
  if (value === null) return null;
  const add = value.addLabelIds ?? [];
  const remove = value.removeLabelIds ?? [];
  if (
    !Array.isArray(add) ||
    !Array.isArray(remove) ||
    !add.every((label) => typeof label === 'string') ||
    !remove.every((label) => typeof label === 'string') ||
    new Set(add).size !== add.length ||
    new Set(remove).size !== remove.length
  )
    return null;
  if (Object.keys(value).some((key) => key !== 'addLabelIds' && key !== 'removeLabelIds')) return null;
  return { add, remove };
}

/** The priorities a modify replaces besides `chosen`: exactly the row's, each an owned user label. */
function replacementsMatch(chosen: string, labels: string[], row: LedgerRow, owned: ReadonlySet<string>): boolean {
  const replacements = row.replaceLabels ?? [];
  const actual = labels.filter((label) => label !== 'INBOX' && label !== 'SPAM');
  return (
    new Set(replacements).size === replacements.length &&
    replacements.every((label) => /^Label_[0-9]{1,24}$/.test(label) && owned.has(label) && label !== chosen) &&
    actual.length === replacements.length &&
    actual.every((label) => replacements.includes(label))
  );
}

/**
 * A modify as the ledger row says: `back` puts the mail's original Inbox (and Spam) state back with the replaced
 * priorities, `other` holds the chosen label's side.
 */
function ledgerShape(
  back: string[],
  other: string[],
  chosen: string,
  row: LedgerRow,
  owned: ReadonlySet<string>,
): boolean {
  const originalInbox = row.baseInbox ?? true;
  return (
    back.includes('INBOX') === (row.archived && originalInbox) &&
    other.includes('INBOX') === (!row.archived && !originalInbox) &&
    back.includes('SPAM') === (row.baseSpam === true) &&
    replacementsMatch(chosen, back, row, owned)
  );
}

function modifyOperation(call: Call): string | null {
  const id = call.path[1] ?? '';
  if (!MESSAGE_ID.test(id)) return null;
  const lists = modifyLists(call.body);
  if (lists === null) return null;
  const { add, remove } = lists;
  const { ctx } = call;
  const undoLabels = remove.filter((label) => label !== 'INBOX');
  if (undoLabels.length === 1 && ctx.owned.has(undoLabels[0] ?? '')) {
    const chosen = undoLabels[0] ?? '';
    const row = ctx.ledger(id, chosen);
    if (row?.state === 'undo_intended') return ledgerShape(add, remove, chosen, row, ctx.owned) ? 'undo' : null;
  }
  const classifyLabels = add.filter((label) => label !== 'INBOX');
  if (classifyLabels.length === 1 && ctx.owned.has(classifyLabels[0] ?? '')) {
    const chosen = classifyLabels[0] ?? '';
    const row = ctx.ledger(id, chosen);
    if (row !== null && ['intended', 'applied'].includes(row.state))
      return ledgerShape(remove, add, chosen, row, ctx.owned) ? 'classify' : null;
  }
  return null;
}

/** The Gmail rows by method and path, a path's second segment (an ID) written `*`; every key holds a space. */
const GMAIL_OPERATIONS: Readonly<Record<string, (call: Call) => string | null>> = {
  'GET profile': (call) =>
    call.url.searchParams.get('fields') === 'historyId' && only(call, 'fields') ? 'profile' : null,
  'GET history': historyOperation,
  'GET messages': listOperation,
  'GET messages/*': (call) =>
    MESSAGE_ID.test(call.path[1] ?? '') &&
    only(call, 'format', 'metadataHeaders', 'fields') &&
    ['full', 'metadata'].includes(call.url.searchParams.get('format') ?? '')
      ? 'message_get'
      : null,
  'GET labels': (call) => ([...call.url.searchParams.keys()].length === 0 ? 'labels_list' : null),
  'DELETE labels/*': deleteOperation,
  'POST labels': createOperation,
  'PATCH labels/*': patchOperation,
  'POST messages/*/modify': modifyOperation,
};

/** The operation name, or null when the request is not in the table. */
export function allowedOperation(method: string, rawUrl: string, body: string, ctx: TableContext): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.host === 'oauth2.googleapis.com') return tokenOperation(method, url, body);
  if (url.host !== 'gmail.googleapis.com' || !url.pathname.startsWith('/gmail/v1/users/me/')) return null;
  const path = url.pathname.slice('/gmail/v1/users/me/'.length).split('/');
  const operation = GMAIL_OPERATIONS[`${method} ${path.map((part, index) => (index === 1 ? '*' : part)).join('/')}`];
  return operation === undefined ? null : operation({ method, url, rawUrl, body, path, ctx });
}

/**
 * Labels Gmail owns or that carry meaning beyond mailsort's: never in any modify mailsort sends, except SPAM in the
 * spam rescue's own shapes (removed by a classify, restored by an undo, of a row recorded in Spam).
 */
export const FORBIDDEN_LABELS = [
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'SPAM',
  'TRASH',
  'SENT',
  'DRAFT',
  'CHAT',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_SOCIAL',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
  'CATEGORY_PERSONAL',
];
