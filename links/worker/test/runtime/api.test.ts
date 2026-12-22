/**
 * The owner API (LinksUiService, src/api.ts and store.ts) in workerd with real D1: create, get, list with filters and
 * page tokens, update with masks and etags, soft delete with undelete and the lazy purge, revisions and rollback,
 * request_id replays, import and export, the store's bound, and the transport's edges (CSRF, Status errors).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LinkContent } from '../../src/model.ts';
import * as store from '../../src/store.ts';
import { createLink, op, reasonOf, startHarness, type Harness, type WireLink } from './harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.dispose();
});
beforeEach(async () => {
  await h.reset();
});

interface ListAnswer {
  links?: WireLink[];
  next_page_token?: string;
}

const keys = (answer: ListAnswer) => (answer.links ?? []).map((link) => link.name);

describe('create and get', () => {
  it('stores the key in lower case with the defaults, as revision 1', async () => {
    const created = await createLink(h, 'GitHub', { target: 'https://github.com', tags: ['Dev', 'git'] });
    expect(created).toMatchObject({
      name: 'links/github',
      target: 'https://github.com/',
      path_mode: 'exact',
      visibility: 'private',
      tags: ['dev', 'git'],
      revision_id: '1',
    });
    expect(created.etag).toMatch(/^[0-9a-f]{16}$/);
    const got = await h.get<WireLink>('/_/api/v1/links/GITHUB');
    expect(got.status).toBe(200);
    expect(got.body).toEqual(created);
    expect(await h.sql('SELECT key, revision FROM link_revisions')).toEqual([{ key: 'github', revision: 1 }]);
  });

  it('refuses invalid and reserved keys, bad targets and bad values', async () => {
    const create = (key: string, link: unknown) =>
      h.mutate('POST', `/_/api/v1/links?link_id=${encodeURIComponent(key)}`, link);
    expect(reasonOf((await create('-x', { target: 'https://a.example/' })).body)).toBe('INVALID_KEY');
    expect(reasonOf((await create('api', { target: 'https://a.example/' })).body)).toBe('RESERVED_KEY');
    expect(reasonOf((await create('ok', { target: 'http://a.example/' })).body)).toBe('INVALID_TARGET');
    expect(reasonOf((await create('ok', { target: 'https://s.example.com/x' })).body)).toBe('INVALID_TARGET');
    expect(reasonOf((await create('ok', { target: 'https://a.example/', path_mode: 'template' })).body)).toBe(
      'INVALID_TARGET',
    );
    expect(reasonOf((await create('ok', { target: 'https://a.example/', tags: ['bad tag'] })).body)).toBe(
      'BAD_REQUEST',
    );
    expect(reasonOf((await create('ok', { target: 'https://a.example/', description: 'x'.repeat(501) })).body)).toBe(
      'BAD_REQUEST',
    );
    expect(reasonOf((await create('ok', { target: 'https://a.example/', colour: 'red' })).body)).toBe('BAD_REQUEST');
    expect(reasonOf((await create('ok', {})).body)).toBe('BAD_REQUEST');
    expect(await h.sql('SELECT key FROM links')).toEqual([]);
  });

  it('answers LINK_EXISTS with the link that holds the key, live or deleted', async () => {
    const first = await createLink(h, 'a', { target: 'https://a.example/' });
    const again = await h.mutate('POST', '/_/api/v1/links?link_id=A', { target: 'https://b.example/' });
    expect(again.status).toBe(409);
    expect(reasonOf(again.body)).toBe('LINK_EXISTS');
    expect(JSON.stringify(again.body)).toContain('"type.googleapis.com/links.ui.v1.Link"');
    await h.mutate('DELETE', `/_/api/v1/links/a?etag=${first.etag ?? ''}`);
    const deleted = await h.mutate('POST', '/_/api/v1/links?link_id=a', { target: 'https://b.example/' });
    expect(reasonOf(deleted.body)).toBe('LINK_EXISTS');
    expect(JSON.stringify(deleted.body)).toContain('"delete_time"');
  });

  it('answers NOT_FOUND for a key no link holds', async () => {
    expect(reasonOf((await h.get('/_/api/v1/links/nope')).body)).toBe('NOT_FOUND');
    expect(reasonOf((await h.get('/_/api/v1/links/api')).body)).toBe('NOT_FOUND');
    expect(reasonOf((await h.get('/_/api/v1/links/a_b')).body)).toBe('INVALID_KEY');
  });
});

describe('list', () => {
  it('pages in key order with tokens bound to the filter, and filters by literals', async () => {
    for (const key of ['c', 'a', 'b', 'd'])
      await createLink(h, key, {
        target: `https://${key}.example/`,
        description: key === 'b' ? 'The Docs' : '',
        tags: key === 'd' ? ['docs'] : [],
      });
    const first = await h.get<ListAnswer>('/_/api/v1/links?page_size=2');
    expect(keys(first.body)).toEqual(['links/a', 'links/b']);
    const token = first.body.next_page_token ?? '';
    expect(token).not.toBe('');
    const second = await h.get<ListAnswer>(`/_/api/v1/links?page_size=2&page_token=${token}`);
    expect(keys(second.body)).toEqual(['links/c', 'links/d']);
    expect(second.body.next_page_token).toBeUndefined();
    expect(reasonOf((await h.get(`/_/api/v1/links?page_token=${token}&filter=docs`)).body)).toBe('BAD_REQUEST');
    expect(keys((await h.get<ListAnswer>(`/_/api/v1/links?filter=${encodeURIComponent('DOCS')}`)).body)).toEqual([
      'links/b',
      'links/d',
    ]);
    expect(keys((await h.get<ListAnswer>(`/_/api/v1/links?filter=${encodeURIComponent('"c.example"')}`)).body)).toEqual(
      ['links/c'],
    );
    expect(reasonOf((await h.get(`/_/api/v1/links?filter=${encodeURIComponent('a OR b')}`)).body)).toBe('BAD_REQUEST');
    expect(reasonOf((await h.get('/_/api/v1/links?page_size=-1')).body)).toBe('BAD_REQUEST');
  });

  it('matches each tag on its own, never the JSON text the tags are stored in', async () => {
    await createLink(h, 'none', { target: 'https://none.example/' });
    await createLink(h, 'two', { target: 'https://two.example/', tags: ['ab', 'cd'] });
    const listed = async (filter: string) =>
      keys((await h.get<ListAnswer>(`/_/api/v1/links?filter=${encodeURIComponent(filter)}`)).body);
    expect(await listed('b')).toEqual(['links/two']);
    expect(await listed('"cd" AB')).toEqual(['links/two']);
    // The stored text is ["ab","cd"]: its brackets, quotes and commas, or a span across two tags, are no tag.
    for (const filter of ['"["', '","', '"\\""', '"ab\\",\\"cd"']) expect(await listed(filter), filter).toEqual([]);
  });

  it('lists deleted links only with show_deleted, and purges them once due', async () => {
    const link = await createLink(h, 'a', { target: 'https://a.example/' });
    await createLink(h, 'b', { target: 'https://b.example/' });
    const deleted = await h.mutate<WireLink>('DELETE', `/_/api/v1/links/a?etag=${link.etag ?? ''}`);
    expect(deleted.body.delete_time).toBeDefined();
    expect(Date.parse(deleted.body.purge_time ?? '') - Date.parse(deleted.body.delete_time ?? '')).toBe(
      30 * 86_400_000,
    );
    expect(keys((await h.get<ListAnswer>('/_/api/v1/links')).body)).toEqual(['links/b']);
    expect(keys((await h.get<ListAnswer>('/_/api/v1/links?show_deleted=true')).body)).toEqual(['links/a', 'links/b']);
    // Thirty days later (the purge time moved into the past): the next list purges it and its revisions.
    await h.sql('UPDATE links SET purge_time = ? WHERE key = ?', Date.now() - 1, 'a');
    expect(reasonOf((await h.get('/_/api/v1/links/a')).body)).toBe('NOT_FOUND');
    expect(keys((await h.get<ListAnswer>('/_/api/v1/links?show_deleted=true')).body)).toEqual(['links/b']);
    expect(await h.sql('SELECT key FROM links')).toEqual([{ key: 'b' }]);
    expect(await h.sql('SELECT key FROM link_revisions')).toEqual([{ key: 'b' }]);
    // The key is free again.
    await createLink(h, 'a', { target: 'https://a2.example/' });
  });
});

describe('update', () => {
  it('replaces the masked fields only, as a new revision, and checks the etag', async () => {
    const link = await createLink(h, 'a', { target: 'https://a.example/', description: 'one', visibility: 'public' });
    const updated = await h.mutate<WireLink>('PATCH', '/_/api/v1/links/a?update_mask=description', {
      description: 'two',
      target: 'https://ignored.example/',
    });
    expect(updated.body).toMatchObject({
      target: 'https://a.example/',
      description: 'two',
      visibility: 'public',
      revision_id: '2',
    });
    expect(updated.body.etag).not.toBe(link.etag);
    const stale = await h.mutate('PATCH', '/_/api/v1/links/a', { target: 'https://b.example/', etag: link.etag });
    expect(stale.status).toBe(409);
    expect(reasonOf(stale.body)).toBe('ETAG_MISMATCH');
    expect(JSON.stringify(stale.body)).toContain('"description":"two"');
    // A full replacement with the current etag: unset fields go back to their defaults.
    const full = await h.mutate<WireLink>('PATCH', '/_/api/v1/links/a', {
      target: 'https://b.example/',
      etag: updated.body.etag,
    });
    expect(full.body).toMatchObject({ target: 'https://b.example/', visibility: 'private', revision_id: '3' });
    expect(full.body.description).toBeUndefined();
  });

  it('writes nothing when nothing changes, and checks the target against the new mode', async () => {
    const link = await createLink(h, 'a', { target: 'https://a.example/' });
    const same = await h.mutate<WireLink>('PATCH', '/_/api/v1/links/a?update_mask=target', {
      target: 'https://a.example',
    });
    expect(same.body.etag).toBe(link.etag);
    expect(same.body.revision_id).toBe('1');
    expect(
      reasonOf((await h.mutate('PATCH', '/_/api/v1/links/a?update_mask=path_mode', { path_mode: 'template' })).body),
    ).toBe('INVALID_TARGET');
    expect(reasonOf((await h.mutate('PATCH', '/_/api/v1/links/a?update_mask=colour', {})).body)).toBe('BAD_REQUEST');
    expect(reasonOf((await h.mutate('PATCH', '/_/api/v1/links/nope', { target: 'https://a.example/' })).body)).toBe(
      'NOT_FOUND',
    );
  });

  it('refuses to change a deleted link', async () => {
    const link = await createLink(h, 'a', { target: 'https://a.example/' });
    await h.mutate('DELETE', `/_/api/v1/links/a?etag=${link.etag ?? ''}`);
    const patched = await h.mutate('PATCH', '/_/api/v1/links/a', { target: 'https://b.example/' });
    expect([patched.status, reasonOf(patched.body)]).toEqual([400, 'LINK_DELETED']);
    // AIP-164: deleting a deleted resource is NOT_FOUND (no allow_missing); the deleted link comes as a detail.
    const again = await h.mutate('DELETE', '/_/api/v1/links/a');
    expect([again.status, reasonOf(again.body)]).toEqual([404, 'NOT_FOUND']);
    expect(JSON.stringify(again.body)).toContain('"delete_time"');
    const rolled = await h.mutate('POST', '/_/api/v1/links/a:rollback', { revision_id: '1' });
    expect([rolled.status, reasonOf(rolled.body)]).toEqual([400, 'LINK_DELETED']);
  });
});

describe('delete, undelete, revisions and rollback (the launcher undo)', () => {
  it('undoes a delete with UndeleteLink', async () => {
    const link = await createLink(h, 'a', { target: 'https://a.example/', visibility: 'public' });
    expect(reasonOf((await h.mutate('DELETE', '/_/api/v1/links/a?etag=0000000000000000')).body)).toBe('ETAG_MISMATCH');
    const deleted = await h.mutate<WireLink>('DELETE', `/_/api/v1/links/a?etag=${link.etag ?? ''}`);
    expect((await h.fetch('/a')).headers.get('location')).toBe('/_/k/a');
    expect(reasonOf((await h.mutate('POST', '/_/api/v1/links/b:undelete', {})).body)).toBe('NOT_FOUND');
    const restored = await h.mutate<WireLink>('POST', '/_/api/v1/links/a:undelete', { etag: deleted.body.etag });
    expect(restored.status).toBe(200);
    expect(restored.body.delete_time).toBeUndefined();
    expect(restored.body.revision_id).toBe('1');
    expect((await h.fetch('/a')).headers.get('location')).toBe('https://a.example/');
    // AIP-164: undeleting a resource that is not deleted is ALREADY_EXISTS (409).
    const live = await h.mutate('POST', '/_/api/v1/links/a:undelete', {});
    expect([live.status, reasonOf(live.body)]).toEqual([409, 'NOT_DELETED']);
    expect(JSON.stringify(live.body)).toContain('"type.googleapis.com/links.ui.v1.Link"');
  });

  it('rolls back only over the etag it was sent: an undo never reverts a later edit (AIP-154)', async () => {
    const created = await createLink(h, 'a', { target: 'https://example.com/1' });
    const mine = await h.mutate<WireLink>('PATCH', '/_/api/v1/links/a?update_mask=target', {
      target: 'https://example.com/2',
      etag: created.etag,
    });
    // Another tab edits after this one, before this one's undo.
    const theirs = await h.mutate<WireLink>('PATCH', '/_/api/v1/links/a?update_mask=target', {
      target: 'https://example.com/3',
    });
    const before = await h.snapshot();
    const undo = await h.mutate('POST', '/_/api/v1/links/a:rollback', {
      revision_id: created.revision_id,
      etag: mine.body.etag,
      request_id: op(),
    });
    expect([undo.status, reasonOf(undo.body)]).toEqual([409, 'ETAG_MISMATCH']);
    expect(JSON.stringify(undo.body)).toContain(theirs.body.etag ?? 'no etag');
    expect(await h.snapshot()).toBe(before);
    // With the current etag the rollback applies.
    const applied = await h.mutate<WireLink>('POST', '/_/api/v1/links/a:rollback', {
      revision_id: created.revision_id,
      etag: theirs.body.etag,
    });
    expect(applied.body).toMatchObject({ target: 'https://example.com/1', revision_id: '4' });
  });

  it('keeps the last 20 revisions newest first and rolls back to one as a new revision', async () => {
    await createLink(h, 'a', { target: 'https://example.com/0' });
    for (let n = 1; n <= 22; n += 1)
      await h.mutate('PATCH', '/_/api/v1/links/a?update_mask=target', { target: `https://example.com/${String(n)}` });
    const page = await h.get<ListAnswer & { links: WireLink[] }>('/_/api/v1/links/a:listRevisions?page_size=5');
    expect(page.body.links.map((link) => [link.revision_id, link.target])).toEqual([
      ['23', 'https://example.com/22'],
      ['22', 'https://example.com/21'],
      ['21', 'https://example.com/20'],
      ['20', 'https://example.com/19'],
      ['19', 'https://example.com/18'],
    ]);
    const rest = await h.get<ListAnswer & { links: WireLink[] }>(
      `/_/api/v1/links/a:listRevisions?page_token=${page.body.next_page_token ?? ''}`,
    );
    expect(rest.body.links.map((link) => link.revision_id)).toEqual(
      Array.from({ length: 15 }, (_, i) => String(18 - i)),
    );
    expect(rest.body.next_page_token).toBeUndefined();
    expect(reasonOf((await h.mutate('POST', '/_/api/v1/links/a:rollback', { revision_id: '3' })).body)).toBe(
      'REVISION_NOT_FOUND',
    );
    expect(reasonOf((await h.mutate('POST', '/_/api/v1/links/a:rollback', { revision_id: 'x' })).body)).toBe(
      'REVISION_NOT_FOUND',
    );
    const rolled = await h.mutate<WireLink>('POST', '/_/api/v1/links/a:rollback', { revision_id: '22' });
    expect(rolled.body).toMatchObject({ target: 'https://example.com/21', revision_id: '24' });
    expect((await h.sql<{ n: number }>("SELECT COUNT(*) AS n FROM link_revisions WHERE key = 'a'"))[0]?.n).toBe(20);
  });
});

describe('request IDs (AIP-155)', () => {
  it('answer a repeated mutation with its first response and change nothing', async () => {
    const id = op();
    const first = await h.mutate<WireLink>('POST', `/_/api/v1/links?link_id=a&request_id=${id}`, {
      target: 'https://a.example/',
    });
    const before = await h.snapshot();
    const again = await h.mutate<WireLink>('POST', `/_/api/v1/links?link_id=a&request_id=${id}`, {
      target: 'https://a.example/',
    });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await h.snapshot()).toBe(before);
    const deleteId = op();
    const deleted = await h.mutate<WireLink>('DELETE', `/_/api/v1/links/a?request_id=${deleteId}`);
    const repeated = await h.mutate<WireLink>('DELETE', `/_/api/v1/links/a?request_id=${deleteId}`);
    expect(repeated.body).toEqual(deleted.body);
    expect(
      reasonOf(
        (await h.mutate('POST', '/_/api/v1/links?link_id=b&request_id=not-a-uuid', { target: 'https://a.example/' }))
          .body,
      ),
    ).toBe('BAD_REQUEST');
  });

  it('refuse an ID reused for another rpc or another link, and apply nothing', async () => {
    const id = op();
    const created = await h.mutate<WireLink>('POST', `/_/api/v1/links?link_id=aa&request_id=${id}`, {
      target: 'https://a.example/',
    });
    expect(created.status).toBe(200);
    const other = await createLink(h, 'bb', { target: 'https://b.example/' });
    const before = await h.snapshot();
    const reused = [
      // Another resource with the same rpc, the same resource with another rpc, and an rpc without a resource.
      await h.mutate('POST', `/_/api/v1/links?link_id=cc&request_id=${id}`, { target: 'https://c.example/' }),
      await h.mutate('DELETE', `/_/api/v1/links/bb?request_id=${id}`),
      await h.mutate('DELETE', `/_/api/v1/links/aa?request_id=${id}`),
      await h.mutate('PATCH', `/_/api/v1/links/aa?request_id=${id}`, { target: 'https://z.example/' }),
      await h.mutate('POST', '/_/api/v1/links/aa:rollback', { revision_id: '1', request_id: id }),
      await h.mutate('POST', '/_/api/v1/links:import', {
        content: '{"name":"links/dd","target":"https://d.example/"}',
        request_id: id,
      }),
    ];
    for (const answer of reused) expect([answer.status, reasonOf(answer.body)]).toEqual([400, 'BAD_REQUEST']);
    expect(JSON.stringify(reused[1]?.body)).toContain('request_id was used for another request');
    expect(await h.snapshot()).toBe(before);
    expect((await h.get<WireLink>('/_/api/v1/links/bb')).body).toEqual(other);
    // The same request again is still answered with its first response.
    const again = await h.mutate<WireLink>('POST', `/_/api/v1/links?link_id=aa&request_id=${id}`, {
      target: 'https://a.example/',
    });
    expect(again.body).toEqual(created.body);
    // An import's ID likewise names only that import.
    const importId = op();
    const imported = await h.mutate('POST', '/_/api/v1/links:import', {
      content: '{"name":"links/ee","target":"https://e.example/"}',
      request_id: importId,
    });
    expect(imported.body).toEqual({ created_count: 1 });
    const misused = await h.mutate('POST', `/_/api/v1/links?link_id=ff&request_id=${importId}`, {
      target: 'https://f.example/',
    });
    expect([misused.status, reasonOf(misused.body)]).toEqual([400, 'BAD_REQUEST']);
    expect((await h.get('/_/api/v1/links/ff')).status).toBe(404);
  });

  it('are forgotten after a day, by the next write', async () => {
    const id = op();
    await h.mutate('POST', `/_/api/v1/links?link_id=a&request_id=${id}`, { target: 'https://a.example/' });
    await h.sql('UPDATE request_log SET create_time = ?', Date.now() - 86_400_001);
    await createLink(h, 'b', { target: 'https://b.example/' });
    expect(await h.sql('SELECT request_id FROM request_log')).toHaveLength(1);
  });
});

/**
 * `db` with `race` run just before its `n`-th batch (from 1): a concurrent request that lands between a mutation's
 * read and its write, at the one point D1 lets one in.
 */
function racing(db: D1Database, n: number, race: () => Promise<unknown>): D1Database {
  let batches = 0;
  return new Proxy(db, {
    get(target, property) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          if (batches === n) await race();
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe('import and export', () => {
  it('counts only the writes that landed when a concurrent create or edit wins a key, and logs that answer', async () => {
    await createLink(h, 'edited', { target: 'https://edited.example/' });
    const content = (target: string): LinkContent => ({
      target,
      path_mode: 'exact',
      visibility: 'private',
      description: '',
      tags: '[]',
      expire_time: null,
    });
    const items: store.ImportItem[] = [
      { line: 1, key: 'fresh', content: content('https://fresh.example/') },
      { line: 2, key: 'stolen', content: content('https://import.example/stolen') },
      { line: 3, key: 'edited', content: content('https://import.example/edited') },
    ];
    // Between the import's read and its write: another tab creates `stolen` and edits `edited`.
    const db = racing(h.db, 2, async () => {
      await createLink(h, 'stolen', { target: 'https://other.example/' });
      await h.mutate('PATCH', '/_/api/v1/links/edited?update_mask=description', { description: 'theirs' });
    });
    const requestId = op();
    const respond = (result: store.ImportResult) => JSON.stringify(result);
    const outcome = await store.importLinks({ db, now: Date.now(), requestId }, items, true, respond);
    const expected: store.ImportResult = {
      created: 1,
      replaced: 0,
      problems: [
        { line: 2, reason: 'LINK_EXISTS' },
        { line: 3, reason: 'LINK_EXISTS' },
      ],
    };
    expect(outcome).toEqual({ kind: 'ok', value: expected });
    // The other writes stand, and the request ID replays the recounted answer.
    expect((await h.get<WireLink>('/_/api/v1/links/stolen')).body.target).toBe('https://other.example/');
    expect((await h.get<WireLink>('/_/api/v1/links/edited')).body).toMatchObject({
      target: 'https://edited.example/',
      description: 'theirs',
    });
    expect(await h.sql('SELECT method, name, response FROM request_log WHERE request_id = ?', requestId)).toEqual([
      { method: 'ImportLinks', name: '', response: respond(expected) },
    ]);
    expect(await store.importLinks({ db: h.db, now: Date.now(), requestId }, items, true, respond)).toEqual({
      kind: 'replay',
      response: respond(expected),
    });
  });

  it('logs the planned answer within the batch when every write lands', async () => {
    const requestId = op();
    const imported = await h.mutate('POST', '/_/api/v1/links:import', {
      content: '{"name":"links/a","target":"https://a.example/"}',
      request_id: requestId,
    });
    expect(imported.body).toEqual({ created_count: 1 });
    expect(
      await h.sql<{ response: string }>('SELECT response FROM request_log WHERE request_id = ?', requestId),
    ).toEqual([{ response: '{"created_count":1}' }]);
  });

  it('round-trips every live link as JSON Lines', async () => {
    await createLink(h, 'a', {
      target: 'https://a.example/',
      visibility: 'public',
      tags: ['x'],
      expire_time: '2030-01-01T00:00:00Z',
    });
    await createLink(h, 'b', { target: 'https://b.example/{path}', path_mode: 'template', description: 'B' });
    const gone = await createLink(h, 'c', { target: 'https://c.example/' });
    await h.mutate('DELETE', `/_/api/v1/links/c?etag=${gone.etag ?? ''}`);
    const exported = await h.get<{ lines: string[] }>('/_/api/v1/links:export');
    expect(exported.body.lines).toHaveLength(2);
    // Pages, as the launcher reads them for a large store.
    const first = await h.get<{ lines: string[]; next_page_token: string }>('/_/api/v1/links:export?page_size=1');
    expect(first.body.lines).toHaveLength(1);
    const second = await h.get<{ lines: string[]; next_page_token?: string }>(
      `/_/api/v1/links:export?page_size=1&page_token=${first.body.next_page_token}`,
    );
    expect(second.body.next_page_token).toBeUndefined();
    expect([...first.body.lines, ...second.body.lines]).toEqual(exported.body.lines);
    const content = exported.body.lines.map((line) => `${line}\n`).join('');
    const lines = exported.body.lines.map((line) => JSON.parse(line) as WireLink);
    expect(lines.map((link) => link.name)).toEqual(['links/a', 'links/b']);
    await h.reset();
    const imported = await h.mutate<{ created_count?: number; skipped_count?: number }>(
      'POST',
      '/_/api/v1/links:import',
      { content, request_id: op() },
    );
    expect(imported.body).toEqual({ created_count: 2 });
    const again = await h.get<{ lines: string[] }>('/_/api/v1/links:export');
    const strip = (all: string[]) =>
      all.map((line) => {
        const { target, path_mode, visibility, description, tags, expire_time, name } = JSON.parse(line) as WireLink;
        return { name, target, path_mode, visibility, description, tags, expire_time };
      });
    expect(strip(again.body.lines)).toEqual(strip(exported.body.lines));
  });

  it('reports each skipped line, replaces only with overwrite, and refuses oversized requests', async () => {
    await createLink(h, 'live', { target: 'https://live.example/' });
    const gone = await createLink(h, 'gone', { target: 'https://gone.example/' });
    await h.mutate('DELETE', `/_/api/v1/links/gone?etag=${gone.etag ?? ''}`);
    const content = [
      '{"name":"links/new","target":"https://new.example/"}',
      '',
      'not json',
      '{"name":"links/live","target":"https://live2.example/"}',
      '{"name":"links/gone","target":"https://x.example/"}',
      '{"name":"links/bad_key","target":"https://x.example/"}',
      '{"name":"links/api","target":"https://x.example/"}',
      '{"name":"links/new","target":"https://dup.example/"}',
      '{"name":"links/http","target":"http://x.example/"}',
      '{"name":"links/odd","target":"https://x.example/","colour":"red"}',
    ].join('\n');
    const answer = await h.mutate<{
      created_count?: number;
      replaced_count?: number;
      skipped_count: number;
      problems: { line_number: number; reason: string }[];
    }>('POST', '/_/api/v1/links:import', { content });
    expect(answer.body.created_count).toBe(1);
    expect(answer.body.problems).toEqual([
      { line_number: 3, reason: 'invalid_line' },
      { line_number: 4, reason: 'link_exists' },
      { line_number: 5, reason: 'link_deleted' },
      { line_number: 6, reason: 'invalid_key' },
      { line_number: 7, reason: 'reserved_key' },
      { line_number: 8, reason: 'duplicate_key' },
      { line_number: 9, reason: 'invalid_value' },
      { line_number: 10, reason: 'invalid_line' },
    ]);
    const overwrite = await h.mutate<{ replaced_count?: number }>('POST', '/_/api/v1/links:import', {
      content: '{"name":"links/live","target":"https://live2.example/"}',
      overwrite: true,
    });
    expect(overwrite.body.replaced_count).toBe(1);
    const live = await h.get<WireLink>('/_/api/v1/links/live');
    expect(live.body).toMatchObject({ target: 'https://live2.example/', revision_id: '2' });
    expect(await h.sql("SELECT revision FROM link_revisions WHERE key = 'live' ORDER BY revision")).toEqual([
      { revision: 1 },
      { revision: 2 },
    ]);
    const tooMany = Array.from(
      { length: 101 },
      (_, n) => `{"name":"links/k${String(n)}","target":"https://x.example/"}`,
    ).join('\n');
    expect(reasonOf((await h.mutate('POST', '/_/api/v1/links:import', { content: tooMany })).body)).toBe('BAD_REQUEST');
  });
});

describe('the store bound', () => {
  it('refuses a new link once LINKS_MAX links (deleted ones included) exist', async () => {
    const rows = Array.from({ length: 1000 }, (_, n) => ({ k: `k${String(n)}` }));
    await h.sql(
      `INSERT INTO links (key, target, path_mode, visibility, description, tags, expire_time, create_time, update_time, delete_time, purge_time, revision, revision_time, etag)
       SELECT j.value->>'k', 'https://x.example/', 'exact', 'private', '', '[]', NULL, 0, 0, NULL, NULL, 1, 0, 'e' FROM json_each(?) AS j`,
      JSON.stringify(rows),
    );
    const full = await h.mutate('POST', '/_/api/v1/links?link_id=one-more', { target: 'https://x.example/' });
    expect(full.status).toBe(400);
    expect(reasonOf(full.body)).toBe('LINKS_FULL');
    const imported = await h.mutate<{ problems: { reason: string }[] }>('POST', '/_/api/v1/links:import', {
      content: '{"name":"links/one-more","target":"https://x.example/"}',
    });
    expect(imported.body.problems).toEqual([{ line_number: 1, reason: 'links_full' }]);
  });
});

describe('the transport', () => {
  it('needs the CSRF header and the same Origin for every mutation, checked before the body', async () => {
    const noToken = await h.fetch('/_/api/v1/links?link_id=a', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: '{"target":"https://a.example/"}',
    });
    expect(noToken.status).toBe(403);
    expect(reasonOf(await noToken.json())).toBe('CSRF_FAILED');
    const otherOrigin = await h.fetch('/_/api/v1/links?link_id=a', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-csrf-token': '1' },
      body: '{"target":"https://a.example/"}',
    });
    expect(reasonOf(await otherOrigin.json())).toBe('CSRF_FAILED');
    expect(await h.sql('SELECT key FROM links')).toEqual([]);
  });

  it('answers Status errors with the Chinese copy, 405 with Allow, and logs only ID, status and reason', async () => {
    const lines = h.logs.length;
    const missing = await h.fetch('/_/api/v1/nothing');
    expect(missing.status).toBe(404);
    const body = await missing.json<{ error: { details: Record<string, string>[] } }>();
    expect(body.error.details).toContainEqual({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'NOT_FOUND',
      domain: 's.ziyixi.science',
    });
    expect(body.error.details).toContainEqual({
      '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
      locale: 'zh-CN',
      message: '找不到这个短链接',
    });
    const put = await h.fetch('/_/api/v1/links/a', { method: 'PUT' });
    expect(put.status).toBe(405);
    expect(put.headers.get('allow')).toBe('GET, HEAD, PATCH, DELETE, OPTIONS');
    await h.get('/_/api/v1/links/secret-key-name');
    const logged = h.logs.slice(lines);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['reason', 'request_id', 'status']);
      expect(line).not.toContain('secret-key-name');
    }
  });

  it('answers a failed D1 call UNAVAILABLE, never with what failed', async () => {
    await h.sql('ALTER TABLE links RENAME TO links_gone');
    try {
      const failed = await h.get('/_/api/v1/links');
      expect(failed.status).toBe(503);
      expect(reasonOf(failed.body)).toBe('UNAVAILABLE');
      expect(JSON.stringify(failed.body)).not.toContain('links_gone');
      const redirect = await h.fetch('/a');
      expect(redirect.status).toBe(503);
      expect(redirect.headers.get('retry-after')).toBe('5');
    } finally {
      await h.sql('ALTER TABLE links_gone RENAME TO links');
    }
  });
});

describe('the launcher pages', () => {
  it('serve the page at /_/ and for a key that does not resolve, and redirect a live one', async () => {
    await createLink(h, 'a', { target: 'https://a.example/', path_mode: 'append' });
    const page = await h.fetch('/_/');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="app">');
    expect(page.headers.get('cache-control')).toBe('private, no-store');
    expect(await (await h.fetch('/_/k/nope')).text()).toContain('<div id="app">');
    expect((await h.fetch('/_/k/a/x')).headers.get('location')).toBe('https://a.example/x');
    expect((await h.fetch('/_/k/A+')).status).toBe(200);
    expect(reasonOf(await (await h.fetch('/_/other')).json())).toBe('NOT_FOUND');
    expect((await h.fetch('/_/', { method: 'POST' })).status).toBe(405);
  });

  it('come with the service worker that opens them from the device, asked anew each time', async () => {
    const worker = await h.fetch('/_/sw.js');
    expect(worker.status).toBe(200);
    expect(worker.headers.get('content-type')).toBe('text/javascript');
    expect(worker.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('the schema', () => {
  it('has the three tables, WITHOUT ROWID, and one partial index', async () => {
    const tables = await h.sql<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' AND name NOT LIKE 'd1_%' ORDER BY name",
    );
    expect(tables.map((table) => table.name)).toEqual(['link_revisions', 'links', 'request_log']);
    for (const table of tables) expect(table.sql, table.name).toMatch(/WITHOUT ROWID$/);
    const indexes = await h.sql<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    );
    expect(indexes.map((index) => index.name)).toEqual(['links_purge']);
    expect(indexes[0]?.sql).toMatch(/WHERE purge_time IS NOT NULL/);
  });

  it('keeps the columns in the order LINK_COLUMNS lists them', async () => {
    const columns = await h.sql<{ name: string }>('PRAGMA table_info(links)');
    expect(columns.map((column) => column.name).join(', ')).toBe(
      'key, target, path_mode, visibility, description, tags, expire_time, create_time, update_time, delete_time, purge_time, revision, revision_time, etag',
    );
  });

  it('refuses a mode or visibility the code does not know', async () => {
    const insert = (mode: string, visibility: string) =>
      h.sql(
        `INSERT INTO links (key, target, path_mode, visibility, create_time, update_time, revision, revision_time, etag) VALUES ('x', 'https://x.example/', ?, ?, 0, 0, 1, 0, 'e')`,
        mode,
        visibility,
      );
    await expect(insert('redirect', 'private')).rejects.toThrow();
    await expect(insert('exact', 'friends')).rejects.toThrow();
  });

  it('logs a request ID with the rpc and resource it named, and only as a UUID', async () => {
    const columns = await h.sql<{ name: string }>('PRAGMA table_info(request_log)');
    expect(columns.map((column) => column.name)).toEqual(['request_id', 'method', 'name', 'response', 'create_time']);
    const insert = (id: string) =>
      h.sql(
        "INSERT INTO request_log (request_id, method, name, response, create_time) VALUES (?, 'CreateLink', 'links/x', '{}', 0)",
        id,
      );
    await expect(insert('short')).rejects.toThrow();
    await insert('11111111-1111-4111-8111-111111111111');
    await h.sql('DELETE FROM request_log');
  });

  it('finds what is due for purging through the partial index', async () => {
    const plan = await h.sql<{ detail: string }>('EXPLAIN QUERY PLAN DELETE FROM links WHERE purge_time <= ?', 0);
    expect(plan.map((row) => row.detail).join('\n')).toMatch(/USING (COVERING )?INDEX links_purge/);
  });
});
