/** The quota and the Dropbox connection: how the total grows against the limit, the limit itself, connect and disconnect. */
import { chartBox, columns } from '@ziyixi/ui-charts';
import { BackupStatus_State as Backup } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { create } from '@ziyixi/proto/protobuf';
import { DropboxSpace_State as Space, QuotaSchema } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { confirmDialog, el, kitButton, textField, type Child } from '@ziyixi/ui-dom';
import { api } from '../api.ts';
import { bytes, dropboxTb, GB, ms, percent, when } from '../format.ts';
import { reasonOf } from '../names.ts';
import { heading, marked, note, notice, rows, type Detail, type Line, type Page } from '../page.ts';

/** A form whose one action is `submit`. */
export function form(submit: () => void, ...children: Child[]): HTMLFormElement {
  const node = el('form', { class: 'inline-form' }, ...children);
  node.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  return node;
}

/** The form's own button. */
export function submitButton(label: string): HTMLButtonElement {
  const button = kitButton(label, () => undefined, { kind: 'primary' });
  button.type = 'submit';
  return button;
}

function quotaForm(page: Page): HTMLElement {
  const { limit, overview } = page.model;
  const most = (overview.quota?.maxLimitBytes ?? 0) / GB;
  const input = el('input', { type: 'number', min: '0', max: String(most), step: 'any', required: true });
  input.value = String(limit / GB);
  return form(
    () => {
      const limitBytes = Math.round(Number(input.value) * GB);
      void page.act(
        () =>
          api.updateQuota({
            quota: create(QuotaSchema, { name: 'quota', limitBytes }),
            updateMask: { paths: ['limit_bytes'] },
          }),
        `备份额度改成了 ${bytes(limitBytes)}。`,
      );
    },
    textField(input, { label: '备份额度', suffix: 'GB', hint: `最多 ${most} GB` }),
    submitButton('保存'),
  );
}

async function disconnect(page: Page): Promise<void> {
  const sure = await confirmDialog({
    title: '断开 Dropbox？',
    body: '断开后，所有应用的读写都会立即失败，直到重新连接；Dropbox 里的文件保留。',
    confirmLabel: '断开',
    danger: true,
  });
  if (sure) await page.act(() => api.disconnectDropbox({ name: 'dropbox' }), '已断开连接，文件都还在。');
}

function connectForm(page: Page): HTMLElement {
  const input = el('input', {
    required: true,
    pattern: '[a-z0-9]{8,32}',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  input.value = page.model.overview.settings?.appKey ?? '';
  return form(
    () => {
      void page.act(async () => {
        const { authorizeUrl } = await api.connectDropbox({ name: 'dropbox', appKey: input.value });
        window.location.assign(authorizeUrl);
      }, '正在转到 Dropbox…');
    },
    textField(input, { label: 'Dropbox App key' }),
    submitButton('连接 Dropbox'),
  );
}

const BACKUPS: Readonly<Partial<Record<Backup, () => HTMLElement>>> = {
  [Backup.NEVER]: () => marked('unknown', '还没备份过'),
  [Backup.RUNNING]: () => marked('ok', '正在备份'),
  [Backup.SUCCEEDED]: () => marked('ok', '正常'),
  [Backup.FAILED]: () => marked('warn', '上次没成功'),
};

function lastError(page: Page): Child {
  const { overview, now } = page.model;
  const { lastProviderError = '', lastProviderErrorTime } = overview.settings ?? {};
  if (lastProviderError === '') return '没有';
  const { state, title } = reasonOf(lastProviderError);
  return marked(state, `${title}，${when(ms(lastProviderErrorTime), now)}`);
}

/** Storage's own records: its backup, its version and its size. */
function itself(page: Page): Line[] {
  const { overview, now } = page.model;
  const { backup, buildSha, stateSizeBytes } = overview;
  const stored = ms(backup?.lastBackupTime);
  return [
    [
      '存储自己的备份',
      BACKUPS[backup?.state ?? Backup.UNSPECIFIED]?.() ?? '没有配置',
      stored === 0 ? null : when(stored, now),
    ],
    [
      '现在的版本',
      el('code', {}, buildSha === '' ? '本地开发' : buildSha.slice(0, 7)),
      `记录库 ${bytes(stateSizeBytes)}`,
    ],
  ];
}

function connection(page: Page): Child[] {
  const { overview, now } = page.model;
  const { settings, space } = overview;
  const connected = settings?.connected === true;
  return [
    heading('Dropbox 连接'),
    rows([
      ['状态', connected ? marked('ok', '已连接') : marked('danger', '没有连接')],
      ...(space?.state === Space.OBSERVED && space.allocatedBytes > 0
        ? [
            [
              '整个账户的空间',
              `${dropboxTb(space.usedBytes)} / ${dropboxTb(space.allocatedBytes)} TB，用了 ${percent(space.usedBytes / space.allocatedBytes)}`,
            ] as const,
          ]
        : []),
      ['文件放在', '应用/Todofy Shared Storage'],
      ['App key', settings?.appKey === '' || settings === undefined ? '—' : el('code', {}, settings.appKey)],
      ...(connected ? [['连接时间', when(ms(settings.connectTime), now)] as const] : []),
      ['最近一次出错', lastError(page)],
      ...itself(page),
    ]),
    space?.state === Space.SCOPE_MISSING
      ? notice(
          'unknown',
          '要显示 Dropbox 空间，需要重新授权一次',
          '在这里断开，再重新连接即可。断开期间应用读写会失败，请选应用空闲的时候；文件和密钥不受影响。',
        )
      : null,
    connected ? kitButton('断开连接', () => void disconnect(page), { kind: 'danger-quiet' }) : connectForm(page),
  ];
}

export function spaceDetail(page: Page): Detail {
  const { opening, labels, used, limit } = page.model;
  const kept = opening.some((value) => value !== null);
  return {
    title: '额度和连接',
    body: [
      kept
        ? chartBox(
            columns({
              label: '每天的总大小',
              at: labels,
              series: [{ name: '总大小', values: opening }],
              format: bytes,
              height: 170,
              every: 3,
              reference: { value: limit, name: '额度' },
            }),
          )
        : note(`现在一共 ${bytes(used)}。每天的大小刚开始记，明天起这里有曲线。`),
      note(
        '额度满了以后，设成“停止写入”的应用写不进来，其他照常。浏览记录的归档用自己的 Dropbox 连接，不算在这里，设额度时要给它留出空间。',
      ),
      quotaForm(page),
      ...connection(page),
    ],
  };
}
