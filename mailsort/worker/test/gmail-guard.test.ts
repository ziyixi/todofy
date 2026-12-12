/**
 * The safety model by construction (../../docs/design.md §2): gmail.ts's closed table. Three angles:
 *
 * 1. every operation outside the table (trash, delete, send, drafts, filters, settings, a system label, a label mailsort
 *    does not own, a label name its store does not plan, a modify without its ledger row) throws GmailRefused and never
 *    reaches fetch;
 * 2. every request GmailClient's methods make, recorded by a fake fetch, is one an independent copy of the table
 *    (fakes/table.ts) allows;
 * 3. random operations (a seeded fuzz) never pass the guard unless the independent table allows them, and never carry a
 *    forbidden label.
 */
import { describe, expect, it } from 'vitest';
import {
  checkRequest,
  GmailClient,
  GmailRefused,
  MESSAGE_FIELDS,
  type LedgerView,
  type Ownership,
} from '../src/gmail.ts';
import { allowedOperation, FORBIDDEN_LABELS } from './fakes/table.ts';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OWNED = 'Label_7';
const MESSAGE = '18c0ffee0000aaaa';
/** The store's labels: OWNED is linked and its path is 订阅; the other two are not in Gmail yet. */
const PLANNED = new Set(['Digests', 'Development', 'Home & Auto']);
const OWNED_PATH = 'Digests';

function ownership(
  rows: Record<string, LedgerView> = {},
  ownedPath = OWNED_PATH,
): Ownership & { readonly rows: Record<string, LedgerView> } {
  return {
    rows,
    ownedLabelIds: () => new Set([OWNED]),
    plannedPaths: () => new Set([...PLANNED].map((path) => (path === OWNED_PATH ? ownedPath : path))),
    plannedPath: (labelId) => (labelId === OWNED ? ownedPath : null),
    ledger: (messageId, labelId) => rows[`${messageId}:${labelId}`] ?? null,
  };
}

function refused(method: string, url: string, body?: string, own = ownership()): string {
  try {
    checkRequest({ method, url, ...(body === undefined ? {} : { body }) }, own);
  } catch (error) {
    if (error instanceof GmailRefused) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('the closed table refuses everything outside it', () => {
  const mutations: [string, string, string?][] = [
    ['POST', `${BASE}/messages/${MESSAGE}/trash`],
    ['POST', `${BASE}/messages/${MESSAGE}/untrash`],
    ['DELETE', `${BASE}/messages/${MESSAGE}`],
    ['POST', `${BASE}/messages/batchDelete`, JSON.stringify({ ids: [MESSAGE] })],
    ['POST', `${BASE}/messages/batchModify`, JSON.stringify({ ids: [MESSAGE], addLabelIds: [OWNED] })],
    ['POST', `${BASE}/messages/send`, JSON.stringify({ raw: 'x' })],
    ['POST', `${BASE}/drafts`, JSON.stringify({ message: { raw: 'x' } })],
    ['POST', `${BASE}/drafts/send`, '{}'],
    ['POST', `${BASE}/settings/filters`, JSON.stringify({ action: { addLabelIds: [OWNED] } })],
    ['PUT', `${BASE}/settings/autoForwarding`, '{}'],
    ['POST', `${BASE}/settings/forwardingAddresses`, '{}'],
    ['PUT', `${BASE}/settings/vacation`, '{}'],
    ['DELETE', `${BASE}/labels/${OWNED}`],
    ['PUT', `${BASE}/labels/${OWNED}`, JSON.stringify({ name: OWNED_PATH })],
    ['POST', `${BASE}/threads/t1/modify`, JSON.stringify({ addLabelIds: [OWNED] })],
    ['POST', `${BASE}/threads/t1/trash`],
    ['POST', `${BASE}/messages/import`, '{}'],
    ['POST', `${BASE}/messages`, '{}'],
    ['GET', `${BASE}/messages/${MESSAGE}/attachments/a1`],
    ['GET', `${BASE}/messages/${MESSAGE}?format=raw&fields=${encodeURIComponent(MESSAGE_FIELDS)}`],
    ['GET', `https://gmail.googleapis.com/gmail/v1/users/other@example.com/messages/${MESSAGE}`],
    ['GET', `https://www.googleapis.com/gmail/v1/users/me/labels`],
    ['GET', `http://gmail.googleapis.com/gmail/v1/users/me/labels`],
    ['GET', `${BASE}/labels/../messages`],
    ['GET', `${BASE}/labels%2F..%2Fmessages`],
    ['POST', 'https://oauth2.googleapis.com/token', 'grant_type=authorization_code&code=x&client_id=a&client_secret=b'],
    ['POST', 'https://oauth2.googleapis.com/revoke', 'token=x'],
  ];
  it.each(mutations)('%s %s', (method, url, body) => {
    expect(refused(method, url, body)).not.toBe('accepted');
  });

  it('refuses every system label and any label it does not own in a modify, even with a ledger row', () => {
    const own = ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'intended', archived: true } });
    const url = `${BASE}/messages/${MESSAGE}/modify`;
    for (const label of [...FORBIDDEN_LABELS, 'INBOX', 'Label_8']) {
      expect(refused('POST', url, JSON.stringify({ addLabelIds: [label] }), own)).not.toBe('accepted');
      if (label !== 'INBOX')
        expect(refused('POST', url, JSON.stringify({ addLabelIds: [OWNED], removeLabelIds: [label] }), own)).not.toBe(
          'accepted',
        );
    }
    // Marking read is removing UNREAD: never.
    expect(refused('POST', url, JSON.stringify({ removeLabelIds: ['UNREAD'] }), own)).not.toBe('accepted');
    expect(refused('POST', url, JSON.stringify({ addLabelIds: [OWNED, 'Label_8'] }), own)).toBe('modify_shape');
    expect(refused('POST', url, JSON.stringify({ addLabelIds: [OWNED], removeLabelIds: [OWNED] }), own)).not.toBe(
      'accepted',
    );
  });

  it('checks the text that is sent: a duplicate key or any non-canonical spelling is refused', () => {
    const own = ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'intended', archived: true } });
    const url = `${BASE}/messages/${MESSAGE}/modify`;
    // JSON.parse keeps the last removeLabelIds (INBOX); a server that kept the first would mark the mail read.
    const duplicate = `{"addLabelIds":["${OWNED}"],"removeLabelIds":["UNREAD"],"removeLabelIds":["INBOX"]}`;
    expect(JSON.parse(duplicate)).toEqual({ addLabelIds: [OWNED], removeLabelIds: ['INBOX'] });
    expect(refused('POST', url, duplicate, own)).toBe('body_not_canonical');
    expect(
      refused('POST', url, `{"addLabelIds":["${OWNED}"],"addLabelIds":["${OWNED}"],"removeLabelIds":["INBOX"]}`, own),
    ).toBe('body_not_canonical');
    expect(refused('POST', url, `{ "addLabelIds": ["${OWNED}"], "removeLabelIds": ["INBOX"] }`, own)).toBe(
      'body_not_canonical',
    );
    expect(refused('POST', url, `{"addLabelIds":["\\u004cabel_7"],"removeLabelIds":["INBOX"]}`, own)).toBe(
      'body_not_canonical',
    );
    expect(
      refused(
        'POST',
        `${BASE}/labels`,
        '{"name":"订阅","name":"Work","labelListVisibility":"labelShow","messageListVisibility":"show"}',
      ),
    ).toBe('body_not_canonical');
    expect(refused('PATCH', `${BASE}/labels/${OWNED}`, '{"name":"Work","name":"订阅"}')).toBe('body_not_canonical');
    // The canonical text of the same value passes, and the independent table agrees on both.
    const canonical = JSON.stringify({ addLabelIds: [OWNED], removeLabelIds: ['INBOX'] });
    expect(refused('POST', url, canonical, own)).toBe('accepted');
    const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => ({ state: 'intended', archived: true }) };
    expect(allowedOperation('POST', url, canonical, ctx)).toBe('classify');
    expect(allowedOperation('POST', url, duplicate, ctx)).toBeNull();
  });

  it('accepts a classify only for a ledger row in intended or applied whose archive flag matches', () => {
    const url = `${BASE}/messages/${MESSAGE}/modify`;
    const archive = JSON.stringify({ addLabelIds: [OWNED], removeLabelIds: ['INBOX'] });
    expect(refused('POST', url, archive)).toBe('no_intent');
    expect(
      refused('POST', url, archive, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'intended', archived: true } })),
    ).toBe('accepted');
    expect(
      refused('POST', url, archive, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'applied', archived: true } })),
    ).toBe('accepted');
    expect(
      refused('POST', url, archive, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'intended', archived: false } })),
    ).toBe('archive_mismatch');
    expect(
      refused('POST', url, archive, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'undone', archived: true } })),
    ).toBe('no_intent');
  });

  it('accepts an undo only for a row in undo_intended, restoring INBOX exactly when it archived', () => {
    const url = `${BASE}/messages/${MESSAGE}/modify`;
    const undo = JSON.stringify({ removeLabelIds: [OWNED], addLabelIds: ['INBOX'] });
    expect(
      refused('POST', url, undo, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'applied', archived: true } })),
    ).toBe('no_undo_intent');
    expect(
      refused('POST', url, undo, ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'undo_intended', archived: true } })),
    ).toBe('accepted');
    expect(
      refused(
        'POST',
        url,
        JSON.stringify({ removeLabelIds: [OWNED] }),
        ownership({ [`${MESSAGE}:${OWNED}`]: { state: 'undo_intended', archived: true } }),
      ),
    ).toBe('archive_mismatch');
  });

  it.each([false, true])(
    'requires the recorded Inbox delta for an originally archived message, archive=%s',
    (archive) => {
      const url = `${BASE}/messages/${MESSAGE}/modify`;
      let row: LedgerView = { state: 'intended', archived: archive, baseInbox: false };
      const own = ownership({ [`${MESSAGE}:${OWNED}`]: row });
      const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => row };
      const classify = JSON.stringify({ addLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])] });
      expect(refused('POST', url, classify, own)).toBe('accepted');
      expect(allowedOperation('POST', url, classify, ctx)).toBe('classify');
      const wrongClassify = JSON.stringify({ addLabelIds: [OWNED, ...(archive ? ['INBOX'] : [])] });
      expect(refused('POST', url, wrongClassify, own)).toBe('archive_mismatch');
      expect(allowedOperation('POST', url, wrongClassify, ctx)).toBeNull();

      row = { ...row, state: 'undo_intended' };
      own.rows[`${MESSAGE}:${OWNED}`] = row;
      const undo = JSON.stringify({ removeLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])] });
      expect(refused('POST', url, undo, own)).toBe('accepted');
      expect(allowedOperation('POST', url, undo, ctx)).toBe('undo');
      for (const wrongUndo of [
        JSON.stringify({ removeLabelIds: [OWNED], addLabelIds: ['INBOX'] }),
        JSON.stringify({ removeLabelIds: [OWNED, ...(archive ? ['INBOX'] : [])] }),
        JSON.stringify({ removeLabelIds: [OWNED, 'UNREAD'] }),
      ]) {
        expect(refused('POST', url, wrongUndo, own)).not.toBe('accepted');
        expect(allowedOperation('POST', url, wrongUndo, ctx)).toBeNull();
      }
    },
  );

  it('creates only exact planned single-level English names', () => {
    const create = (name: string) =>
      JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
    const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => null };
    for (const name of ['Digests', 'Development', 'Home & Auto']) {
      expect(refused('POST', `${BASE}/labels`, create(name)), name).toBe('accepted');
      expect(allowedOperation('POST', `${BASE}/labels`, create(name), ctx), name).toBe('labels_create');
    }
    // Not planned: another label of the owner's, a sibling, a segment's prefix, the legacy prefix, a system label.
    for (const name of ['Work', '出行', '开发/平台工具', '开发/CI', '汽车', '分拣', '分拣/订阅', 'INBOX', 'UNREAD']) {
      expect(refused('POST', `${BASE}/labels`, create(name)), name).toBe('labels_create');
      expect(allowedOperation('POST', `${BASE}/labels`, create(name), ctx), name).toBeNull();
    }
    // Not a path at all.
    for (const name of [
      '',
      '/',
      '订阅/',
      '/订阅',
      '开发//CI通知',
      '订阅 ',
      ' 订阅',
      '开发/ CI通知',
      'a/b/c/d',
      '订阅\u0007',
    ]) {
      expect(refused('POST', `${BASE}/labels`, create(name)), JSON.stringify(name)).toBe('labels_create');
      expect(allowedOperation('POST', `${BASE}/labels`, create(name), ctx), JSON.stringify(name)).toBeNull();
    }
    expect(refused('POST', `${BASE}/labels`, JSON.stringify({ name: '订阅', color: { textColor: '#000000' } }))).toBe(
      'body_key',
    );
    expect(
      refused(
        'POST',
        `${BASE}/labels`,
        JSON.stringify({ name: '订阅', labelListVisibility: 'labelHide', messageListVisibility: 'show' }),
      ),
    ).toBe('labels_create');
  });

  it('renames an owned label only to the path its store plans for it', () => {
    // A rename: the store holds the new path first (api.ts renameInGmail).
    const renaming = ownership({}, 'Newsletters');
    expect(refused('PATCH', `${BASE}/labels/${OWNED}`, JSON.stringify({ name: 'Newsletters' }), renaming)).toBe(
      'accepted',
    );
    expect(
      allowedOperation('PATCH', `${BASE}/labels/${OWNED}`, JSON.stringify({ name: 'Newsletters' }), {
        owned: new Set([OWNED]),
        planned: renaming.plannedPaths(),
        ledger: () => null,
      }),
    ).toBe('labels_patch');
    expect(refused('PATCH', `${BASE}/labels/${OWNED}`, JSON.stringify({ name: OWNED_PATH }))).toBe('accepted');
    // Another label's path, a parent, a name nobody planned, the legacy prefix: never.
    for (const name of ['开发/CI通知', '开发', 'Work', '分拣/订阅', '分拣', 'Inbox', '订阅 ']) {
      expect(refused('PATCH', `${BASE}/labels/${OWNED}`, JSON.stringify({ name }), renaming), name).toBe(
        'labels_patch',
      );
    }
    // Only an owned label: never the owner's, never a system one, whatever the name.
    expect(refused('PATCH', `${BASE}/labels/Label_8`, JSON.stringify({ name: OWNED_PATH }))).toBe('label_not_owned');
    expect(refused('PATCH', `${BASE}/labels/INBOX`, JSON.stringify({ name: OWNED_PATH }))).toBe('label_not_owned');
    expect(
      refused(
        'PATCH',
        `${BASE}/labels/${OWNED}`,
        JSON.stringify({ name: OWNED_PATH, labelListVisibility: 'labelShow' }),
      ),
    ).toBe('body_key');
  });

  it('lists Spam only as the bounded rescue window', () => {
    const q = encodeURIComponent('newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4');
    const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => null };
    for (const max of ['1', '25']) {
      const url = `${BASE}/messages?labelIds=SPAM&q=${q}&maxResults=${max}`;
      expect(refused('GET', url)).toBe('accepted');
      expect(allowedOperation('GET', url, '', ctx)).toBe('spam_list');
    }
    for (const query of [
      `labelIds=SPAM&q=${q}&maxResults=26`,
      `labelIds=SPAM&q=${q}&maxResults=25&pageToken=next`,
      `labelIds=SPAM&q=${encodeURIComponent('newer_than:30d -label:P1 -label:P2 -label:P3 -label:P4')}&maxResults=25`,
      `labelIds=SPAM&q=${encodeURIComponent('newer_than:2d')}&maxResults=25`,
      `labelIds=SPAM&labelIds=INBOX&q=${q}&maxResults=25`,
      `labelIds=SPAM&q=${q}&maxResults=25&includeSpamTrash=true`,
    ]) {
      expect(refused('GET', `${BASE}/messages?${query}`), query).not.toBe('accepted');
      expect(allowedOperation('GET', `${BASE}/messages?${query}`, '', ctx), query).toBeNull();
    }
  });

  it.each([false, true])(
    'takes a rescued mail out of Spam only with a row recorded in Spam, and an undo puts it back, archive=%s',
    (archive) => {
      const url = `${BASE}/messages/${MESSAGE}/modify`;
      let row: LedgerView = { state: 'intended', archived: archive, baseInbox: false, baseSpam: true };
      const own = ownership({ [`${MESSAGE}:${OWNED}`]: row });
      const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => row };
      const classify = JSON.stringify({
        addLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])],
        removeLabelIds: ['SPAM'],
      });
      expect(refused('POST', url, classify, own)).toBe('accepted');
      expect(allowedOperation('POST', url, classify, ctx)).toBe('classify');
      // Leaving the mail in Spam with its label, or a row not recorded in Spam: refused.
      const stays = JSON.stringify({ addLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])] });
      expect(refused('POST', url, stays, own)).toBe('spam_mismatch');
      expect(allowedOperation('POST', url, stays, ctx)).toBeNull();
      const plain = ownership({ [`${MESSAGE}:${OWNED}`]: { ...row, baseSpam: false } });
      expect(refused('POST', url, classify, plain)).toBe('spam_mismatch');
      expect(
        allowedOperation('POST', url, classify, { ...ctx, ledger: () => ({ ...row, baseSpam: false }) }),
      ).toBeNull();
      // Never into Spam on a classify, never out of it on an undo.
      expect(refused('POST', url, JSON.stringify({ addLabelIds: [OWNED, 'SPAM'] }), own)).not.toBe('accepted');

      row = { ...row, state: 'undo_intended' };
      own.rows[`${MESSAGE}:${OWNED}`] = row;
      const undo = JSON.stringify({ removeLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])], addLabelIds: ['SPAM'] });
      expect(refused('POST', url, undo, own)).toBe('accepted');
      expect(allowedOperation('POST', url, undo, ctx)).toBe('undo');
      const noSpam = JSON.stringify({ removeLabelIds: [OWNED, ...(archive ? [] : ['INBOX'])] });
      expect(refused('POST', url, noSpam, own)).toBe('spam_mismatch');
      expect(allowedOperation('POST', url, noSpam, ctx)).toBeNull();
      expect(refused('POST', url, JSON.stringify({ removeLabelIds: [OWNED, 'SPAM'] }), own)).not.toBe('accepted');
    },
  );

  it('reads only the fixed shapes', () => {
    expect(refused('GET', `${BASE}/profile?fields=historyId`)).toBe('accepted');
    expect(refused('GET', `${BASE}/profile`)).toBe('profile_fields');
    expect(refused('GET', `${BASE}/history?startHistoryId=10&historyTypes=messageAdded&maxResults=100`)).toBe(
      'accepted',
    );
    expect(refused('GET', `${BASE}/history?startHistoryId=10&historyTypes=messageDeleted&maxResults=100`)).toBe(
      'history_types',
    );
    expect(
      refused('GET', `${BASE}/history?startHistoryId=10&historyTypes=messageAdded&maxResults=100&labelId=SENT`),
    ).toBe('history_label');
    expect(refused('GET', `${BASE}/messages?labelIds=INBOX&q=newer_than%3A2d&maxResults=100`)).toBe('accepted');
    expect(
      refused(
        'GET',
        `${BASE}/messages?labelIds=INBOX&q=${encodeURIComponent('newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4 -in:sent')}&maxResults=100`,
      ),
    ).toBe('accepted');
    expect(refused('GET', `${BASE}/messages?labelIds=INBOX&q=from%3Abank&maxResults=100`)).toBe('list_query');
    expect(refused('GET', `${BASE}/messages?labelIds=SPAM&q=newer_than%3A2d&maxResults=100`)).toBe('spam_list');
    expect(refused('GET', `${BASE}/messages/${MESSAGE}?format=full&fields=${encodeURIComponent(MESSAGE_FIELDS)}`)).toBe(
      'accepted',
    );
    expect(refused('GET', `${BASE}/messages/${MESSAGE}?format=full`)).toBe('message_fields');
    expect(refused('GET', `${BASE}/labels`)).toBe('accepted');
  });

  it('does not allow automatic catch-up to lose its Inbox, time window, sent-mail exclusion or result cap', () => {
    const q = encodeURIComponent('newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4 -in:sent');
    for (const query of [
      `q=${q}&maxResults=100`,
      `labelIds=INBOX&q=${encodeURIComponent('newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4')}&maxResults=100`,
      `labelIds=INBOX&q=${encodeURIComponent('-label:P1 -label:P2 -label:P3 -label:P4')}&maxResults=100`,
      `labelIds=INBOX&q=${encodeURIComponent('newer_than:7d -label:P1 -label:P2 -label:P3 -label:P4')}&maxResults=100`,
      `labelIds=INBOX&q=${q}&maxResults=101`,
      `labelIds=INBOX&q=${q}&maxResults=100&includeSpamTrash=true`,
    ])
      expect(refused('GET', `${BASE}/messages?${query}`)).not.toBe('accepted');
  });

  it('allows only the bounded unread query without a search or Spam/Trash override', () => {
    const ctx = { owned: new Set([OWNED]), planned: PLANNED, ledger: () => null };
    const query = 'labelIds=UNREAD&maxResults=100';
    for (const suffix of ['', '&pageToken=next_100-A']) {
      const url = `${BASE}/messages?${query}${suffix}`;
      expect(checkRequest({ method: 'GET', url }, ownership())).toBe('unread_list');
      expect(allowedOperation('GET', url, '', ctx)).toBe('unread_list');
    }
    for (const badQuery of [
      'labelIds=UNREAD',
      'labelIds=UNREAD&maxResults=0',
      'labelIds=UNREAD&maxResults=99',
      'labelIds=UNREAD&maxResults=101',
      'labelIds=UNREAD&maxResults=0100',
      'labelIds=UNREAD&maxResults=100.0',
      `${query}&labelIds=INBOX`,
      `${query}&maxResults=100`,
      `${query}&q=is%3Aunread`,
      `${query}&includeSpamTrash=true`,
      `${query}&includeSpamTrash=false`,
      `${query}&fields=messages%2Fid`,
      `${query}&pageToken=`,
      `${query}&pageToken=a%20b`,
      `${query}&pageToken=a&pageToken=b`,
      `${query}&pageToken=${'a'.repeat(257)}`,
    ]) {
      const url = `${BASE}/messages?${badQuery}`;
      expect(refused('GET', url), badQuery).not.toBe('accepted');
      expect(allowedOperation('GET', url, '', ctx), badQuery).toBeNull();
    }
    for (const body of ['', '{}']) expect(refused('GET', `${BASE}/messages?${query}`, body)).not.toBe('accepted');
  });
});

describe('every request the client makes is in the table', () => {
  it('records each call through a fake fetch and checks it against the independent table', async () => {
    const rows: Record<string, LedgerView> = {};
    const own = ownership(rows);
    const recorded: { method: string; url: string; body: string; op: string | null }[] = [];
    const fake: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = request.method === 'GET' ? '' : await request.text();
      // The independent table's verdict with the ledger as it is when the request leaves.
      const op = allowedOperation(request.method, request.url, body, {
        owned: own.ownedLabelIds(),
        planned: own.plannedPaths(),
        ledger: (m, l) => own.ledger(m, l),
      });
      recorded.push({ method: request.method, url: request.url, body, op });
      if (request.url.startsWith('https://oauth2'))
        return Response.json({
          access_token: 't',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.modify',
        });
      if (request.url.endsWith('/profile?fields=historyId')) return Response.json({ historyId: '42' });
      if (request.url.includes('/labels') && request.method === 'POST')
        return Response.json({ id: 'Label_9', name: 'Development' });
      if (request.url.endsWith('/labels')) return Response.json({ labels: [] });
      if (request.url.includes('/messages?')) return Response.json({ messages: [{ id: MESSAGE }] });
      if (request.url.includes('/history?')) return Response.json({ historyId: '43' });
      return Response.json({ id: MESSAGE, labelIds: ['INBOX'] });
    };
    const calls: string[] = [];
    const client = new GmailClient({
      fetch: fake,
      credentials: { clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      ownership: own,
      onCall: (op) => calls.push(op),
      now: () => 0,
    });
    await client.currentHistoryId();
    await client.history('42', null, 100);
    await client.history('42', '7', 100);
    await client.recentInbox(100);
    await client.recentSpam(25);
    await client.unreadPage();
    await client.unreadPage('next_100-A');
    await client.message(MESSAGE);
    expect(await client.labelIdsOf(MESSAGE)).toEqual(['INBOX']);
    await client.labels();
    await client.createLabel('Home & Auto');
    await client.createLabel('Development');
    await client.renameLabel(OWNED, OWNED_PATH);
    // A name the store does not plan never reaches fetch.
    await expect(client.createLabel('Work')).rejects.toBeInstanceOf(GmailRefused);
    await expect(client.renameLabel(OWNED, '开发/CI通知')).rejects.toBeInstanceOf(GmailRefused);
    rows[`${MESSAGE}:${OWNED}`] = { state: 'intended', archived: true };
    await client.classify(MESSAGE, { labelId: OWNED, archived: true });
    rows[`${MESSAGE}:${OWNED}`] = { state: 'undo_intended', archived: true };
    await client.undo(MESSAGE, { labelId: OWNED, archived: true });
    // Spam rescue: the row recorded in Spam takes the mail out, and its undo puts it back.
    rows[`${MESSAGE}:${OWNED}`] = { state: 'intended', archived: true, baseInbox: false, baseSpam: true };
    await client.classify(MESSAGE, { labelId: OWNED, archived: true, baseInbox: false, baseSpam: true });
    rows[`${MESSAGE}:${OWNED}`] = { state: 'undo_intended', archived: true, baseInbox: false, baseSpam: true };
    await client.undo(MESSAGE, { labelId: OWNED, archived: true, baseInbox: false, baseSpam: true });
    // A modify without its ledger row never reaches fetch.
    rows[`${MESSAGE}:${OWNED}`] = { state: 'undone', archived: true };
    await expect(client.undo(MESSAGE, { labelId: OWNED, archived: true })).rejects.toBeInstanceOf(GmailRefused);
    await expect(client.classify(MESSAGE, { labelId: 'Label_8', archived: false })).rejects.toBeInstanceOf(
      GmailRefused,
    );
    expect(recorded.length).toBe(calls.length);
    const rescue = recorded.filter((call) => call.body.includes('"SPAM"'));
    expect(rescue.map((call) => call.op)).toEqual(['classify', 'undo']);
    for (const call of recorded) {
      expect(call.op, `${call.method} ${call.url}`).not.toBeNull();
      for (const label of FORBIDDEN_LABELS)
        if (!(label === 'SPAM' && rescue.includes(call))) expect(call.body).not.toContain(`"${label}"`);
    }
    expect(new Set(calls)).toEqual(
      new Set([
        'token',
        'profile',
        'history',
        'messages_list',
        'unread_list',
        'spam_list',
        'message_get',
        'labels_list',
        'labels_create',
        'labels_patch',
        'message_modify',
      ]),
    );
  });
});

describe('fuzz: random operations never pass the guard unless the independent table allows them', () => {
  // A small seeded generator (mulberry32), so a failure reproduces.
  function rng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

  /**
   * A random body: a modify's label lists, a label's name, the token form, or none. Now and then the same body with one
   * key written twice (a different value first): never accepted.
   */
  function randomBody(random: () => number, labels: readonly string[]): string | undefined {
    const addSize = Math.floor(random() * 3);
    const removeSize = Math.floor(random() * 3);
    const bodyKind = pick(random, ['modify', 'label', 'form', 'none']);
    const plain =
      bodyKind === 'modify'
        ? JSON.stringify({
            ...(addSize > 0 ? { addLabelIds: Array.from({ length: addSize }, () => pick(random, labels)) } : {}),
            ...(removeSize > 0
              ? { removeLabelIds: Array.from({ length: removeSize }, () => pick(random, labels)) }
              : {}),
          })
        : bodyKind === 'label'
          ? JSON.stringify({
              name: pick(random, [
                OWNED_PATH,
                '开发',
                '开发/CI通知',
                '出行',
                'Work',
                '分拣',
                '分拣/订阅',
                'a/b/c/d',
                '订阅 ',
                '',
              ]),
              labelListVisibility: 'labelShow',
              messageListVisibility: 'show',
            })
          : bodyKind === 'form'
            ? 'client_id=a&client_secret=b&refresh_token=c&grant_type=refresh_token'
            : undefined;
    return plain !== undefined && plain.startsWith('{"') && random() < 0.2
      ? `{"${pick(random, ['addLabelIds', 'removeLabelIds', 'name'])}":["UNREAD"],${plain.slice(1)}`
      : plain;
  }

  it('20,000 random requests', () => {
    const random = rng(20261006);
    const labels = [
      'INBOX',
      'UNREAD',
      'STARRED',
      'TRASH',
      'SPAM',
      'IMPORTANT',
      'CATEGORY_SOCIAL',
      OWNED,
      'Label_8',
      '',
    ];
    const states = ['intended', 'applied', 'failed', 'undo_intended', 'undone'] as const;
    let accepted = 0;
    for (let i = 0; i < 20_000; i++) {
      const method = pick(random, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
      const host = pick(random, [
        'gmail.googleapis.com',
        'gmail.googleapis.com',
        'oauth2.googleapis.com',
        'www.googleapis.com',
      ]);
      const tail = pick(random, [
        'profile',
        'history',
        'messages',
        `messages/${MESSAGE}`,
        `messages/${MESSAGE}/modify`,
        `messages/${MESSAGE}/trash`,
        'messages/batchModify',
        'messages/batchDelete',
        'messages/send',
        'drafts',
        'labels',
        `labels/${OWNED}`,
        'labels/Label_8',
        'labels/UNREAD',
        'settings/filters',
        'threads/abc/modify',
        'token',
      ]);
      const query = pick(random, [
        '',
        '?fields=historyId',
        '?startHistoryId=5&historyTypes=messageAdded&maxResults=10',
        '?labelIds=INBOX&q=newer_than%3A2d&maxResults=5',
        '?labelIds=UNREAD&maxResults=100',
        '?labelIds=UNREAD&maxResults=100&pageToken=next_100',
        '?labelIds=UNREAD&maxResults=100&includeSpamTrash=true',
        `?format=full&fields=${encodeURIComponent(MESSAGE_FIELDS)}`,
        '?format=raw',
        '?q=in%3Aspam',
        `?labelIds=SPAM&q=${encodeURIComponent('newer_than:2d -label:P1 -label:P2 -label:P3 -label:P4')}&maxResults=25`,
      ]);
      const url =
        host === 'oauth2.googleapis.com'
          ? `https://${host}/${tail}`
          : `https://${host}/gmail/v1/users/me/${tail}${query}`;
      const body = randomBody(random, labels);
      const row =
        random() < 0.7
          ? {
              state: pick(random, states),
              archived: random() < 0.5,
              baseInbox: random() < 0.5,
              ...(random() < 0.3 ? { baseSpam: true } : {}),
            }
          : null;
      const priorityDeletes = random() < 0.5 ? new Set([OWNED]) : new Set<string>();
      const own: Ownership = {
        ...ownership(),
        priorityDelete: (id) => priorityDeletes.has(id),
        ledger: (m, l) => (m === MESSAGE && l === OWNED ? row : null),
      };
      let passed = true;
      try {
        checkRequest({ method, url, ...(body === undefined ? {} : { body }) }, own);
      } catch (error) {
        expect(error).toBeInstanceOf(GmailRefused);
        passed = false;
      }
      if (!passed) continue;
      accepted++;
      const op = allowedOperation(method, url, body ?? '', {
        owned: new Set([OWNED]),
        planned: PLANNED,
        priorityDeletes,
        ledger: (m, l) => (m === MESSAGE && l === OWNED ? row : null),
      });
      expect(op, `${method} ${url} ${body ?? ''}`).not.toBeNull();
      // SPAM appears only in a rescue row's own classify (removed) or undo (restored).
      for (const label of FORBIDDEN_LABELS)
        if (label !== 'SPAM' || row?.baseSpam !== true) expect(body ?? '').not.toContain(`"${label}"`);
    }
    // The fuzz reaches the accepting branches too.
    expect(accepted).toBeGreaterThan(20);
  });
});
