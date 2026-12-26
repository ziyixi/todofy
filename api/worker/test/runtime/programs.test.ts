/** What a program can do with its key, and what it cannot: over HTTP, with the owner's page as it grants and takes back. */
import { describe, expect, it } from 'vitest';
import { requestIdFor } from '../../src/keys.ts';
import { asked, reason, withEntry } from './harness.ts';

const DELETE_WATCH = 'watch/watch.ui.v1.WatchUiService.DeleteWatch';
const WATCHES = '/call/watch/api/v1/watches';
const LINKS = '/call/links/_/api/v1/links';
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('a key', () => {
  it('is shown once and opens what was allowed, until the program is stopped or the key is changed', () =>
    withEntry(async (entry) => {
      const { key, name } = await entry.program({ readApps: ['watch'] });
      expect(key).toMatch(/^pcloud_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
      expect((await entry.api.listPrograms({})).programs).toMatchObject([{ name, key: '' }]);
      const ask = async (with_ = key) => (await entry.call(with_, WATCHES)).status;
      expect(await ask()).toBe(200);
      await entry.api.updateProgram({ program: { name, stopped: true }, updateMask: { paths: ['stopped'] } });
      expect(await ask()).toBe(401);
      await entry.api.updateProgram({ program: { name, stopped: false }, updateMask: { paths: ['stopped'] } });
      expect(await ask()).toBe(200);
      const changed = await entry.api.rotateProgramKey({ name });
      expect(await ask()).toBe(401);
      expect(await ask(changed.key)).toBe(200);
      await entry.api.deleteProgram({ name });
      expect(await ask(changed.key)).toBe(401);
      for (const line of entry.logs) expect(line).not.toMatch(/pcloud_|An invented program|watches/);
    }));

  it('is asked for before anything is said', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ readApps: ['watch'] });
      const wrong = [`${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`, `pcloud_${'0'.repeat(32)}${key.slice(39)}`];
      for (const each of ['', 'pcloud_', ...wrong])
        for (const url of [WATCHES, '/call/nothing/at/all', '/directory', '/openapi/watch.json']) {
          const answer = await entry.call(each, url);
          expect(answer.headers.get('www-authenticate')).toBe('Bearer');
          expect(await reason(answer)).toEqual([401, 'UNAUTHORIZED']);
        }
      expect(await reason(await entry.call(key, '/call/watch/api/v1/nothing'))).toEqual([404, 'NOT_FOUND']);
      expect(await reason(await entry.call(key, '/call/api/api/v1/programs'))).toEqual([404, 'NOT_FOUND']);
      const other = await entry.call(key, WATCHES, { verb: 'PUT', number: 'number-1' });
      expect(other.headers.get('allow')).toBe('GET, POST');
      expect(await reason(other)).toEqual([405, 'METHOD_NOT_ALLOWED']);
    }));

  it('opens reads, changes and single methods, each only where it was given', () =>
    withEntry(async (entry) => {
      const reader = await entry.program({ readApps: ['links', 'watch'] });
      const writer = await entry.program({ changeApps: ['watch'] });
      const deleter = await entry.program({ methods: [DELETE_WATCH] });
      const create = { verb: 'POST', number: 'number-1', body: {} };
      const remove = { verb: 'DELETE', number: 'number-2' };
      const statuses = async (key: string) => [
        (await entry.call(key, WATCHES)).status,
        (await entry.call(key, LINKS)).status,
        (await entry.call(key, WATCHES, create)).status,
        (await entry.call(key, `${WATCHES}/one`, remove)).status,
      ];
      expect(await statuses(reader.key)).toEqual([200, 200, 403, 403]);
      expect(await statuses(writer.key)).toEqual([200, 403, 200, 403]);
      expect(await statuses(deleter.key)).toEqual([403, 403, 403, 200]);
    }));

  it('opens a service that several apps answer only in the app it was given for', () =>
    withEntry(async (entry) => {
      const statuses = async (key: string) => [
        (await entry.call(key, '/call/piano/api/v1/backupStatus')).status,
        (await entry.call(key, '/call/watch/api/v1/backupStatus')).status,
      ];
      expect(await statuses((await entry.program({ readApps: ['piano'] })).key)).toEqual([200, 403]);
      const one = await entry.program({ methods: ['piano/common.backup.v1.BackupService.GetBackupStatus'] });
      expect(await statuses(one.key)).toEqual([200, 403]);
      // The whole app or not: a restore is the owner's.
      const { key } = await entry.program({ changeApps: ['piano'] });
      const restore = { verb: 'POST', number: 'number-1', body: {} };
      expect(await reason(await entry.call(key, '/call/piano/api/v1/backupStatus:restoreBackup', restore))).toEqual([
        403,
        'PAGE_ONLY',
      ]);
    }));

  it('gives nothing the catalog does not have', () =>
    withEntry(async (entry) => {
      for (const grant of [
        { readApps: ['mail'] },
        { changeApps: ['api'] },
        { methods: ['api/api.ui.v1.ApiUiService.CreateProgram'] },
        { methods: ['piano/common.backup.v1.BackupService.RestoreBackup'] },
      ])
        expect(await entry.refusal(entry.program(grant))).toBe('NOT_GRANTABLE');
    }));
});

describe('a call', () => {
  it('reaches the app as its page sends it, without the key', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ readApps: ['watch'] });
      const answer = await entry.call(key, `${WATCHES}/one/changes?page_size=5`);
      expect(answer.headers.get('etag')).toBe('"one"');
      expect(answer.headers.get('set-cookie')).toBeNull();
      expect(answer.headers.get('cache-control')).toContain('no-store');
      const { headers, ...rest } = await asked(answer);
      expect(rest).toMatchObject({ access: 'read-write', verb: 'GET', path: '/api/v1/watches/one/changes' });
      expect(rest.query).toEqual({ page_size: '5' });
      expect(headers).not.toHaveProperty('authorization');
      expect(JSON.stringify(headers)).not.toContain('pcloud_');
    }));

  it('that changes something needs a number, and is made once for it', () =>
    withEntry(async (entry) => {
      const { key, name } = await entry.program({ changeApps: ['links', 'watch'] });
      const change = (number: string | undefined, body: unknown = { title: 'one' }, url = `${WATCHES}?watch_id=a`) =>
        entry.call(key, url, { verb: 'POST', body, ...(number === undefined ? {} : { number }) });
      for (const none of [undefined, 'short', 'with a space'])
        expect(await reason(await change(none))).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
      const first = await change('number-1');
      expect(first.headers.get('idempotency-replayed')).toBeNull();
      const { calls, query, body } = await asked(first);
      expect(query).toMatchObject({ watch_id: 'a' });
      expect(query.request_id).toMatch(UUID4);
      expect(query.request_id).toBe(await requestIdFor(name.slice('programs/'.length), 'number-1'));
      expect(JSON.parse(body)).toEqual({ title: 'one' });
      const again = await change('number-1');
      expect(again.headers.get('idempotency-replayed')).toBe('true');
      expect(await asked(again)).toMatchObject({ calls, query });
      expect(await reason(await change('number-1', { title: 'two' }))).toEqual([400, 'IDEMPOTENCY_KEY_REUSED']);
      expect((await asked(await change('number-2'))).calls).toBe(calls + 1);
      // However many calls came since.
      await entry.busy(20_000);
      expect((await asked(await change('number-3'))).calls).toBe(calls + 2);
      expect((await change('number-1')).headers.get('idempotency-replayed')).toBe('true');
      const { calls: kept } = await entry.api.listCalls({});
      expect(kept).toHaveLength(3);
      expect(kept[0]).toMatchObject({ replayed: true, httpStatus: 200 });
      // A day later the number is free again.
      await entry.pass(25);
      expect((await asked(await change('number-1'))).calls).toBe(calls + 3);
    }));

  it('with an address that is no text is refused, and only a key hears why', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ readApps: ['watch'] });
      expect(await reason(await entry.call(key, `${WATCHES}/%zz`))).toEqual([400, 'BAD_REQUEST']);
      expect(await reason(await entry.call(`${key}x`, `${WATCHES}/%zz`))).toEqual([401, 'UNAUTHORIZED']);
    }));

  it('gets its request_id in the body where the method takes everything there, unless it brings its own', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ changeApps: ['watch'] });
      const pause = async (number: string, body?: unknown) => {
        const answer = await entry.call(key, `${WATCHES}/one:pause`, { verb: 'POST', number, body });
        const { query, body: sent } = await asked(answer);
        expect(query).toEqual({});
        return JSON.parse(sent) as Record<string, string>;
      };
      expect((await pause('number-1', { etag: 'x' })).request_id).toMatch(UUID4);
      expect((await pause('number-2')).request_id).toMatch(UUID4);
      expect(await pause('number-3', { request_id: 'mine' })).toEqual({ request_id: 'mine' });
    }));

  it('sends a file as it is, once for its number, when it says what the file is', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ changeApps: ['piano'] });
      const [sha256, other] = ['a'.repeat(64), 'b'.repeat(64)];
      const send = (number: string, name?: string, content = 'the bytes') =>
        entry.send(key, '/call/piano/upload/an-invented-piece/0', number, content, name);
      expect(await reason(await send('number-1'))).toEqual([400, 'FILE_NOT_DESCRIBED']);
      expect(await reason(await send('number-1', sha256, ''))).toEqual([400, 'FILE_NOT_DESCRIBED']);
      expect(await entry.announce(key, '/call/piano/upload/an-invented-piece/0', sha256, 33 * 1024 * 1024)).toBe(413);
      const first = await asked(await send('number-1', sha256));
      expect(first).toMatchObject({ verb: 'PUT', path: '/upload/an-invented-piece/0', body: 'the bytes' });
      expect(first.headers).toMatchObject({ 'x-part-sha256': sha256, 'content-length': '9' });
      expect((await asked(await send('number-1', sha256))).calls).toBe(first.calls);
      expect(await reason(await send('number-1', other))).toEqual([400, 'IDEMPOTENCY_KEY_REUSED']);
    }));

  it('gets a file as it is, under its own name and type', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ readApps: ['piano'] });
      const answer = await entry.call(key, '/call/piano/files/an-invented-piece');
      expect([answer.headers.get('content-type'), answer.headers.get('content-disposition')]).toEqual([
        'application/pdf',
        'attachment; filename="a.pdf"',
      ]);
      expect(await answer.text()).toBe('an invented file');
      expect(await reason(await entry.send(key, '/call/piano/upload/a/0', 'number-1', 'x', 'a'.repeat(64)))).toEqual([
        403,
        'NOT_GRANTED',
      ]);
    }));

  it('hears what the app refused, and repeats under its number what the app never did', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ changeApps: ['watch'] });
      const send = (url: string, filter: string) =>
        entry.call(key, `${url}?filter=${filter}`, { verb: 'POST', number: `number-${filter}`, body: {} });
      const repeated = async (url: string, filter: string) => {
        const [first, second] = [await send(url, filter), await send(url, filter)];
        return [first.status, second.status, second.headers.get('idempotency-replayed')];
      };
      expect(await repeated(WATCHES, 'refused')).toEqual([409, 409, 'true']);
      expect(await repeated(WATCHES, 'busy')).toEqual([429, 429, null]);
      expect(await repeated(WATCHES, 'broken')).toEqual([500, 500, null]);
      expect(await repeated(WATCHES, 'throws')).toEqual([503, 503, null]);
      expect(await repeated(WATCHES, 'breaks')).toEqual([503, 503, null]);
      // This one takes no request_id: whether it was done nobody can say, so it is not made twice.
      expect((await send(`${WATCHES}:preview`, 'broken')).status).toBe(500);
      const unknown = await send(`${WATCHES}:preview`, 'broken');
      expect(await reason(unknown)).toEqual([409, 'ANSWER_UNKNOWN']);
    }));

  it('comes no more often than a program may, counted for each alone', () =>
    withEntry(async (entry) => {
      const [one, two] = [await entry.program({ changeApps: ['watch'] }), await entry.program({ readApps: ['watch'] })];
      // Keep all 260 requests in the burst without opening 260 loopback connections at once.
      const answers: Response[] = [];
      const count = 260;
      for (let from = 0; from < count; from += 32) {
        const length = Math.min(32, count - from);
        answers.push(...(await Promise.all(Array.from({ length }, () => entry.call(one.key, WATCHES)))));
      }
      expect(answers).toHaveLength(count);
      expect(answers.every(({ status }) => status === 200 || status === 429)).toBe(true);
      const refused = answers.filter(({ status }) => status === 429);
      // The minute may turn once meanwhile.
      expect(refused.length).toBeGreaterThanOrEqual(20);
      expect(Number(refused[0]?.headers.get('retry-after'))).toBeGreaterThan(0);
      expect((await entry.call(two.key, WATCHES)).status).toBe(200);
      const { calls } = await entry.api.listCalls({ program: one.name, pageSize: 200 });
      expect(calls.filter(({ refusal }) => refusal === 'RATE_LIMITED').length).toBeLessThanOrEqual(2);
    }));
});

interface DirectoryApp {
  readonly app: string;
  readonly methods: readonly { readonly method: string; readonly path: string }[];
}

describe('what a program can read of itself', () => {
  it('lists only what its key opens, as addresses and as an OpenAPI document', () =>
    withEntry(async (entry) => {
      const { key } = await entry.program({ readApps: ['links'], methods: [DELETE_WATCH] });
      const { apps } = await (await entry.call(key, '/directory')).json<{ apps: DirectoryApp[] }>();
      expect(apps.map(({ app, methods }) => [app, methods.length])).toEqual([
        ['links', 4],
        ['watch', 1],
      ]);
      expect(apps[1]?.methods).toMatchObject([
        { method: DELETE_WATCH, path: '/call/watch/api/v1/{name=watches/*}', effect: 'delete' },
      ]);
      const document = await (await entry.call(key, '/openapi/links.json')).json<{ paths: object }>();
      expect(Object.keys(document.paths).sort()).toEqual([
        '/_/api/v1/links',
        '/_/api/v1/links/{links_id}',
        '/_/api/v1/links/{links_id}:listRevisions',
        '/_/api/v1/links:export',
      ]);
      const reader = await entry.program({ readApps: ['watch'] });
      expect(await reason(await entry.call(reader.key, '/openapi/links.json'))).toEqual([403, 'NOT_GRANTED']);
      expect(await reason(await entry.call(reader.key, '/openapi/mail.json'))).toEqual([404, 'NOT_FOUND']);
      expect(await reason(await entry.call(reader.key, '/directory', { verb: 'POST' }))).toEqual([
        405,
        'METHOD_NOT_ALLOWED',
      ]);
    }));
});
