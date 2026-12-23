/** The keys page and its windows: which key is used most, every key by app, making one and revoking one. */
import { bars, board, chartBox, columns, facts, panel, type Share } from '@ziyixi/ui-charts';
import { Client_Access as Access, ClientSchema, type Client } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { create } from '@ziyixi/proto/protobuf';
import { confirmDialog, el, emptyState, kitButton, segmented, textField, type Child } from '@ziyixi/ui-dom';
import { api, newRequestId } from '../api.ts';
import { ago, ms, num, utcDays, shortDay, when } from '../format.ts';
import { allRequests, GRID_DAYS, namespacesOf, requestsOf } from '../model.ts';
import { form, submitButton } from '../forms.ts';
import { ACCESS } from '../names.ts';
import { note, rows, type Detail, type Page } from '../page.ts';

const MOST = 64;

const idOf = (client: Client): string => client.name.slice('clients/'.length);
const accessOf = ({ access }: Client): string =>
  access in ACCESS ? ACCESS[access as keyof typeof ACCESS] : ACCESS[Access.READ_ONLY];

const countsOf = (page: Page, client: string, day?: string) =>
  page.model.overview.usage.filter((count) => count.client === client && (day === undefined || count.day === day));

const lastUse = (client: Client, now: number): string =>
  ms(client.lastUseTime) === 0 ? '还没用过' : `${ago(ms(client.lastUseTime), now)}用过`;

function mostUsed(page: Page): HTMLElement {
  const parts: Share[] = page.model.overview.clients
    .map((client) => ({ client, requests: allRequests(requestsOf(countsOf(page, client.name))) }))
    .filter((each) => each.requests > 0)
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 12)
    .map(({ client, requests }) => ({
      name: client.label,
      value: requests,
      text: num(requests),
      sub: accessOf(client),
      pick: () => page.open(`key/${idOf(client)}`),
    }));
  return panel(
    { title: '哪个密钥用得最多', note: `最近 ${GRID_DAYS} 天的请求`, span: 5 },
    parts.length === 0
      ? emptyState('还没有请求')
      : chartBox(bars({ label: `最近 ${GRID_DAYS} 天每个密钥的请求`, parts })),
  );
}

/** The namespace itself, beside a name that differs from it. */
const codeOf = (page: Page, namespace: string): Child =>
  page.name(namespace) === namespace ? null : el('code', {}, namespace);

/** One key: its name opens its window. */
function keyLine(page: Page, client: Client): HTMLElement {
  const { now } = page.model;
  const line = el(
    'button',
    { type: 'button', class: 'key-line' },
    el('b', {}, client.label),
    ' ',
    el('span', { class: 'pc-tag' }, accessOf(client)),
    ' ',
    el('span', { class: 'key-use' }, lastUse(client, now)),
  );
  line.addEventListener('click', () => page.open(`key/${idOf(client)}`));
  return line;
}

function allKeys(page: Page): HTMLElement {
  const { clients } = page.model.overview;
  const groups = [...new Set(clients.map((client) => client.namespace))].sort();
  return panel(
    {
      title: '所有密钥',
      note: '每个应用一组，点开看用量或撤销',
      span: 7,
      aside: kitButton('新建密钥', () => page.open('new-key'), { kind: 'primary', size: 's' }),
    },
    ...(groups.length === 0 ? [emptyState('还没有密钥', '新建一个交给应用，它才能读写。')] : []),
    ...groups.map((namespace) =>
      el(
        'div',
        { class: 'key-group' },
        el('h3', {}, page.name(namespace), ' ', codeOf(page, namespace)),
        ...clients
          .filter((client) => client.namespace === namespace)
          .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || ms(a.createTime) - ms(b.createTime))
          .map((client) => keyLine(page, client)),
      ),
    ),
  );
}

export function keysPage(page: Page): HTMLElement[] {
  const { overview, now, today } = page.model;
  const uses = overview.clients.map((client) => ms(client.lastUseTime));
  const active = uses.filter((time) => time > 0 && new Date(time).toISOString().slice(0, 10) === today).length;
  return [
    facts([
      { name: '密钥', value: `${overview.clients.length} / ${MOST}` },
      { name: '今天用过', value: `${active} 个` },
      { name: '最近一次使用', value: uses.some((time) => time > 0) ? ago(Math.max(...uses), now) : '还没有' },
    ]),
    board(mostUsed(page), allKeys(page)),
  ];
}

async function revoke(page: Page, client: Client): Promise<void> {
  const sure = await confirmDialog({
    title: `撤销“${client.label}”？`,
    body: '用它的应用会立即收到 401，这个密钥也无法恢复；文件不受影响。',
    confirmLabel: '撤销',
    danger: true,
  });
  if (!sure) return;
  if (await page.act(() => api.deleteClient({ name: client.name }), `密钥“${client.label}”已撤销。`)) page.open('keys');
}

export function keyDetail(page: Page, id: string): Detail {
  const { overview, now } = page.model;
  const client = overview.clients.find((each) => idOf(each) === id);
  if (client === undefined) return { title: '密钥', body: [note('这个密钥不存在，或者已经撤销。')] };
  const days = utcDays(now, GRID_DAYS);
  const byDay = days.map((day) => requestsOf(countsOf(page, client.name, day)));
  const all = requestsOf(countsOf(page, client.name));
  const patterns = client.updateKeys.length === 0 ? '什么都不能改' : client.updateKeys.join('、');
  return {
    title: client.label,
    body: [
      chartBox(
        columns({
          label: '每天的请求',
          at: days.map(shortDay),
          series: [
            { name: '正常', values: byDay.map((each) => each.ok) },
            { name: '限流', values: byDay.map((each) => each.limited), colour: 'warn' },
            { name: '失败', values: byDay.map((each) => each.failed), colour: 'danger' },
          ],
          height: 170,
          every: 2,
        }),
      ),
      rows([
        ['能用在', page.name(client.namespace), codeOf(page, client.namespace)],
        ['权限', accessOf(client)],
        ...(client.access === Access.APPEND ? [['可以改写的键', patterns] as const] : []),
        [`${GRID_DAYS} 天里写入`, `${num(all.written)} 个文件`],
        ['最近使用', when(ms(client.lastUseTime), now)],
        ['创建于', when(ms(client.createTime), now)],
      ]),
      kitButton('撤销这个密钥', () => void revoke(page, client), { kind: 'danger-quiet' }),
    ],
  };
}

/** The new key, which the server shows once. */
function issued(page: Page, apiKey: string): Child[] {
  const copy = kitButton('复制', () => {
    navigator.clipboard.writeText(apiKey).then(
      () => (copy.textContent = '已复制'),
      () => (copy.textContent = '复制失败，请手动选择'),
    );
  });
  return [
    note('这个密钥只显示这一次。复制后交给应用保存，关掉这个窗口就看不到了。'),
    el('div', { class: 'issued' }, el('code', {}, apiKey), copy),
    kitButton('完成', () => page.open('keys'), { kind: 'primary' }),
  ];
}

const text = (attributes: Readonly<Record<string, string | boolean>>): HTMLInputElement =>
  el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', ...attributes });

/** A key whose answer never came: the server keeps no copy of what it holds, so it can only be made anew. */
function lost(page: Page, client: Client, anew: () => void): Child[] {
  const again = async () => {
    if (await page.act(() => api.deleteClient({ name: client.name }), '没收到的那个密钥已撤销。')) anew();
  };
  return [
    note('密钥已经建好，但它的内容没有收到，也不能再看一次。撤销它，再建一个。'),
    kitButton('撤销它，再建一个', () => void again(), { kind: 'primary' }),
  ];
}

/** What a key may be called to change: KeyPattern of client.proto, several apart by spaces or commas. */
const KEY_PATTERNS = '[A-Za-z0-9_.*\\/\\-\\s,，]*';

/** The form for a new key. `show` puts the made key in the window instead. */
export function newKeyDetail(page: Page, show: (detail: Detail) => void): Detail {
  const label = text({ required: true, maxlength: '80', placeholder: '例如：数据导出' });
  const namespace = text({
    required: true,
    pattern: '[a-z][a-z0-9_\\-]{0,63}',
    placeholder: '小写字母开头，如 exports',
    list: 'namespace-options',
  });
  const known = el(
    'datalist',
    { id: 'namespace-options' },
    ...namespacesOf(page.model.overview).map((name) => el('option', { value: name })),
  );
  const updateKeys = text({ maxlength: '1100', placeholder: '例如：latest.json', pattern: KEY_PATTERNS });
  const patterns = textField(updateKeys, {
    label: '还可以改写的键（可选）',
    hint: '最多 8 个，用空格隔开；可以有字母、数字、点、-、_ 和 /，* 代表任意字符',
    wrong: '只能有字母、数字、点、-、_、/ 和 *，用空格隔开',
  });
  patterns.hidden = true;
  let access: Access = Access.READ_ONLY;
  const choice = el('div', { class: 'access-choice' });
  const paint = () => {
    patterns.hidden = access !== Access.APPEND;
    choice.replaceChildren(
      segmented(
        '权限',
        [
          [Access.READ_ONLY, ACCESS[Access.READ_ONLY]],
          [Access.APPEND, ACCESS[Access.APPEND]],
          [Access.READ_WRITE, ACCESS[Access.READ_WRITE]],
        ],
        access,
        (value) => {
          access = value;
          paint();
        },
      ),
    );
  };
  paint();
  const button = submitButton('创建');
  const title = '新建密钥';
  // One request id for one key: sending it again after a lost answer makes no second key.
  let requestId = newRequestId();
  const making = (now: boolean) => {
    button.disabled = now;
    button.textContent = now ? '正在创建…' : '创建';
  };
  const submit = async () => {
    // Enter in a field submits too, whatever the button says; a second answer would come without the key.
    if (button.disabled) return;
    making(true);
    const keys = access === Access.APPEND ? updateKeys.value.split(/[\s,，]+/).filter((key) => key !== '') : [];
    const asked = create(ClientSchema, { label: label.value, namespace: namespace.value, access, updateKeys: keys });
    let client = asked;
    const made = await page.act(
      async () => (client = await api.createClient({ client: asked, requestId })),
      () => (client.apiKey === '' ? '' : '密钥已创建。'),
    );
    making(false);
    if (!made) return;
    const anew = () => {
      requestId = newRequestId();
      show({ title, body: [box] });
    };
    show({
      title: '新密钥',
      buttonsOnly: client.apiKey !== '',
      body: client.apiKey === '' ? lost(page, client, anew) : issued(page, client.apiKey),
    });
  };
  const box = form(
    () => void submit(),
    textField(label, { label: '名称' }),
    textField(namespace, {
      label: '命名空间',
      hint: '应用的文件放在这个名字下面，和别的应用隔开；小写字母开头，可以有数字、- 和 _',
      wrong: '小写字母开头，只能有小写字母、数字、- 和 _',
    }),
    known,
    el('div', { class: 'pc-form-row' }, el('span', { class: 'pc-label' }, '权限'), choice),
    patterns,
    button,
  );
  box.classList.add('stacked-form');
  return { title, body: [box] };
}

/** The keys of the day's requests by name, for the activity page. */
export function keyName(page: Page, client: string, fixed: Readonly<Record<string, string>>): string {
  return page.model.overview.clients.find((each) => each.name === client)?.label ?? fixed[client] ?? '已撤销的密钥';
}
