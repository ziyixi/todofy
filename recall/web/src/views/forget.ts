/**
 * 删除这个网站的记录 in 网站名单 (settings.ts): a site put on 只记网站 keeps the titles, texts and pictures recorded
 * before. The button asks with the number of pages the pattern covers now, then the Worker deletes them, the last ones
 * of a large site in the background (../../../worker/src/forget.ts).
 */
import { kitButton, toast } from '@ziyixi/ui-dom';
import { api, errorMessage, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { count } from '../format.ts';
import { act } from './common.ts';

async function forget(
  ctx: ViewContext,
  siteOnlyPattern: string,
  { button, gone }: { readonly button: HTMLButtonElement; readonly gone: () => void },
): Promise<void> {
  let left = false;
  ctx.onLeave(() => {
    left = true;
  });
  const { pageCount: pages } = await withRetry(() => api.forgetPages({ siteOnlyPattern, validateOnly: true }));
  // The count of a large site can take a while: never ask to delete it on another page.
  if (left) return;
  if (pages === 0) {
    toast(`${siteOnlyPattern} 没有可删除的记录`, { tone: 'info' });
    return;
  }
  // The closed question gives the focus back to the button, which has to be able to take it.
  button.disabled = false;
  button.focus({ preventScroll: true });
  const yes = await ctx.host.confirm(
    `删除 ${siteOnlyPattern}（含子域名）的 ${count(pages)} 个页面的记录？访问、正文和截图会从 recall 删除，不能恢复；Dropbox 备份只增不删，会多出删除记录，原来的文件要在 Dropbox 里自己删。`,
    { confirmLabel: '删除', danger: true },
  );
  if (!yes) return;
  button.disabled = true;
  await act(
    (requestId) => api.forgetPages({ siteOnlyPattern, requestId }),
    ({ pageCount, remainingCount }) =>
      remainingCount === 0
        ? `已删除 ${siteOnlyPattern} 的 ${count(pageCount)} 个页面`
        : `已删除 ${count(pageCount - remainingCount)} 个页面，其余 ${count(remainingCount)} 个会在后台陆续删完`,
    () => {
      ctx.changed();
      gone();
    },
  );
}

/** The button; `gone` runs once pages were deleted. */
export function forgetButton(ctx: ViewContext, siteOnlyPattern: string, gone: () => void): HTMLButtonElement {
  const name = '删除这个网站的记录';
  const button = kitButton(
    name,
    () => {
      button.disabled = true;
      void forget(ctx, siteOnlyPattern, { button, gone })
        .catch((error: unknown) => {
          toast(errorMessage(error), { tone: 'danger' });
        })
        .finally(() => {
          button.disabled = false;
        });
    },
    { kind: 'danger-quiet', size: 's', 'aria-label': `${name}：${siteOnlyPattern}` },
  );
  return button;
}
