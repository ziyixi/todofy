/** The short links, in D1. */
import { Link_PathMode, Link_Visibility } from '@ziyixi/proto/links/ui/v1/link_pb';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import { expect } from 'vitest';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const api = (account: Cloud) => account.client('links', LinksUiService);
/** More links than one page of the backup holds. */
const IMPORTED = 900;
const EDITED = 'links/docs';
const requestId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const redirect = async (account: Cloud, path: string) =>
  (await account.fetch('links', path)).headers.get('location') ?? '';

export const links: AppRebuild = {
  name: 'links',
  namespace: 'links-copies',
  async fill(account) {
    const client = api(account);
    await client.createLink({
      linkId: 'docs',
      requestId: requestId(1),
      link: {
        target: 'https://example.com/docs/{path}?q="x"',
        pathMode: Link_PathMode.TEMPLATE,
        visibility: Link_Visibility.PUBLIC,
        description: "Synthetic “documents” 文档 🙂\nit's the second line \\",
        tags: ['docs', 'tag-2'],
        expireTime: { seconds: BigInt(Math.floor(account.now / 1000) + 400 * 86_400) },
      },
    });
    for (let edit = 1; edit <= 3; edit++)
      await client.updateLink({
        link: { name: EDITED, description: `Edit ${String(edit)} 修改` },
        updateMask: { paths: ['description'] },
        requestId: requestId(10 + edit),
      });
    await client.rollbackLink({ name: EDITED, revisionId: '2', requestId: requestId(20) });
    for (const linkId of ['gone', 'back']) {
      await client.createLink({ linkId, link: { target: 'https://example.com/' } });
      await client.deleteLink({ name: `links/${linkId}` });
    }
    await client.undeleteLink({ name: 'links/back' });
    for (let start = 0; start < IMPORTED; start += 100) {
      const lines = Array.from({ length: Math.min(100, IMPORTED - start) }, (_, index) => {
        const n = String(start + index);
        return JSON.stringify({ name: `links/k${n}`, target: `https://example.com/p/${n}`, description: `第 ${n} 条` });
      });
      const answer = await client.importLinks({ content: lines.join('\n') });
      expect(answer.skippedCount).toBe(0);
    }
  },
  async early(account) {
    // An authenticated request on the new account must wait for Storage, even two hours after startup.
    await expect(
      api(account).createLink({ linkId: 'early', link: { target: 'https://example.com/early' } }),
    ).rejects.toMatchObject({ status: { httpStatus: 503, reason: 'RESTORE_RUNNING' } });
    expect((await account.tables('links')).get('DB links')).toEqual([]);
  },
  async restored(account) {
    const { modes, health } = await statusOf(account, 'links');
    if (health === 'down' || modes['maintenance'] !== false) return false;
    return (await api(account).listLinks({ pageSize: 1 })).links.length > 0;
  },
  async works(account) {
    const client = api(account);
    expect(await redirect(account, '/docs/a/b')).toBe('https://example.com/docs/a/b?q=%22x%22');
    expect((await client.listLinkRevisions({ name: EDITED })).links).toHaveLength(5);
    // Its own link, so that the restored rows stay as they came: a taken key is refused, a new one works.
    await expect(client.createLink({ linkId: 'back', link: { target: 'https://example.com/' } })).rejects.toMatchObject(
      { status: { reason: 'LINK_EXISTS' } },
    );
    const made = await client.createLink({ linkId: 'after', link: { target: 'https://example.com/after' } });
    const edited = await client.updateLink({
      link: { name: made.name, description: '恢复之后' },
      updateMask: { paths: ['description'] },
    });
    expect(edited.revisionId).toBe('2');
  },
  lost: { 'DB request_log': 'the first write after the one-day replay window removes expired request IDs' },
};
