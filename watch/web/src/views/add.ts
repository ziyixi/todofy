/**
 * Picking what to watch on a page (`/new`, ../../../docs/design.md §9): the Worker opens the page in a browser and
 * answers a picture of it and the place of every block (CapturePage), the glass goes over the picture, and each block
 * that is clicked becomes a watch of its own. Nothing of the page itself is loaded here.
 *
 * `/new#u=<encoded url>` (the phone's share sheet, a bookmarklet) only fills the box, with its host shown, and leaves
 * the address bar: a link anyone can send must not make the Worker open a page. `/new?watch=<id>` picks the block of an
 * existing watch again; it opens that watch's own page at once, which the Worker visits anyway.
 */
import { create, toJsonString } from '@ziyixi/proto/protobuf';
import { FailureReason, WatchSchema, type FetchPolicy, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { CapturePageResponse } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { checkbox, el, fill, kitButton, kitLink, textField, toast } from '@ziyixi/ui-dom';
import { api, conflictWatch, errorMessage, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { fullAddress, hostOf, ms, openFailureText, sharedUrl, watchIdOf, when } from '../format.ts';
import { fly } from '../picker/crop.ts';
import type { Routine } from '../picker/fields.ts';
import { blockAt, shotOf, type Shot } from '../picker/geometry.ts';
import { Glass, howToPick } from '../picker/glass.ts';
import { PickPanel } from '../picker/panel.ts';
import {
  FIRST_ROUTINE,
  maskOf,
  pickInit,
  pickOf,
  routineInit,
  routineOf,
  storedPick,
  type Pick,
} from '../picker/picks.ts';
import { fileRefusal } from '../settings.ts';

/** Opening a page usually takes less. */
const SLOW_MS = 20_000;
/** More pixels of the page than a page usually has: the picture ends there. */
const CUT = '网页很长，只拍了上面这一段';

/** The page a watch is picked on. */
interface Page {
  readonly uri: string;
  readonly allowHttp: boolean;
  /** The watch whose block is picked again. */
  readonly watch: Watch | null;
  /** Picks apply to one picture. Its interval and notification preference apply to the address. */
  picked?: number;
  routine?: Routine;
}

/** Why there is no picture, and what can be done instead. */
function refusal(ctx: ViewContext, { uri, watch }: Page, { failure, fetch }: CapturePageResponse): HTMLElement {
  const type = failure === FailureReason.WRONG_CONTENT_TYPE ? (fetch?.mimeType ?? '') : null;
  // A PDF, a picture, a calendar: no data source reads it.
  const file = type === null ? null : fileRefusal(type);
  const data = type === null ? null : '这个网址不是网页，是一份数据';
  const why = file ?? data ?? openFailureText(failure, fetch);
  const on = () => {
    // Another watch of the same page would leave the one that lost its block failing.
    if (watch !== null) return backTo(ctx, watch);
    if (file !== null) return null;
    const label = type === null ? '改成盯整页文字' : '当成数据来盯';
    return kitButton(label, () => ctx.go(wholePath(uri, type ?? '')), { size: 's' });
  };
  return refused(why, on());
}

const refused = (why: string, on: HTMLElement | null): HTMLElement =>
  el('div', { class: 'pick-refusal' }, el('p', { class: 'warn' }, why), on);

const backTo = (ctx: ViewContext, watch: Watch): HTMLElement =>
  kitButton('回到这个监视', () => ctx.go(`/${watch.name}`), { size: 's' });

/** `/new/whole` with the address in it, and the media type it answered where that was no page. */
function wholePath(uri: string, mimeType = ''): string {
  const type = mimeType === '' ? '' : `&type=${encodeURIComponent(mimeType)}`;
  return uri === '' ? '/new/whole' : `/new/whole#u=${encodeURIComponent(uri)}${type}`;
}

/** Creates a watch of each pick, one after another; answers the ones made and the ones left, with the first error. */
class Creator {
  /** A create whose answer was lost is repeated with its ID; with anything changed it is another request. */
  private readonly sent = new Map<string, string>();

  async run(watches: readonly Watch[]): Promise<{ readonly names: string[]; readonly error: unknown }> {
    const names: string[] = [];
    for (const watch of watches) {
      const body = toJsonString(WatchSchema, watch);
      const requestId = this.sent.get(body) ?? newRequestId();
      this.sent.set(body, requestId);
      try {
        const { name } = await withRetry(() => api.createWatch({ watch, requestId }));
        names.push(name);
      } catch (error) {
        return { names, error };
      }
    }
    return { names, error: null };
  }
}

/** The picture with the glass on it and the panel beside it. */
class Picker {
  readonly stage = el('div', { class: 'pick-view', tabindex: '0', role: 'group', 'aria-label': '网页的画面' });
  readonly side = el('div', { class: 'pick-side' });
  private readonly ctx: ViewContext;
  private readonly page: Page;
  private readonly creator = new Creator();

  constructor(ctx: ViewContext, page: Page) {
    this.ctx = ctx;
    this.page = page;
  }

  show(shot: Shot): void {
    const { watch, uri } = this.page;
    let panel: PickPanel | null = null;
    const glass = new Glass(shot, `${shot.title === '' ? hostOf(uri) : shot.title}的画面`, (index, from) => {
      const look = panel?.pick(index)?.querySelector('.pick-look') ?? null;
      if (look !== null) fly(shot, blockAt(shot, index), [from, look]);
    });
    fill(this.stage, glass.element);
    this.stage.addEventListener('scroll', () => glass.placeTag());
    const [found] = shot.found;
    const known = watch !== null && shot.sure && found !== undefined;
    panel = new PickPanel({
      shot,
      single: watch !== null,
      picks: known ? [storedPick(shot, watch, found)] : [],
      routine: this.page.routine ?? (watch === null ? FIRST_ROUTINE : routineOf(watch)),
      onRoutine: (routine) => {
        this.page.routine = routine;
      },
      hints:
        watch === null
          ? { title: '这一页里像是会变的', blocks: shot.likely }
          : { title: '可能是这几块，点一下就接上', blocks: shot.found },
      saveLabel: (count) => (watch !== null ? '就盯这一块' : count > 1 ? `开始盯这 ${String(count)} 块` : '开始盯'),
      pickOf: (index, taken) => (watch === null ? pickOf(shot, index, taken) : storedPick(shot, watch, index)),
      onPicks: (pins) => {
        glass.pins(pins);
        this.page.picked = pins.length;
      },
      onShow: (index) => glass.show(index),
      onSave: (picks, routine) => {
        if (panel === null) return;
        panel.busy(true);
        const saved =
          watch === null ? this.create(shot, panel, [picks, routine]) : this.update(watch, shot, [picks, routine]);
        void saved.finally(() => panel?.busy(false));
      },
      say: (message) => toast(message, { tone: 'info' }),
    });
    fill(this.side, panel.element);
    // A watch's own block is found on the next picture too.
    this.page.picked = 0;
    if (known) glass.show(found);
  }

  private async create(
    shot: Shot,
    panel: PickPanel,
    [picks, routine]: readonly [readonly Pick[], Routine],
  ): Promise<void> {
    const { uri, allowHttp } = this.page;
    const watches = picks.map((pick) =>
      create(WatchSchema, { uri, fetchPolicy: { allowHttp }, ...routineInit(routine), ...pickInit(shot, pick) }),
    );
    const { names, error } = await this.creator.run(watches);
    const [first] = names;
    if (error !== null) {
      panel.keep(picks.slice(names.length));
      toast(`${names.length > 0 ? `已存下 ${String(names.length)} 块，` : ''}${errorMessage(error)}`, {
        tone: 'danger',
      });
      return;
    }
    toast('开始盯了');
    this.ctx.go(first !== undefined && names.length === 1 ? `/watches/${watchIdOf(first)}` : '/watches');
  }

  private async update(watch: Watch, shot: Shot, [picks, routine]: readonly [readonly Pick[], Routine]): Promise<void> {
    const [pick] = picks;
    if (pick === undefined) return;
    const init = { ...routineInit(routine), ...pickInit(shot, pick) };
    const requestId = newRequestId();
    const next = create(WatchSchema, { name: watch.name, etag: watch.etag, ...init });
    try {
      await withRetry(() => api.updateWatch({ watch: next, updateMask: { paths: maskOf(init) }, requestId }));
      toast('接上了');
      this.ctx.go(`/watches/${watchIdOf(watch.name)}`);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
      if (conflictWatch(error) !== null) this.ctx.go(`/new?watch=${watchIdOf(watch.name)}`);
    }
  }
}

const policyOf = ({ watch, allowHttp }: Page): Partial<FetchPolicy> =>
  watch?.fetchPolicy === undefined ? { allowHttp } : { ...watch.fetchPolicy };

/** Another picture of the page: the owner is asked first when that drops what was picked. */
async function canReplace(ctx: ViewContext, picked: number): Promise<boolean> {
  const question = {
    title: '重新拍一张？',
    body: `选好的 ${String(picked)} 块要在新的画面上重新选。`,
    confirmLabel: '重新拍',
  };
  return picked === 0 || (await ctx.host.confirm(question));
}

async function takeAgain(ctx: ViewContext, body: HTMLElement, page: Page): Promise<void> {
  if ((await canReplace(ctx, page.picked ?? 0)) && body.isConnected) await openPage(ctx, body, page, true);
}

/** What the page answers; in words, why no answer came. */
function capture(page: Page, refresh: boolean): Promise<CapturePageResponse | string> {
  const { allowHttp = false, ignoreRobots = false } = policyOf(page);
  const asked = {
    uri: page.uri,
    fetchPolicy: { allowHttp, ignoreRobots },
    requestLocale: page.watch?.requestLocale ?? '',
    watch: page.watch?.name ?? '',
    refresh,
  };
  return api.capturePage(asked).catch((error: unknown) => errorMessage(error));
}

/** Opens a page and shows it to pick from in `body`; with `refresh`, what stands there stays when it does not open. */
async function openPage(ctx: ViewContext, body: HTMLElement, page: Page, refresh = false): Promise<void> {
  const said = el('p', { class: 'status', role: 'status' }, '正在云端打开网页，一般要十几秒…');
  const slow = setTimeout(() => {
    said.textContent = '这个网页比较慢，还在等它显示完…';
  }, SLOW_MS);
  const before = refresh ? [...body.childNodes] : [];
  const top = body.querySelector('.pick-view')?.scrollTop ?? 0;
  const back = (why: string) => {
    fill(body, ...before);
    const view = body.querySelector('.pick-view');
    if (view !== null) view.scrollTop = top;
    toast(why, { tone: 'danger' });
  };
  fill(body, el('div', { class: 'pick-wait' }, said));
  const answer = await capture(page, refresh);
  clearTimeout(slow);
  // The owner left, or opened another address meanwhile: this answer is not waited for.
  if (!said.isConnected) return;
  if (typeof answer === 'string') {
    if (refresh) back(answer);
    else fill(body, refused(answer, page.watch === null ? null : backTo(ctx, page.watch)));
    return;
  }
  if (answer.failure !== FailureReason.UNSPECIFIED) {
    if (refresh) back(openFailureText(answer.failure, answer.fetch));
    else fill(body, refusal(ctx, page, answer));
    return;
  }
  const next = answer.fetch?.nextFetchTime;
  const picker = new Picker(ctx, page);
  const again = kitLink('重新拍', () => {
    if ((ms(next) ?? 0) <= ctx.host.now()) void takeAgain(ctx, body, page);
    else toast(`同一个网页 15 分钟内只开一次，${when(next)} 后可以重新拍`, { tone: 'info' });
  });
  const about = [answer.title, answer.truncated ? CUT : '', `拍于 ${when(answer.fetch?.fetchTime)}`];
  const bar = el('p', { class: 'pick-about' }, el('span', {}, about.filter((text) => text !== '').join(' · ')), again);
  fill(body, el('div', { class: 'pick' }, el('section', { class: 'pick-stage' }, bar, picker.stage), picker.side));
  picker.show(shotOf(answer));
}

/** The address box: opening the page is always a press of its button. */
function addressForm(ctx: ViewContext, shared: string, body: HTMLElement): HTMLElement {
  const uri = el('input', {
    type: 'url',
    inputmode: 'url',
    placeholder: 'https://…',
    'aria-label': '网址',
    autocapitalize: 'none',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  uri.value = shared;
  let allowHttp = false;
  const plain = checkbox({
    checked: false,
    text: '这个网址不加密，照样打开',
    onChange: (checked) => {
      allowHttp = checked;
    },
  });
  const typed = () => {
    plain.hidden = !uri.value.trim().startsWith('http:');
  };
  uri.addEventListener('input', typed);
  typed();
  const open = kitButton('打开网页', () => undefined, { kind: 'primary' });
  open.type = 'submit';
  const form = el('form', { class: 'pick-address' }, textField(uri), open, plain);
  form.noValidate = true;
  let current: Page | undefined;
  async function reopen(address: string, plain: boolean) {
    if (!(await canReplace(ctx, current?.picked ?? 0)) || !body.isConnected) return;
    const page: Page = { uri: address, allowHttp: plain, watch: null };
    if (current?.uri === address && current.routine) page.routine = current.routine;
    current = page;
    await openPage(ctx, body, page);
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const address = fullAddress(uri.value);
    if (address === '') {
      toast('先填网址', { tone: 'info' });
      return;
    }
    uri.value = address;
    open.disabled = true;
    // The tick stays under an address that needs none: it counts only for one without encryption.
    const plainAddress = allowHttp && address.startsWith('http:');
    void reopen(address, plainAddress).finally(() => {
      open.disabled = false;
    });
  });
  const whole = kitLink('盯整页、订阅或数据接口', () => ctx.go(wholePath(uri.value.trim())));
  form.append(whole);
  return form;
}

export async function renderAdd(ctx: ViewContext): Promise<void> {
  const again = new URLSearchParams(window.location.search).get('watch');
  const shared = sharedUrl(window.location.hash);
  // The URL is in the box now: it leaves the address bar and the history entry.
  if (window.location.hash !== '') window.history.replaceState(null, '', '/new');
  const body = el('div', { class: 'pick-body' });
  if (again !== null) {
    ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '重新选要盯的那一块'), body);
    try {
      const watch = await api.getWatch({ name: `watches/${again}` });
      await openPage(ctx, body, { uri: watch.uri, allowHttp: false, watch });
    } catch (error) {
      const others = kitButton('看所有监视', () => ctx.go('/watches'), { size: 's' });
      fill(body, refused(errorMessage(error), others));
    }
    return;
  }
  fill(
    body,
    el(
      'div',
      { class: 'pick-wait' },
      shared === ''
        ? null
        : el('p', { class: 'shared' }, '分享来的网址，来自 ', el('strong', {}, hostOf(shared)), '。'),
      el('p', { class: 'status' }, `先打开网页。${howToPick()}`),
    ),
  );
  ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '添加监视'), addressForm(ctx, shared, body), body);
}
