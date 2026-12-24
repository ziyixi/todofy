/**
 * One watch (`/watches/<id>`): its health (the last and next check, what failed, the failures in a row, the masked
 * changes, a pending confirmation, the site's backoff, shadow mode), its actions (check now, pause or resume, delete),
 * its settings (saved with SAVE_MASK and the etag: only what the form edits is written, and an edit made elsewhere
 * meanwhile is refused and the latest is loaded; what is typed and not saved stays while another button is used), its ignored lines with 取消忽略, and its changes, with the
 * suppressed ones and their "忽略这一行" (or 取消忽略 for a line already ignored). A watch of a picked block shows its
 * picture and 重新选, and has its own short settings (block.ts).
 */
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_State, WatchHealth_Outcome, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { api, conflictWatch, errorMessage, newRequestId, withRetry } from '../api.ts';
import { CheckNow } from '../check-now.ts';
import { el, emptyState, fill, kitButton, segmented, textField, toast } from '@ziyixi/ui-dom';
import { failureText, fullAddress, relative, watchState, when } from '../format.ts';
import { currentEvidence } from '../evidence.ts';
import { draftOf, sameSettings, SAVE_MASK, settingsForm, watchOf, type FormOptions } from '../settings.ts';
import type { ViewContext } from '../app.ts';
import { blockNow, blockOf, blockSettings, blockText, pickAgain } from './block.ts';
import { changeCard, listPages, setIgnored } from './changes.ts';
import { lastCheck } from './watches.ts';

const FILTERS: readonly (readonly [string, string])[] = [
  ['', '全部'],
  ['state = NEW', '新'],
  ['state = PENDING_CONFIRMATION', '待确认'],
  ['state = SUPPRESSED', '已过滤'],
];

/** The failures in a row since when, and the last one's reason; null without any. */
function failureFact(health: Watch['health']): readonly [string, string] | null {
  const count = health?.consecutiveFailureCount ?? 0;
  if (count <= 0) return null;
  return [
    '连续失败',
    `${String(count)} 次，自 ${when(health?.failureStartTime)}：${failureText(health?.lastFailure ?? 0, health?.lastHttpStatus ?? 0)}`,
  ];
}

/** The watch's facts: its URL, the last and next check, the failures in a row, backoff, masked changes, shadow mode. */
function healthFacts(watch: Watch, now: number): (readonly [string, string])[] {
  const health = watch.health;
  const block = blockOf(watch);
  const facts: (readonly [string, string])[] = [
    ['网址', watch.uri],
    ...(block === null ? [] : [['盯的是', blockText(block)] as const]),
    ['上次检查', lastCheck(watch, now)],
    [
      '下次检查',
      health?.nextCheckTime === undefined
        ? '暂停中'
        : `${when(health.nextCheckTime)}（${relative(health.nextCheckTime, now)}）`,
    ],
  ];
  const failures = failureFact(health);
  if (failures) facts.push(failures);
  if (health?.backoffEndTime !== undefined) facts.push(['网站要求放慢', `直到 ${when(health.backoffEndTime)}`]);
  if ((health?.maskedChangeCount ?? 0) > 0)
    facts.push(['被遮盖的变化', `${String(health?.maskedChangeCount ?? 0)} 次（相对时间、时间戳等）`]);
  if (watch.shadowMode) facts.push(['影子模式', `到 ${when(watch.shadowEndTime)}`]);
  return facts;
}

/** Says why an action failed; one refused because the watch changed elsewhere loads the latest, as its message says. */
function failed(error: unknown, reload: () => void): void {
  toast(errorMessage(error), { tone: 'danger' });
  if (conflictWatch(error) !== null) reload();
}

/**
 * Runs one of the watch's actions, says it is done and goes on. Its whole row waits meanwhile: another press would carry
 * the etag this one changes. The row comes back when the action fails.
 */
async function act(
  row: HTMLElement,
  run: (requestId: string) => Promise<unknown>,
  { done, then, reload }: { readonly done: string; readonly then: () => void; readonly reload: () => void },
): Promise<void> {
  const buttons = [...row.querySelectorAll('button')].filter(({ disabled }) => !disabled);
  const wait = (disabled: boolean) => {
    for (const each of buttons) each.disabled = disabled;
  };
  const requestId = newRequestId();
  wait(true);
  try {
    await withRetry(() => run(requestId));
    toast(done);
    then();
  } catch (error) {
    wait(false);
    failed(error, reload);
  }
}

/** The watch's actions: check now, pause or resume, and delete (after the host confirms). */
function watchActions(
  ctx: ViewContext,
  watch: Watch,
  { name, reload, checks }: { readonly name: string; readonly reload: () => void; readonly checks: CheckNow },
): HTMLElement {
  const { etag } = watch;
  const row = el('div', { class: 'actions' });
  const [label, change] =
    watch.state === Watch_State.PAUSED ? (['恢复', api.resumeWatch] as const) : (['暂停', api.pauseWatch] as const);
  const again = { done: `已${label}`, then: reload, reload };
  fill(
    row,
    checks.button(watch),
    kitButton(label, () => void act(row, (requestId) => change({ name, etag, requestId }), again), { size: 's' }),
    blockOf(watch) === null ? null : pickAgain(ctx, watch),
    kitButton(
      '删除',
      () => {
        const question = {
          title: `删除“${watch.displayName}”？`,
          body: '它的全部变化记录也会删除。',
          confirmLabel: '删除',
          danger: true,
        };
        const leave = { done: '已删除', then: () => ctx.go('/watches'), reload };
        void ctx.host.confirm(question).then((yes) => {
          if (yes) void act(row, (requestId) => api.deleteWatch({ name, etag, requestId }), leave);
        });
      },
      { kind: 'danger-quiet', size: 's' },
    ),
  );
  return row;
}

/** The settings section while it is shown. */
interface SettingsSection {
  readonly edited: boolean;
  /**
   * Takes the watch as it is stored now under what the owner typed and has not saved, or under a box that has the focus.
   * Settings changed elsewhere meanwhile are not taken: saving is refused then, and loads them. False when they were
   * and nothing was typed: the section is drawn again.
   */
  readonly take: (watch: Watch) => boolean;
}

/** The settings section: the URL and the form, saved with SAVE_MASK; a conflict loads the latest. */
function renderSettings(
  settings: HTMLElement,
  watch: Watch,
  { reload, onUnignore }: FormOptions & { readonly reload: (saved: boolean) => Promise<void> },
): SettingsSection {
  const draft = draftOf(watch);
  let edited = false;
  const edit = () => {
    edited = true;
  };
  const form = settingsForm(draft, edit, { onUnignore });
  const uri = el('input', { type: 'url', 'aria-label': '网址', autocapitalize: 'none', spellcheck: 'false' });
  uri.value = draft.uri;
  uri.addEventListener('input', () => {
    draft.uri = uri.value.trim();
    edit();
  });
  const store = async () => {
    // An ID per save (its own retry repeats it): another save is another request.
    const requestId = newRequestId();
    draft.uri = fullAddress(draft.uri);
    uri.value = draft.uri;
    // Only what the form edits (SAVE_MASK): a field it does not show, and the ignored lines, stay as stored.
    const update = { watch: watchOf(draft), updateMask: { paths: [...SAVE_MASK] }, requestId };
    try {
      await withRetry(() => api.updateWatch(update));
      toast('已保存');
      await reload(true);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
      if (conflictWatch(error) !== null) await reload(true);
    }
  };
  const save = kitButton(
    '保存设置',
    () => {
      save.disabled = true;
      void store().finally(() => {
        save.disabled = false;
      });
    },
    { kind: 'primary' },
  );
  settings.replaceChildren(
    el('summary', {}, '设置'),
    textField(uri, { label: '网址' }),
    form.element,
    el('div', { class: 'actions' }, save),
  );
  return {
    get edited() {
      return edited;
    },
    take: (stored) => {
      if (!sameSettings(draft.base ?? stored, stored)) return edited;
      Object.assign(draft, { base: stored, etag: stored.etag, ignoredLines: draftOf(stored).ignoredLines });
      form.syncIgnored();
      return true;
    },
  };
}

export async function renderDetail(ctx: ViewContext, id = ''): Promise<() => void> {
  const name = `watches/${id}`;
  let filter = '';
  const head = el('div', {});
  const evidence = el('section', { 'aria-label': '最近抓取的页面' });
  const changes = el('section', { class: 'list', 'aria-label': '变化' });
  const tabs = el('div', { class: 'row filters' });
  const settings = el('details', { class: 'more-settings' }, el('summary', {}, '设置'));
  const page = [head, evidence, settings, el('h2', {}, '变化'), tabs, changes];
  ctx.main.replaceChildren(...page);

  let ignoredLines: readonly string[] = [];
  const loadChanges = async () => {
    tabs.replaceChildren(
      segmented('显示哪些变化', FILTERS, filter, (value) => {
        filter = value;
        void loadChanges();
      }),
    );
    await listPages(changes, (pageToken) => api.listChanges({ parent: name, filter, pageSize: 50, pageToken }), {
      none: '没有变化',
      card: (change) =>
        changeCard(ctx, change, {
          showWatch: false,
          ignorable: change.state === Change_State.SUPPRESSED || change.shadow,
          ignoredLines,
          onChange: () => void load(),
        }),
    });
  };

  const checks = new CheckNow({ host: ctx.host, shown: () => head.isConnected, redraw: () => void load() });
  const renderHead = (watch: Watch) => {
    const state = watchState(watch);
    const facts = healthFacts(watch, ctx.host.now());
    const block = blockOf(watch);
    fill(
      head,
      el(
        'div',
        { class: 'row' },
        el('h1', {}, watch.displayName),
        el('span', { class: `chip ${state.tone}` }, state.label),
      ),
      block === null ? null : blockNow(watch, block),
      el('dl', { class: 'facts' }, ...facts.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)])),
      watch.health?.pendingConfirmation === true
        ? el('p', { class: 'hint' }, '有一个变化，约 1 分钟后再打开一次确认。')
        : null,
      watchActions(ctx, watch, { name, reload: () => void load(), checks }),
    );
  };

  const onUnignore = async (line: string) => {
    try {
      await setIgnored(name, line, false);
      toast('已取消忽略这一行');
      await load();
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
  };
  let section: SettingsSection | null = null;
  let opened = false;
  /** What stands there instead of the page of a watch that could not be read at all. */
  let nothing: HTMLElement | null = null;
  /** A watch that was shown stays when it cannot be read again. */
  const unreadable = (message: string) => {
    if (section !== null) {
      if (head.isConnected) toast(message, { tone: 'danger' });
      return;
    }
    if (!head.isConnected && nothing?.isConnected !== true) return;
    nothing = emptyState(
      message,
      '',
      kitButton('看所有监视', () => ctx.go('/watches'), { size: 's' }),
    );
    ctx.main.replaceChildren(nothing);
  };
  /** Reads the watch again; `saved` draws its settings afresh, any other action keeps what is typed there. */
  const load = async (saved = false) => {
    try {
      const watch = await api.getWatch({ name });
      ignoredLines = watch.normalize?.ignoredLines ?? [];
      renderHead(watch);
      if (nothing?.isConnected === true) ctx.main.replaceChildren(...page);
      if (saved || section?.take(watch) !== true) {
        const block = blockOf(watch);
        section =
          block === null
            ? renderSettings(settings, watch, { reload: load, onUnignore })
            : blockSettings(settings, [watch, block], { reload: load, onUnignore });
      }
      evidence.replaceChildren(currentEvidence(watch.latestSnapshot));
      await loadChanges();
      // The first check of what it reads, new or picked again, is a minute away: what it finds shows by itself too.
      const unread = (watch.health?.lastOutcome ?? 0) === WatchHealth_Outcome.UNSPECIFIED;
      if ((!opened || saved) && watch.state === Watch_State.ACTIVE && unread) void checks.follow(watch);
      opened = true;
    } catch (error) {
      unreadable(errorMessage(error));
    }
  };
  await load();
  return () => {
    if (!section?.edited) void load();
  };
}
