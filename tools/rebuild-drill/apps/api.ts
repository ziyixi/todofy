/** The programs' entry: a key works again once the owner has started its program. */
import { ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const page = (account: Cloud) => account.client('api', ApiUiService);
const programs = async (account: Cloud) => (await page(account).listPrograms({})).programs;

/** The programs that are there at the end, by title: what each may do, and whether the owner had stopped it. */
const PROGRAMS = {
  '晨间脚本 ☀️': { grant: { readApps: ['links', 'watch'], changeApps: [], methods: [] }, stopped: false },
  'One that may change': { grant: { readApps: [], changeApps: ['watch'], methods: [] }, stopped: false },
  "L'ancien, arrêté": { grant: { readApps: ['links'], changeApps: [], methods: [] }, stopped: true },
};
/** What each program's owner wrote into it, on a machine of theirs that is not part of the account. */
const keys = new Map<string, string>();
let oldKey = '';

const read = async (account: Cloud, key: string, path: string): Promise<number> =>
  (await account.fetch('api', path, { headers: { authorization: `Bearer ${key}` } })).status;
const LINKS = '/call/links/_/api/v1/links';
const WATCHES = '/call/watch/api/v1/watches';

export const api: AppRebuild = {
  name: 'api',
  namespace: 'api-copies',
  async fill(account) {
    await taken(account, () => programs(account));
    for (const [title, { grant, stopped }] of Object.entries(PROGRAMS)) {
      const { name, key } = await page(account).createProgram({
        program: { title, grant },
        requestId: crypto.randomUUID(),
      });
      keys.set(title, key);
      if (stopped)
        await page(account).updateProgram({ program: { name, stopped }, updateMask: { paths: ['stopped'] } });
      if (title !== 'One that may change') continue;
      oldKey = key;
      keys.set(title, (await page(account).rotateProgramKey({ name })).key);
    }
    const gone = await page(account).createProgram({ program: { title: 'Deleted' }, requestId: crypto.randomUUID() });
    await page(account).deleteProgram({ name: gone.name });
    expect(await read(account, keys.get('晨间脚本 ☀️') ?? '', LINKS)).toBe(200);
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'api');
    return modes['maintenance'] === false && (await programs(account)).length > 0;
  },
  async works(account) {
    const back = await programs(account);
    expect(back.map(({ title, grant }) => [title, { ...grant }]).sort()).toEqual(
      Object.entries(PROGRAMS)
        .map(([title, { grant }]) => [title, expect.objectContaining(grant) as object])
        .sort(),
    );
    for (const { name, title, stopped } of back) {
      const key = keys.get(title) ?? '';
      // Stopped until the owner starts it: a key that was taken back after the copy must not open again.
      const path = title === 'One that may change' ? WATCHES : LINKS;
      expect([title, stopped, await read(account, key, path)]).toEqual([title, true, 401]);
      if (PROGRAMS[title as keyof typeof PROGRAMS].stopped) continue;
      await page(account).updateProgram({ program: { name, stopped: false }, updateMask: { paths: ['stopped'] } });
      expect([title, await read(account, key, path)]).toEqual([title, 200]);
    }
    expect(await read(account, oldKey, WATCHES)).toBe(401);
  },
  lost: {
    'ApiState calls': 'a list of the last days for the owner to look at, in no backup',
  },
};
