/**
 * A watch's settings as a form (adding and editing): a plain Draft the inputs edit, read from a Watch and written back
 * as one. The form offers what v1 supports: the source kinds, the include and exclude selectors (filled by the block
 * picker of views/add.ts), whether landmarks count, the masks (numbers too, or none of the defaults), the triggers, the
 * confirmation, the interval, the notify policy, shadow mode, the two fetch rules the owner may relax (http with a
 * warning, robots.txt), and the ignored lines, each with its 取消忽略.
 *
 * A Draft keeps the Watch it was read from (`base`): `watchOf` writes the edits over a copy of it, so a field the form
 * does not show (stability.confirm_delay_minutes, AnyChangeTrigger.min_changed_percent, ai.intent, ...) survives a
 * save. The watch page saves with SAVE_MASK, the fields the form edits, and never the ignored lines (the drawer and
 * 取消忽略 write those on their own).
 */
import { clone, create, equals } from '@ziyixi/proto/protobuf';
import {
  AnyChangeTriggerSchema,
  AvailabilityTriggerSchema,
  EmbeddedSource_Kind,
  EmbeddedSourceSchema,
  FeedSourceSchema,
  FetchPolicySchema,
  HtmlSourceSchema,
  JsonSourceSchema,
  NewItemTriggerSchema,
  NormalizeOptionsSchema,
  NumberTriggerSchema,
  StabilitySchema,
  TextTriggerSchema,
  TriggerSchema,
  Watch_Fetcher,
  Watch_NotifyPolicy,
  Watch_PauseReason,
  Watch_State,
  WatchSchema,
  WatchSourceSchema,
  type Watch,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { checkbox, el, fill, kitLink, selectField, textField, type Child } from '@ziyixi/ui-dom';
import { INTERVALS } from './format.ts';

/** The update_mask of the settings form's save (AIP-134): what it edits, and the etag (AIP-154). */
export const SAVE_MASK: readonly string[] = [
  'display_name',
  'uri',
  'source',
  'trigger',
  'normalize.mask_numbers',
  'normalize.disable_default_masks',
  'stability.skip_confirmation',
  'check_interval_minutes',
  'notify_policy',
  'request_locale',
  'fetcher',
  'fetch_policy',
  'shadow_mode',
  'etag',
];

export type SourceKind = 'html' | 'feed' | 'json' | 'embedded';
export type TriggerKind =
  | 'any_change'
  | 'text_appears'
  | 'text_disappears'
  | 'new_item'
  | 'number'
  | 'availability'
  /** Set elsewhere: shown, and kept as it is. */
  | 'date';

export interface Draft {
  name: string;
  etag: string;
  displayName: string;
  uri: string;
  source: SourceKind;
  fetcher: 'http' | 'browser';
  include: string[];
  exclude: string[];
  keepLinks: boolean;
  keepLandmarks: boolean;
  maskNumbers: boolean;
  disableDefaultMasks: boolean;
  jsonPath: string;
  embedded: 'json_ld' | 'next_data';
  trigger: TriggerKind;
  minLines: number;
  text: string;
  minItems: number;
  upper: string;
  lower: string;
  changePercent: number;
  label: string;
  onlyWhenAvailable: boolean;
  skipConfirmation: boolean;
  interval: number;
  /** 自动化 makes a task of what is worth it; off, changes stay in the change inbox and the morning brief. */
  told: boolean;
  shadow: boolean;
  allowHttp: boolean;
  ignoreRobots: boolean;
  ignoredLines: string[];
  locale: string;
  /** The stored watch the draft was read from (null for a new one): what the form does not show is kept from it. */
  base: Watch | null;
}

export function emptyDraft(uri = ''): Draft {
  return {
    name: '',
    etag: '',
    displayName: '',
    uri,
    source: 'html',
    fetcher: 'http',
    include: [],
    exclude: [],
    keepLinks: false,
    keepLandmarks: false,
    maskNumbers: false,
    disableDefaultMasks: false,
    jsonPath: '',
    embedded: 'json_ld',
    trigger: 'any_change',
    minLines: 1,
    text: '',
    minItems: 1,
    upper: '',
    lower: '',
    changePercent: 0,
    label: '',
    onlyWhenAvailable: true,
    skipConfirmation: false,
    interval: 360,
    told: false,
    shadow: false,
    allowHttp: false,
    ignoreRobots: false,
    ignoredLines: [],
    locale: '',
    base: null,
  };
}

/** The data source that reads an answer of this media type; null: the type does not tell. */
export function sourceFor(mimeType: string): 'html' | 'feed' | 'json' | null {
  if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') return 'html';
  if (/[/+]xml$/.test(mimeType) || mimeType === 'application/feed+json') return 'feed';
  return /[/+]json$/.test(mimeType) ? 'json' : null;
}

/** Neither a page nor a feed or JSON. Plain text can still hold data the owner chooses to read. */
export function fileRefusal(mime: string): string | null {
  if (!mime || sourceFor(mime) !== null || /^text\/(?:plain|javascript|markdown)$/.test(mime)) return null;
  return '这个网址不是网页，是一个文件，盯不了';
}

type Source = NonNullable<Watch['source']>;
type Trigger = NonNullable<Watch['trigger']>;

const SOURCE_KINDS = ['feed', 'json', 'embedded'] as const;
const TRIGGER_KINDS = [
  ['textAppears', 'text_appears'],
  ['textDisappears', 'text_disappears'],
  ['newItem', 'new_item'],
  ['number', 'number'],
  ['availability', 'availability'],
  ['date', 'date'],
] as const;

/** The draft's HTML source fields. */
function htmlDraft(html: Source['html']) {
  return {
    include: [...(html?.includeSelectors ?? [])],
    exclude: [...(html?.excludeSelectors ?? [])],
    keepLinks: html?.keepLinks ?? false,
    keepLandmarks: html?.keepLandmarks ?? false,
  };
}

/** The draft's fetcher, source and normalize fields. */
function sourceDraft(watch: Watch) {
  const source = watch.source;
  return {
    fetcher: watch.fetcher === Watch_Fetcher.BROWSER ? ('browser' as const) : ('http' as const),
    source: SOURCE_KINDS.find((kind) => source?.[kind] !== undefined) ?? ('html' as const),
    ...htmlDraft(source?.html),
    maskNumbers: watch.normalize?.maskNumbers ?? false,
    disableDefaultMasks: watch.normalize?.disableDefaultMasks ?? false,
    jsonPath: source?.json?.path ?? source?.embedded?.path ?? '',
    embedded: source?.embedded?.kind === EmbeddedSource_Kind.NEXT_DATA ? ('next_data' as const) : ('json_ld' as const),
  };
}

/** The draft's number trigger fields. */
function numberDraft(number: Trigger['number']) {
  return {
    upper: number?.upperThreshold === undefined ? '' : String(number.upperThreshold),
    lower: number?.lowerThreshold === undefined ? '' : String(number.lowerThreshold),
    changePercent: number?.changePercent ?? 0,
    label: number?.label ?? '',
  };
}

/** The draft's trigger fields. */
function triggerDraft(trigger: Watch['trigger']) {
  return {
    trigger: TRIGGER_KINDS.find(([field]) => trigger?.[field] !== undefined)?.[1] ?? ('any_change' as const),
    minLines: Math.max(1, trigger?.anyChange?.minChangedLines ?? 1),
    text: trigger?.textAppears?.text ?? trigger?.textDisappears?.text ?? '',
    minItems: Math.max(1, trigger?.newItem?.minNewItems ?? 1),
    ...numberDraft(trigger?.number),
    onlyWhenAvailable: trigger?.availability?.onlyWhenAvailable ?? true,
  };
}

/** The draft's confirmation, interval, notify, shadow and fetch policy fields. */
function policyDraft(watch: Watch) {
  return {
    skipConfirmation: watch.stability?.skipConfirmation ?? false,
    // 0 is the Worker's default (limits.ts INTERVAL): a browser's daily seconds are scarce.
    interval: watch.checkIntervalMinutes || (watch.fetcher === Watch_Fetcher.BROWSER ? 1440 : 360),
    told: watch.notifyPolicy !== Watch_NotifyPolicy.NONE,
    shadow: watch.shadowMode,
    allowHttp: watch.fetchPolicy?.allowHttp ?? false,
    ignoreRobots: watch.fetchPolicy?.ignoreRobots ?? false,
    ignoredLines: [...(watch.normalize?.ignoredLines ?? [])],
  };
}

/** The Draft of a stored watch. */
export function draftOf(watch: Watch): Draft {
  return {
    ...emptyDraft(watch.uri),
    name: watch.name,
    etag: watch.etag,
    displayName: watch.displayName,
    ...sourceDraft(watch),
    ...triggerDraft(watch.trigger),
    ...policyDraft(watch),
    locale: watch.requestLocale,
    base: clone(WatchSchema, watch),
  };
}

const number = (text: string): number | undefined =>
  text.trim() === '' || !Number.isFinite(Number(text)) ? undefined : Number(text);

/** The source a Draft writes; a source of the stored kind keeps its other fields. */
function sourceOf(draft: Draft, stored: Source): Source {
  // A picked block has its own settings (views/block.ts): this form knows nothing of it.
  if (stored.block !== undefined) return stored;
  const source = create(WatchSourceSchema);
  if (draft.source === 'feed') source.feed = stored.feed ?? create(FeedSourceSchema);
  else if (draft.source === 'json')
    source.json = Object.assign(stored.json ?? create(JsonSourceSchema), { path: draft.jsonPath.trim() });
  else if (draft.source === 'embedded') {
    source.embedded = Object.assign(stored.embedded ?? create(EmbeddedSourceSchema), {
      kind: draft.embedded === 'next_data' ? EmbeddedSource_Kind.NEXT_DATA : EmbeddedSource_Kind.JSON_LD,
      path: draft.jsonPath.trim(),
    });
  } else {
    source.html = Object.assign(stored.html ?? create(HtmlSourceSchema), {
      includeSelectors: [...draft.include],
      excludeSelectors: [...draft.exclude],
      keepLinks: draft.keepLinks,
      keepLandmarks: draft.keepLandmarks,
    });
  }
  return source;
}

/** The number trigger a Draft writes over the stored one. */
function numberOf(draft: Draft, stored: Trigger['number']) {
  const value = Object.assign(stored ?? create(NumberTriggerSchema), {
    changePercent: draft.changePercent,
    label: draft.label.trim(),
  });
  value.upperThreshold = number(draft.upper);
  value.lowerThreshold = number(draft.lower);
  return value;
}

/** The trigger a Draft writes; a trigger of the stored kind keeps its other fields. */
function triggerOf(draft: Draft, stored: Trigger): Trigger {
  if (draft.trigger === 'date') return stored;
  const trigger = create(TriggerSchema);
  if (draft.trigger === 'text_appears')
    trigger.textAppears = Object.assign(stored.textAppears ?? create(TextTriggerSchema), { text: draft.text.trim() });
  else if (draft.trigger === 'text_disappears')
    trigger.textDisappears = Object.assign(stored.textDisappears ?? create(TextTriggerSchema), {
      text: draft.text.trim(),
    });
  else if (draft.trigger === 'new_item')
    trigger.newItem = Object.assign(stored.newItem ?? create(NewItemTriggerSchema), { minNewItems: draft.minItems });
  else if (draft.trigger === 'number') trigger.number = numberOf(draft, stored.number);
  else if (draft.trigger === 'availability')
    trigger.availability = Object.assign(stored.availability ?? create(AvailabilityTriggerSchema), {
      onlyWhenAvailable: draft.onlyWhenAvailable,
    });
  else
    trigger.anyChange = Object.assign(stored.anyChange ?? create(AnyChangeTriggerSchema), {
      minChangedLines: draft.minLines,
    });
  return trigger;
}

/**
 * The Watch a Draft writes: every field the owner sets, over a copy of the stored watch (`base`), so what the form
 * does not show keeps its stored value. A source or trigger of the stored kind keeps its other fields too.
 */
export function watchOf(draft: Draft): Watch {
  const out = draft.base === null ? create(WatchSchema) : clone(WatchSchema, draft.base);
  out.source = sourceOf(draft, out.source ?? create(WatchSourceSchema));
  out.trigger = triggerOf(draft, out.trigger ?? create(TriggerSchema));
  out.name = draft.name;
  out.etag = draft.etag;
  out.displayName = draft.displayName.trim();
  out.uri = draft.uri.trim();
  out.normalize = Object.assign(out.normalize ?? create(NormalizeOptionsSchema), {
    ignoredLines: [...draft.ignoredLines],
    maskNumbers: draft.maskNumbers,
    disableDefaultMasks: draft.disableDefaultMasks,
  });
  out.stability = Object.assign(out.stability ?? create(StabilitySchema), { skipConfirmation: draft.skipConfirmation });
  out.checkIntervalMinutes = draft.interval;
  out.notifyPolicy = draft.told ? Watch_NotifyPolicy.DIGEST : Watch_NotifyPolicy.NONE;
  out.requestLocale = draft.locale.trim();
  out.fetcher = draft.fetcher === 'browser' ? Watch_Fetcher.BROWSER : Watch_Fetcher.HTTP;
  out.fetchPolicy = Object.assign(out.fetchPolicy ?? create(FetchPolicySchema), {
    allowHttp: draft.allowHttp,
    ignoreRobots: draft.ignoreRobots,
  });
  out.shadowMode = draft.shadow;
  // What the Worker sets is not sent back (the transcoder would clear it anyway).
  out.state = Watch_State.UNSPECIFIED;
  out.pauseReason = Watch_PauseReason.UNSPECIFIED;
  out.health = undefined;
  out.latestSnapshot = '';
  out.shadowEndTime = undefined;
  out.createTime = undefined;
  out.updateTime = undefined;
  out.newChangeCount = 0;
  return out;
}

/** Whether both hold the same settings; the etag, the ignored lines and what the Worker sets do not count. */
export function sameSettings(a: Watch, b: Watch): boolean {
  const [one, other] = [a, b].map((watch) => watchOf({ ...draftOf(watch), etag: '', ignoredLines: [] }));
  return one !== undefined && other !== undefined && equals(WatchSchema, one, other);
}

type Field = keyof Draft;

/** A labelled control bound to `draft[field]`; `onInput` runs after every edit. */
/** A text box bound to a draft field: numbers back as numbers. */
function bind(draft: Draft, field: Field, control: HTMLInputElement, onInput: () => void): HTMLInputElement {
  const record = draft as unknown as Record<Field, unknown>;
  const current = record[field];
  control.value = String(current);
  control.addEventListener('input', () => {
    record[field] = typeof current === 'number' ? Number(control.value) : control.value;
    onInput();
  });
  return control;
}

type Options = readonly (readonly [string | number, string])[];

/** The kit's select bound to a draft field (named `label`): numbers back as numbers. */
function select(draft: Draft, field: Field, label: string, options: Options, onChange: () => void): HTMLElement {
  const record = draft as unknown as Record<Field, unknown>;
  const current = record[field];
  return selectField({
    label,
    value: String(current),
    options: options.map(([value, text]) => ({ value: String(value), label: text })),
    onChange: (value) => {
      record[field] = typeof current === 'number' ? Number(value) : value;
      onChange();
    },
  });
}

function labelled(text: string, control: HTMLElement, hint?: string): HTMLElement {
  // A text box takes the kit's box, labelled; a select names itself, so its caption only shows the name.
  if (control instanceof HTMLInputElement)
    return textField(control, { label: text, ...(hint === undefined ? {} : { hint }) });
  return el(
    'div',
    { class: 'pc-form-row' },
    el('span', { class: 'pc-label' }, text),
    control,
    hint === undefined ? null : el('span', { class: 'pc-hint' }, hint),
  );
}

/** A check box with its hint under it. */
function check(box: HTMLElement, hint?: string): HTMLElement {
  return el('div', { class: 'check' }, box, hint === undefined ? null : el('span', { class: 'hint' }, hint));
}

/**
 * A settings form: its element, `sync` to show the draft again after code changed it, and `syncIgnored` for its ignored
 * lines alone, while the owner may be typing in another box.
 */
export interface SettingsForm {
  readonly element: HTMLElement;
  readonly sync: () => void;
  readonly syncIgnored: () => void;
}

export interface FormOptions {
  /** Takes an ignored line back (the watch page: an update of normalize.ignored_lines with the etag). */
  readonly onUnignore?: (line: string) => Promise<void>;
}

/** What a render's controls bind to: the draft, a text box or a check box for a field, and the two change hooks. */
interface Controls {
  readonly draft: Draft;
  /** Re-renders after the edit (a control whose value changes which fields show). */
  readonly changed: () => void;
  readonly onInput: () => void;
  readonly input: (field: Field, attributes?: Record<string, string>) => HTMLInputElement;
  /** A check box named `text` for a boolean field. */
  readonly box: (field: Field, text: string) => HTMLElement;
}

function kindSelects({ draft, changed }: Controls) {
  const fetcher = select(
    draft,
    'fetcher',
    '抓取方式',
    [
      ['http', 'HTTP（文字）'],
      ['browser', '浏览器（文字和截图）'],
    ],
    () => {
      if (draft.fetcher === 'browser' && draft.interval < 360) draft.interval = 360;
      changed();
    },
  );
  const source = select(
    draft,
    'source',
    '数据来源',
    [
      ['html', '网页文字'],
      ['feed', '订阅源（RSS / Atom / JSON Feed）'],
      ['json', 'JSON 接口'],
      ['embedded', '网页内嵌数据（JSON-LD / Next.js）'],
    ],
    changed,
  );
  const trigger = select(
    draft,
    'trigger',
    '提醒条件',
    [
      ['any_change', '任何变化'],
      ['text_appears', '出现某段文字'],
      ['text_disappears', '某段文字消失'],
      ['new_item', '出现新条目'],
      ['number', '数值越过阈值或变动'],
      ['availability', '供货状态变化'],
      ...(draft.base?.trigger?.date === undefined ? [] : [['date', '日期（按原来的条件）'] as const]),
    ],
    changed,
  );
  return { fetcher, source, trigger };
}

function triggerFields({ draft, input, box }: Controls): HTMLElement[] {
  const fields: HTMLElement[] = [];
  if (draft.trigger === 'any_change')
    fields.push(
      labelled('至少变化几行', input('minLines', { type: 'number', min: '1', max: '1000', inputmode: 'numeric' })),
    );
  if (draft.trigger === 'text_appears' || draft.trigger === 'text_disappears')
    fields.push(labelled('文字', input('text', { maxlength: '200' }), '不区分大小写'));
  if (draft.trigger === 'new_item')
    fields.push(
      labelled('至少几个新条目', input('minItems', { type: 'number', min: '1', max: '100', inputmode: 'numeric' })),
    );
  if (draft.trigger === 'number') {
    fields.push(
      labelled(
        '数值前的文字',
        input('label', { maxlength: '100', placeholder: '例如 价格：' }),
        '留空：页面上的第一个数',
      ),
      labelled('高于或等于', input('upper', { inputmode: 'decimal' })),
      labelled('低于或等于', input('lower', { inputmode: 'decimal' })),
      labelled(
        '变动超过（%）',
        input('changePercent', { type: 'number', min: '0', max: '10000', inputmode: 'numeric' }),
        '相对上次通知时的数值；0 表示不用',
      ),
    );
  }
  if (draft.trigger === 'availability') fields.push(check(box('onlyWhenAvailable', '只在变为可购买时提醒')));
  return fields;
}

function sourceFields({ draft, input, box, changed }: Controls): HTMLElement[] {
  const fields: HTMLElement[] = [];
  if (draft.source === 'json' || draft.source === 'embedded')
    fields.push(
      labelled(
        'JSONPath',
        input('jsonPath', { placeholder: '$.items[*].name', spellcheck: 'false', autocapitalize: 'none' }),
        '只支持 $、.名称、[序号]、[*]',
      ),
    );
  if (draft.source === 'embedded')
    fields.push(
      labelled(
        '内嵌数据',
        select(
          draft,
          'embedded',
          '内嵌数据',
          [
            ['json_ld', 'JSON-LD（schema.org）'],
            ['next_data', 'Next.js 页面数据'],
          ],
          changed,
        ),
      ),
    );
  if (draft.source === 'html') {
    fields.push(
      check(box('keepLinks', '链接地址变化也算变化')),
      check(box('keepLandmarks', '导航、页眉和页脚也算'), '默认不计入这些区域；在区块里点选的会计入'),
    );
  }
  return fields;
}

/** The ignored lines under their title, each with 取消忽略 where the page can take one back; nothing without any. */
export function ignoredList(lines: readonly string[], onUnignore: FormOptions['onUnignore']): HTMLElement[] {
  if (lines.length === 0) return [];
  const rows = lines.map((line) =>
    el(
      'li',
      {},
      el('span', { class: 'text' }, line),
      onUnignore === undefined
        ? null
        : kitLink('取消忽略', () => void onUnignore(line), { 'aria-label': `取消忽略：${line.slice(0, 40)}` }),
    ),
  );
  return [el('h3', {}, `已忽略的行（${String(lines.length)}）`), el('ul', { class: 'ignored' }, ...rows)];
}

/** The interval, confirmation, notify, shadow, mask and fetch rule controls. */
function policyFields({ draft, box, onInput }: Controls): Child[] {
  return [
    labelled(
      '检查频率',
      select(
        draft,
        'interval',
        '检查频率',
        draft.fetcher === 'browser' ? INTERVALS.filter(([minutes]) => minutes >= 360) : INTERVALS,
        onInput,
      ),
    ),
    draft.source === 'html'
      ? check(
          box('skipConfirmation', '不等待二次确认'),
          '默认约 1 分钟后再打开一次，只报两次都在的变化；关掉后，自己在变的内容也会报',
        )
      : null,
    check(
      box('told', '变了就提醒我'),
      '由「自动化」放进 Tasks，写了关注点的先判断值不值得看；不勾时变化只在这里的变化列表和助理的晨报里出现',
    ),
    check(box('shadow', '影子模式（7 天）'), '把会被过滤的变化也显示出来，方便调整规则'),
    check(box('maskNumbers', '数字也遮盖'), '计数器、浏览量等数字只是噪声时'),
    check(box('disableDefaultMasks', '关闭默认遮盖'), '相对时间、时间戳、随机串也算变化'),
    check(box('allowHttp', '允许 http（不加密）'), draft.allowHttp ? '页面内容将以明文传输' : undefined),
    check(box('ignoreRobots', '忽略 robots.txt'), draft.ignoreRobots ? '只用于你有权抓取的页面' : undefined),
  ];
}

/** The settings form (without the URL, which the views place themselves). `onInput` runs after every edit. */
export function settingsForm(draft: Draft, onInput: () => void, options: FormOptions = {}): SettingsForm {
  const form = el('div', { class: 'settings' });
  const ignored = el('div', {});
  const syncIgnored = () => {
    const rows = ignoredList(draft.ignoredLines, options.onUnignore);
    fill(ignored, ...rows);
    ignored.hidden = rows.length === 0;
  };
  const render = () => {
    const changed = () => {
      onInput();
      render();
    };
    const controls: Controls = {
      draft,
      changed,
      onInput,
      input: (field, attributes = {}) => bind(draft, field, el('input', attributes), onInput),
      box: (field, text) => {
        const record = draft as unknown as Record<Field, unknown>;
        return checkbox({
          checked: record[field] === true,
          text,
          onChange: (checked) => {
            record[field] = checked;
            changed();
          },
        });
      },
    };
    const selects = kindSelects(controls);
    fill(
      form,
      labelled(
        '名称',
        controls.input('displayName', { name: 'displayName', maxlength: '80', placeholder: '例如 水壶价格' }),
        '会出现在 Tasks 任务里；不要填网址',
      ),
      labelled(
        '抓取方式',
        selects.fetcher,
        draft.fetcher === 'browser'
          ? '运行页面 JavaScript 并保存截图；检查间隔至少 6 小时，共用每日 480 秒浏览器额度'
          : '直接读取网页或数据，不运行 JavaScript',
      ),
      labelled('数据来源', selects.source),
      ...sourceFields(controls),
      labelled('提醒条件', selects.trigger),
      ...triggerFields(controls),
      ...policyFields(controls),
      ignored,
    );
  };
  syncIgnored();
  render();
  return { element: form, sync: render, syncIgnored };
}
