/**
 * A change as a card (in a window and in a watch's own list): what the rules said, the changed lines, and its actions.
 * "已读" acknowledges a new change where opening it does not. Each line of a suppressed change can be ignored
 * ("忽略这一行": the line goes into the watch's normalize.ignored_lines, and is dropped from both sides of every
 * comparison from the next check on; the notified state stays). The toast offers 撤销 at once; any ignored line can be taken back later on the watch's
 * page (its settings list them, each with 取消忽略; its own suppressed changes offer 取消忽略 on such a line). A line that
 * changes by itself, such as a counter, is another line at the next read: there 忽略这一行 would do nothing.
 *
 * For a screen reader each line says 新增 or 删除 in words (the +/− glyph is hidden), and each line's button names it.
 */
import {
  Change_State,
  Change_SuppressionReason,
  Change_TriggerKind,
  DiffLine_Kind,
  type Change,
} from '@ziyixi/proto/watch/ui/v1/change_pb';
import type { ListChangesResponse } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import { el, emptyState, kitButton, kitLink, toast } from '@ziyixi/ui-dom';
import { changeEvidence } from '../evidence.ts';
import { CHANGE_STATES, relative, SUPPRESSION, TRIGGERS, values, watchIdOf } from '../format.ts';
import type { ViewContext } from '../app.ts';
import { changePictures } from './block.ts';

/** Lines a card shows before "展开". */
export const LINES_SHOWN = 8;
/** The most ignored lines a watch keeps (limits.ts IGNORED_LINES_MAX). */
const IGNORED_MAX = 100;

/** Adds or removes `line` in the watch's ignored lines (the etag in the mask: a concurrent edit is refused). */
export async function setIgnored(watchName: string, line: string, ignore: boolean): Promise<void> {
  const watch = await api.getWatch({ name: watchName });
  const current = watch.normalize?.ignoredLines ?? [];
  const next = ignore ? [...new Set([...current, line])].slice(-IGNORED_MAX) : current.filter((item) => item !== line);
  const requestId = newRequestId();
  await withRetry(() =>
    api.updateWatch({
      watch: { name: watchName, etag: watch.etag, normalize: { ignoredLines: next } },
      updateMask: { paths: ['normalize.ignored_lines', 'etag'] },
      requestId,
    }),
  );
}

export interface CardOptions {
  /** Show the watch's name (lists across watches). */
  readonly showWatch: boolean;
  /** Offer "忽略这一行" on each line (a suppressed change, but for one that changes by itself). */
  readonly ignorable: boolean;
  /** The watch's ignored lines, when known (its own page): such a line offers 取消忽略 instead. */
  readonly ignoredLines?: readonly string[];
  /** The change is read by being shown here: no 已读. */
  readonly readHere?: boolean;
  /** Called after an action changed the change (the list re-renders). */
  readonly onChange: () => void;
}

/** The change's chips; one without a label (a change older than its trigger kind) is left out, not drawn empty. */
function badgesOf(change: Change): (HTMLElement | false | null)[] {
  const chip = (className: string, label: string | undefined) =>
    label === undefined || label === '' ? null : el('span', { class: className }, label);
  return [
    chip(`chip state-${String(change.state)}`, CHANGE_STATES[change.state]),
    change.shadow && chip('chip warn', '影子模式'),
    change.reverted && chip('chip', '已恢复原样'),
    change.state === Change_State.SUPPRESSED || change.shadow
      ? chip('chip muted', SUPPRESSION[change.suppressionReason])
      : null,
    change.repeatCount > 0 && chip('chip muted', `一天内又动了 ${String(change.repeatCount)} 次`),
    chip('chip muted', TRIGGERS[change.triggerKind]),
  ];
}

/** Ignoring a line of the watch (with 撤销) and taking an ignored one back; each tells the list on success. */
function lineActions(watchName: string, options: CardOptions) {
  const ignore = async (line: string) => {
    try {
      await setIgnored(watchName, line, true);
      toast('已忽略这一行（比较时两边都不再计入；可在监视的设置里取消）', {
        action: {
          label: '撤销',
          run: () => {
            void setIgnored(watchName, line, false).then(
              () => {
                toast('已撤销');
                options.onChange();
              },
              (error: unknown) => toast(errorMessage(error), { tone: 'danger' }),
            );
          },
        },
      });
      options.onChange();
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
  };
  const unignore = async (line: string) => {
    try {
      await setIgnored(watchName, line, false);
      toast('已取消忽略这一行');
      options.onChange();
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
  };
  return { ignore, unignore };
}

/** A diff line, with 忽略这一行 (or 取消忽略 for an ignored one) where the card offers it. */
function lineRow(
  line: Change['diffLines'][number],
  { selfChanging, ...options }: CardOptions & { readonly selfChanging: boolean },
  actions: ReturnType<typeof lineActions>,
): HTMLElement {
  const added = line.kind === DiffLine_Kind.ADDED;
  const row = el(
    'li',
    { class: added ? 'added' : 'removed' },
    el('span', { class: 'sign', 'aria-hidden': 'true' }, added ? '+' : '−'),
    el('span', { class: 'visually-hidden' }, added ? '新增：' : '删除：'),
    el('span', { class: 'text' }, line.text),
  );
  const short = line.text.slice(0, 40);
  if (options.ignorable && (options.ignoredLines ?? []).includes(line.text)) {
    row.append(
      kitLink(
        '取消忽略',
        () => {
          void actions.unignore(line.text);
        },
        { 'aria-label': `取消忽略：${short}` },
      ),
    );
  } else if (options.ignorable && !selfChanging) {
    row.append(
      kitLink(
        '忽略这一行',
        () => {
          void actions.ignore(line.text);
        },
        { 'aria-label': `忽略这一行：${short}` },
      ),
    );
  }
  return row;
}

/** The card of a change. */
export function changeCard(ctx: ViewContext, change: Change, options: CardOptions): HTMLElement {
  const watchName = `watches/${watchIdOf(change.name)}`;
  const badges = badgesOf(change);
  const summary = el('p', { class: 'summary' }, change.summary);
  const title = options.showWatch
    ? el('a', { href: `/${watchName}`, class: 'watch-name' }, change.watchDisplayName)
    : null;
  title?.addEventListener('click', (event) => {
    event.preventDefault();
    ctx.go(`/${watchName}`);
  });
  const valueText = values(change);
  const lines = el('ul', { class: 'diff' });
  const actionsOf = lineActions(watchName, options);
  const selfChanging = change.suppressionReason === Change_SuppressionReason.SELF_CHANGING;
  const renderLines = (all: boolean) => {
    const shown = all ? change.diffLines : change.diffLines.slice(0, LINES_SHOWN);
    lines.replaceChildren(...shown.map((line) => lineRow(line, { ...options, selfChanging }, actionsOf)));
    if (!all && change.diffLines.length > LINES_SHOWN)
      lines.append(
        el(
          'li',
          { class: 'more' },
          kitLink(`展开全部 ${String(change.diffLines.length)} 行`, () => renderLines(true)),
        ),
      );
  };
  renderLines(false);
  const actions = el('div', { class: 'actions' });
  if (change.state === Change_State.CONFIRMED && options.readHere !== true) {
    actions.append(
      kitButton(
        '已读',
        () => {
          const requestId = newRequestId();
          void withRetry(() => api.acknowledgeChange({ name: change.name, requestId })).then(
            () => options.onChange(),
            (error: unknown) => toast(errorMessage(error), { tone: 'danger' }),
          );
        },
        { kind: 'primary', size: 's' },
      ),
    );
  }
  return el(
    'article',
    { class: 'pc-card change', 'data-pad': true, 'data-change': change.name },
    el(
      'div',
      { class: 'pc-card-head' },
      title ?? summary,
      el('span', { class: 'pc-card-meta' }, relative(change.detectTime, ctx.host.now())),
    ),
    title === null ? null : summary,
    el('div', { class: 'chips' }, ...badges),
    valueText === '' ? null : el('p', { class: 'values' }, valueText),
    change.triggerKind === Change_TriggerKind.PICTURE ? changePictures(change) : lines,
    change.diffTruncated ? el('p', { class: 'hint' }, '变化行太多，只保留了前 200 行。') : null,
    changeEvidence(change),
    actions.childElementCount > 0 ? actions : null,
  );
}

/**
 * Fills `list` with the changes `read` answers, page after page: 更多 adds the next one. A failure is said where the
 * list, or the next page, would be.
 */
export async function listPages(
  list: HTMLElement,
  read: (pageToken: string) => Promise<ListChangesResponse>,
  { card, none }: { readonly card: (change: Change) => HTMLElement; readonly none: string },
): Promise<void> {
  const tail = el('div', { class: 'more' });
  const next = async (pageToken: string): Promise<void> => {
    try {
      const page = await read(pageToken);
      tail.before(...page.changes.map(card));
      const more = kitButton('更多', () => {
        more.disabled = true;
        void next(page.nextPageToken);
      });
      tail.replaceChildren(...(page.nextPageToken === '' ? [] : [more]));
      if (pageToken === '' && page.changes.length === 0) tail.before(emptyState(none));
    } catch (error) {
      tail.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
    }
  };
  tail.append(el('p', { class: 'status' }, '加载中…'));
  list.replaceChildren(tail);
  await next('');
}
