/**
 * Adding a watch of a whole page, a feed or a data interface (`/new/whole`), for what the picker of add.ts cannot do.
 * The URL comes from the box or from the page's fragment (`/new/whole#u=<encoded url>`, as add.ts passes it on, with
 * `&type=` where it answered data instead of a page, which chooses the data source: a fragment never reaches a server). A URL from the fragment only fills the box, with its host shown, and the fragment
 * leaves the address bar and history: nothing is fetched until the owner taps "预览" (a link anyone can send must not
 * make the Worker request a URL by being opened). "预览" asks PreviewWatch
 * for every stage of the pipeline: the fetch, the health gate, and the page's blocks. Tapping a block adds its
 * selector to the include list ("只看这些") or the exclude list ("排除这些"), and the preview runs again from the Worker's
 * stored fetch, so the owner sees the normalized lines that will be compared before saving. Another address starts
 * over, and what could not be read is saved only when the owner says so once more. A landmark block (a nav,
 * the page's header or footer) says that it does not count unless picked. "保存" creates the watch once the owner has
 * typed its name: the name goes into the owner's tasks in Tasks, so it is never derived from the URL (a shared link's
 * host is text the owner did not write, and a name copied from the URL would put the watched site into a task).
 *
 * The preview area is not a live region (it is rebuilt on every tap); a short status line says what changed.
 */
import { toJsonString } from '@ziyixi/proto/protobuf';
import { FailureReason, WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { PreviewBlock, PreviewWatchResponse } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import { button, el, fill, kitButton, segmented, textField, toast, type Child } from '@ziyixi/ui-dom';
import { fullAddress, hostOf, openFailureText, sharedUrl, watchIdOf, when } from '../format.ts';
import { emptyDraft, fileRefusal, settingsForm, sourceFor, watchOf, type Draft } from '../settings.ts';
import type { ViewContext } from '../app.ts';

/** Lines the preview shows. */
const PREVIEW_LINES = 60;
/** The name a preview sends while the owner has typed none (Watch requires one; a preview saves nothing). */
const PREVIEW_NAME = '新监视';

type PreviewResult = Awaited<ReturnType<typeof api.previewWatch>>;

const failed = (preview: PreviewResult): boolean => preview.failure !== FailureReason.UNSPECIFIED;

function previewFailure({ failure, fetch }: PreviewResult): string {
  const file = failure === FailureReason.WRONG_CONTENT_TYPE ? fileRefusal(fetch?.mimeType ?? '') : null;
  return file ?? openFailureText(failure, fetch);
}

/** Changes the data source to the one that reads what the address answered; null: there is no other one. */
function sourceButton(preview: PreviewResult, draft: Draft, changed: () => void): HTMLElement | null {
  const source = sourceFor(preview.fetch?.mimeType ?? '');
  if (preview.failure !== FailureReason.WRONG_CONTENT_TYPE || source === null || source === draft.source) return null;
  const name = { html: '网页文字', feed: '订阅源', json: 'JSON 接口' }[source];
  const change = () => {
    // The browser opens pages only.
    Object.assign(draft, { source, ...(source === 'html' ? {} : { fetcher: 'http' }) });
    changed();
  };
  return el('div', { class: 'row' }, kitButton(`数据来源改成“${name}”`, change, { size: 's' }));
}

/** Whether to save what the last preview could not read: only when the owner says so. */
async function saveAnyway(ctx: ViewContext, last: PreviewResult | null): Promise<boolean> {
  if (last === null || !failed(last)) return true;
  const body = `刚才预览：${previewFailure(last)}。`;
  return ctx.host.confirm({ title: '现在读不到，仍然保存？', body, confirmLabel: '仍然保存' });
}

/** The preview's summary line of the fetch. */
function fetchLine(preview: PreviewWatchResponse): string {
  const fetch = preview.fetch;
  if (fetch === undefined) return '';
  const parts = [fetch.httpStatus === 0 ? '无应答' : `HTTP ${String(fetch.httpStatus)}`];
  if (fetch.mimeType !== '') parts.push(fetch.mimeType);
  if (fetch.charset !== '') parts.push(fetch.metaCharset ? `${fetch.charset}（来自 meta）` : fetch.charset);
  if (fetch.redirectCount > 0) parts.push(`跳转 ${String(fetch.redirectCount)} 次`);
  if (fetch.markdown) parts.push('网站返回了 Markdown（无法按区块选择）');
  if (fetch.cached) parts.push(`使用 ${when(fetch.fetchTime)} 的抓取，${when(fetch.nextFetchTime)} 后可重新抓取`);
  if (!fetch.robotsAllowed) parts.push('robots.txt 不允许');
  return parts.join(' · ');
}

type PickMode = 'include' | 'exclude';

/** Adds the block's selector to the mode's list (and takes it off the other), or takes it off when it is there. */
function toggleSelector(draft: Draft, mode: PickMode, selector: string): void {
  const list = mode === 'include' ? draft.include : draft.exclude;
  const other = mode === 'include' ? draft.exclude : draft.include;
  const at = list.indexOf(selector);
  if (at >= 0) list.splice(at, 1);
  else {
    list.push(selector);
    const elsewhere = other.indexOf(selector);
    if (elsewhere >= 0) other.splice(elsewhere, 1);
  }
}

/** A page block as a button that picks it, marked counted or dropped, landmark, included or excluded. */
function blockButton(block: PreviewBlock, draft: Draft, toggle: (block: PreviewBlock) => void): HTMLButtonElement {
  const included = draft.include.includes(block.selector);
  const excluded = draft.exclude.includes(block.selector);
  const classes = [
    'block',
    block.counted ? 'counted' : 'dropped',
    block.landmark ? 'landmark' : '',
    included ? 'included' : '',
    excluded ? 'excluded' : '',
  ].filter((name) => name !== '');
  const node = button('', () => toggle(block), {
    class: classes.join(' '),
    title: block.selector,
    'aria-pressed': String(included || excluded),
  });
  fill(
    node,
    el('span', { class: 'tag' }, `<${block.tag}>`),
    block.landmark
      ? el('span', { class: 'note' }, block.counted ? '导航/页眉区，已选入' : '导航/页眉区，默认不计入')
      : null,
    el('span', { class: 'text' }, block.text),
  );
  return node;
}

/** The preview's sections: the fetch, the health gate, the values read, the blocks, the items and the lines. */
function previewChildren(
  preview: PreviewResult,
  draft: Draft,
  { picks, blocks, source }: Readonly<Record<'picks' | 'source', Child> & { blocks: readonly HTMLElement[] }>,
): Child[] {
  const selected = [
    ...draft.include.map((selector) => `只看 ${selector}`),
    ...draft.exclude.map((selector) => `排除 ${selector}`),
  ];
  return [
    el('p', { class: 'muted' }, fetchLine(preview)),
    failed(preview) ? el('p', { class: 'warn' }, `健康检查未通过：${previewFailure(preview)}`) : null,
    source,
    preview.numberValue !== '' ? el('p', {}, `读到的数值：${preview.numberValue}`) : null,
    preview.availability !== '' ? el('p', {}, `供货状态：${preview.availability}`) : null,
    blocks.length > 0 ? el('h2', {}, '页面区块（点按选择）') : null,
    blocks.length > 0 ? el('div', { class: 'row' }, picks) : null,
    selected.length > 0 ? el('ul', { class: 'selected' }, ...selected.map((text) => el('li', {}, text))) : null,
    blocks.length > 0 ? el('div', { class: 'blocks' }, ...blocks) : null,
    preview.items.length > 0 ? el('h2', {}, `条目（${String(preview.items.length)}）`) : null,
    preview.items.length > 0
      ? el('ul', { class: 'lines' }, ...preview.items.slice(0, PREVIEW_LINES).map((item) => el('li', {}, item.text)))
      : null,
    el(
      'h2',
      {},
      `将比较的内容（${String(preview.normalizedLines.length)} 行${preview.linesTruncated ? '，已截断' : ''}）`,
    ),
    el(
      'ul',
      { class: 'lines normalized' },
      ...preview.normalizedLines.slice(0, PREVIEW_LINES).map((line) => el('li', {}, line)),
    ),
    preview.maskedTokenCount > 0
      ? el('p', { class: 'hint' }, `已遮盖 ${String(preview.maskedTokenCount)} 处相对时间、时间戳或随机串`)
      : null,
  ];
}

/** The status line after a preview: the failed gate, or how many lines it compares and blocks are picked. */
function previewStatus(preview: PreviewResult, draft: Draft): string {
  if (failed(preview)) return `健康检查未通过：${previewFailure(preview)}`;
  return `将比较 ${String(preview.normalizedLines.length)} 行，已选 ${String(draft.include.length + draft.exclude.length)} 个区块`;
}

function sharedNoteOf(shared: string): HTMLElement | null {
  if (shared === '') return null;
  return el(
    'p',
    { class: 'hint shared' },
    '分享来的网址，来自 ',
    el('strong', {}, hostOf(shared)),
    '。点“预览”才会抓取。',
  );
}

function addressBox(address: string): HTMLInputElement {
  const uri = el('input', {
    type: 'url',
    inputmode: 'url',
    placeholder: 'https://…',
    'aria-label': '网址',
    autocapitalize: 'none',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  uri.value = address;
  return uri;
}

/** The box and its button as a form: Enter in the box is a press of the button. */
function addressRow(uri: HTMLInputElement, open: HTMLButtonElement, submit: () => void): HTMLElement {
  open.type = 'submit';
  const form = el('form', { class: 'row' }, textField(uri), open);
  form.noValidate = true;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  return form;
}

export function renderWhole(ctx: ViewContext): Promise<void> {
  const shared = sharedUrl(window.location.hash);
  const sharedType = new URLSearchParams(window.location.hash.slice(1)).get('type') ?? '';
  // The URL is in the form now: it leaves the address bar and the history entry.
  if (window.location.hash !== '') window.history.replaceState(null, '', '/new/whole');
  const draft: Draft = { ...emptyDraft(shared), source: sourceFor(sharedType) ?? 'html' };
  let pickMode: PickMode = 'include';
  let last: PreviewResult | null = null;

  const uri = addressBox(shared);
  const warning = el('p', { class: 'warn', hidden: true }, 'http 网址不加密：在设置里勾选“允许 http”后才能保存。');
  const previewButton = kitButton('预览', () => undefined, { kind: 'primary' });
  const refreshButton = kitButton('重新抓取', () => void runPreview(true), { size: 's', hidden: true });
  const result = el('section', { class: 'preview', 'aria-label': '预览' });
  const status = el('p', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
  const sharedNote = sharedNoteOf(shared);
  const save = kitButton('保存', () => void doSave(), { kind: 'primary', disabled: true });
  const form = settingsForm(draft, () => {
    // A change of what is read shows in the next preview; a change of the rest needs none.
    save.disabled = last === null;
  });
  const modes: readonly (readonly [PickMode, string])[] = [
    ['include', '只看这些'],
    ['exclude', '排除这些'],
  ];
  const picks = segmented('点选的块', modes, pickMode, (mode) => {
    pickMode = mode;
    picks.querySelectorAll('button').forEach((option, index) => {
      option.setAttribute('aria-pressed', String(modes[index]?.[0] === mode));
    });
  });

  uri.addEventListener('input', () => {
    draft.uri = uri.value.trim();
    warning.hidden = !draft.uri.startsWith('http:');
    // What was read and picked is another address's.
    last = null;
    Object.assign(draft, { include: [], exclude: [] });
    result.replaceChildren();
    status.textContent = '';
    refreshButton.hidden = true;
    save.disabled = true;
  });
  warning.hidden = !draft.uri.startsWith('http:');

  const toggleBlock = (block: PreviewBlock) => {
    toggleSelector(draft, pickMode, block.selector);
    void runPreview(false);
  };

  const renderResult = (preview: PreviewResult) => {
    const blocks = preview.blocks.map((block) => blockButton(block, draft, toggleBlock));
    const source = sourceButton(preview, draft, () => {
      form.sync();
      void runPreview(false);
    });
    fill(result, ...previewChildren(preview, draft, { picks, blocks, source }));
    status.textContent = previewStatus(preview, draft);
  };

  const runPreview = async (refresh: boolean) => {
    if (draft.uri === '') {
      toast('先输入网址', { tone: 'info' });
      return;
    }
    draft.uri = fullAddress(draft.uri);
    uri.value = draft.uri;
    const asked = draft.uri;
    previewButton.disabled = true;
    result.replaceChildren(
      el(
        'p',
        { class: 'status' },
        refresh ? '重新抓取中…（同一网址 15 分钟内只抓一次，同一网站两次抓取至少间隔 30 秒）' : '抓取中…',
      ),
    );
    try {
      // The preview needs a display name (a required field of Watch): a neutral one until the owner types theirs; the
      // form keeps it empty, so saving still asks for it.
      const preview = await api.previewWatch({
        watch: watchOf({ ...draft, displayName: draft.displayName.trim() === '' ? PREVIEW_NAME : draft.displayName }),
        refresh,
      });
      if (draft.uri !== asked) return;
      last = preview;
      renderResult(last);
      refreshButton.hidden = false;
      save.disabled = false;
    } catch (error) {
      if (draft.uri === asked) result.replaceChildren(el('p', { class: 'warn' }, errorMessage(error)));
    } finally {
      previewButton.disabled = false;
    }
  };

  // A create whose answer was lost is repeated with its ID; with anything changed it is another request.
  let sent = { requestId: '', watch: '' };
  const doSave = async () => {
    if (draft.displayName.trim() === '') {
      toast('先填写名称（会出现在 Tasks 任务里，不要填网址）', { tone: 'info' });
      form.element.querySelector<HTMLInputElement>('input[name="displayName"]')?.focus();
      return;
    }
    if (!(await saveAnyway(ctx, last))) return;
    save.disabled = true;
    const watch = watchOf(draft);
    const body = toJsonString(WatchSchema, watch);
    if (body !== sent.watch) sent = { requestId: newRequestId(), watch: body };
    const { requestId } = sent;
    try {
      const created = await withRetry(() => api.createWatch({ watch, requestId }));
      toast('已添加（同一网址 15 分钟内不会重复抓取）');
      ctx.go(`/watches/${watchIdOf(created.name)}`);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
      save.disabled = false;
    }
  };

  ctx.main.replaceChildren(
    el('h1', {}, '盯整页、订阅或数据接口'),
    addressRow(uri, previewButton, () => void runPreview(false)),
    ...(sharedNote === null ? [] : [sharedNote]),
    warning,
    refreshButton,
    status,
    result,
    el('details', { class: 'more-settings', open: true }, el('summary', {}, '设置'), form.element),
    el('div', { class: 'actions sticky' }, save),
  );
  return Promise.resolve();
}
