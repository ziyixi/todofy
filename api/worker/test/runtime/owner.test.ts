/** The owner's page: the programs, what they did, and the backup with its restore. */
import { describe, expect, it } from 'vitest';
import { until, withEntry } from './harness.ts';

const WATCHES = '/call/watch/api/v1/watches';

describe('the programs', () => {
  it('are made once for a request, however often it is sent', () =>
    withEntry(async (entry) => {
      const request = { program: { title: ' An invented program ' }, requestId: crypto.randomUUID() };
      const first = await entry.api.createProgram(request);
      expect(first).toMatchObject({ title: 'An invented program', stopped: false });
      expect(await entry.api.createProgram(request)).toMatchObject({ name: first.name, key: '' });
      const wider = { ...request, program: { ...request.program, grant: { changeApps: ['watch'] } } };
      await entry.api.createProgram(wider);
      const { programs } = await entry.api.listPrograms({});
      expect(programs).toHaveLength(1);
      expect(programs[0]?.grant?.changeApps ?? []).toEqual([]);
      expect((await entry.call(first.key, WATCHES)).status).toBe(403);
      expect(await entry.refusal(entry.api.createProgram({ ...request, requestId: 'one' }))).toBe('BAD_REQUEST');
      for (const title of ['', ' ', 'x'.repeat(81)])
        expect(await entry.refusal(entry.program({}, title))).toBe('BAD_REQUEST');
      expect(await entry.refusal(entry.api.rotateProgramKey({ name: `programs/${'0'.repeat(32)}` }))).toBe('NOT_FOUND');
    }));

  it('change in what the update names, and in nothing without a name', () =>
    withEntry(async (entry) => {
      const { name } = await entry.program({ readApps: ['watch'] });
      await entry.api.updateProgram({ program: { name, stopped: true }, updateMask: { paths: ['stopped'] } });
      const renamed = { name, title: 'Another name' };
      expect(await entry.refusal(entry.api.updateProgram({ program: renamed }))).toBe('BAD_REQUEST');
      expect(await entry.api.updateProgram({ program: renamed, updateMask: { paths: ['title'] } })).toMatchObject({
        ...renamed,
        stopped: true,
        grant: { readApps: ['watch'] },
      });
    }));

  it('keeps a stopped program stopped through key rotation', () =>
    withEntry(async (entry) => {
      const { name } = await entry.program({ readApps: ['watch'] });
      await entry.api.updateProgram({ program: { name, stopped: true }, updateMask: { paths: ['stopped'] } });
      const rotated = await entry.api.rotateProgramKey({ name });
      expect(rotated.stopped).toBe(true);
      expect((await entry.call(rotated.key, WATCHES)).status).toBe(401);
    }));

  it('are 50 at most', () =>
    withEntry(async (entry) => {
      await Promise.all(Array.from({ length: 50 }, () => entry.program({})));
      expect(await entry.refusal(entry.program({}))).toBe('PROGRAMS_FULL');
    }));
});

describe('the calls', () => {
  it('keeps numbered answers separate and removes only the deleted program’s answers', () =>
    withEntry(async (entry) => {
      const first = await entry.program({ changeApps: ['watch'] });
      const second = await entry.program({ changeApps: ['watch'] });
      const change = { verb: 'POST', number: 'number-1', body: { title: 'one' } };
      expect((await entry.call(first.key, WATCHES, change)).status).toBe(200);
      const other = await entry.call(second.key, WATCHES, change);
      expect(other.status).toBe(200);
      expect(other.headers.get('idempotency-replayed')).toBeNull();
      expect((await entry.rows()).answers).toBe(2);
      await entry.api.deleteProgram({ name: first.name });
      expect((await entry.rows()).answers).toBe(1);
      expect((await entry.call(second.key, WATCHES, change)).headers.get('idempotency-replayed')).toBe('true');
    }));

  it('are listed without what was sent, the newest first, and forgotten after 30 days', () =>
    withEntry(async (entry) => {
      const one = await entry.program({ readApps: ['watch'] });
      const two = await entry.program({ changeApps: ['watch'] });
      const change = { verb: 'POST', number: 'number-1', body: { title: 'a secret' } };
      await entry.call(one.key, `${WATCHES}/secret`);
      await entry.call(one.key, WATCHES, change);
      await entry.call(two.key, WATCHES, change);
      await entry.call(two.key, WATCHES, change);
      const list = async (request: { program?: string; pageSize?: number; pageToken?: string }) =>
        entry.api.listCalls(request);
      await until('the end of the read', async () => ((await list({})).calls.at(-1)?.httpStatus ?? 0) === 200);
      const { calls } = await list({});
      expect(calls).toMatchObject([
        { program: two.name, httpStatus: 200, replayed: true },
        { program: two.name, httpStatus: 200, replayed: false },
        { program: one.name, httpStatus: 0, refusal: 'NOT_GRANTED' },
        { program: one.name, method: 'watch/watch.ui.v1.WatchUiService.GetWatch', refusal: '' },
      ]);
      expect(JSON.stringify(calls, (_, value: unknown) => String(value))).not.toContain('secret');
      const first = await list({ program: one.name, pageSize: 1 });
      const rest = await list({ program: one.name, pageSize: 1, pageToken: first.nextPageToken });
      expect([first.calls, rest.calls].flat().map(({ name }) => name)).toEqual(calls.slice(2).map(({ name }) => name));
      expect(rest.nextPageToken).toBe('');
      expect(await entry.refusal(list({ program: two.name, pageToken: first.nextPageToken }))).toBe('BAD_REQUEST');
      expect((await entry.api.listPrograms({})).programs.every(({ lastCallTime }) => lastCallTime)).toBe(true);
      expect((await entry.status()).counters).toMatchObject({ programs: 2, calls_24h: 4 });
      await entry.pass(24 * 31);
      await until('the cleaning', async () => (await entry.rows()).calls === 0);
      expect(await entry.rows()).toEqual({ programs: 2, calls: 0, answers: 0 });
    }));
});

describe('the backup', () => {
  it('records no call during a restore or after a failed answer reservation', () =>
    withEntry(async (entry) => {
      await entry.program({ changeApps: ['watch'] });
      expect(await entry.probeAdmission()).toEqual({ duringRestore: { refused: 'RESTORE_RUNNING' }, failed: true });
      expect(await entry.rows()).toMatchObject({ calls: 0, answers: 0 });
    }));

  it('brings the programs back stopped, and no call', () =>
    withEntry(async (entry) => {
      const { key, name } = await entry.program({ readApps: ['watch'] });
      await entry.call(key, WATCHES);
      await entry.startBackup();
      await until('the backup', () => entry.logs.some((line) => line.includes('"backup":{"done":')));
      await entry.loseEverything();
      await until('the restore', async () => {
        const answer = await entry.fetch('/api/v1/programs');
        return answer.ok && (await answer.text()).includes(name);
      });
      expect((await entry.api.listPrograms({})).programs).toMatchObject([{ name, stopped: true }]);
      expect((await entry.api.listCalls({})).calls).toEqual([]);
      expect((await entry.call(key, WATCHES)).status).toBe(401);
      await entry.api.updateProgram({ program: { name, stopped: false }, updateMask: { paths: ['stopped'] } });
      expect((await entry.call(key, WATCHES)).status).toBe(200);
    }));
});
