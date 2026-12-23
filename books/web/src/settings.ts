/** What stands behind the shelf: room, backups, the converter, and the books that were deleted. */
import { bars, board, chartBox, clock, facts, monthDay, panel, type Fact } from '@ziyixi/ui-charts';
import { el, emptyState, kitButton } from '@ziyixi/ui-dom';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { BackupStatus_State, type BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { Book_State, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api, backups, errorMessage } from './api.ts';
import { possible, ROOM } from './kept.ts';
import { at, idOf, type Library } from './shelf/library.ts';
import { cover } from './shelf/tiles.ts';
import { costWords, failureWords, sizeWords, stateWords } from './shelf/words.ts';

/** Books with a bar of their own; the rest are one bar. */
const LARGEST = 7;

const when = (time: Timestamp | undefined): string =>
  time === undefined ? '还没有' : `${monthDay(timestampMs(time))} ${clock(timestampMs(time))}`;

const BACKUP: Readonly<Record<BackupStatus_State, string>> = {
  [BackupStatus_State.UNSPECIFIED]: '还没有备份',
  [BackupStatus_State.UNCONFIGURED]: '没有接上备份',
  [BackupStatus_State.NEVER]: '第一次备份还没到时间',
  [BackupStatus_State.RUNNING]: '正在备份',
  [BackupStatus_State.SUCCEEDED]: '每天自动备份',
  [BackupStatus_State.FAILED]: '上次没有成功，会自动重试',
};

const stored = (book: Book): number => book.sizeBytes + book.convertedBytes;

function room(books: readonly Book[]): HTMLElement {
  if (books.length === 0) return emptyState('还没有书', '');
  const ranked = [...books].sort((a, b) => stored(b) - stored(a));
  const rest = ranked.slice(LARGEST);
  const parts = ranked.slice(0, LARGEST).map((book) => ({
    name: book.title,
    value: stored(book),
    text: sizeWords(stored(book)),
    rows: [
      { name: '原来的 PDF', value: sizeWords(book.sizeBytes) },
      { name: '转成的书', value: sizeWords(book.convertedBytes) },
      ...(book.readPageCount === 0
        ? []
        : [{ name: 'AI 认字', value: `${String(book.readPageCount)} 页，${costWords(book.readCostMicrousd)}` }]),
    ],
  }));
  const other = rest.reduce((sum, book) => sum + stored(book), 0);
  if (rest.length > 0)
    parts.push({ name: `其他 ${String(rest.length)} 本`, value: other, text: sizeWords(other), rows: [] });
  return chartBox(bars({ label: '每本书占多少地方', parts }));
}

function backupFacts(status: BackupStatus): HTMLElement {
  const { secondCopy, verification } = status;
  const rows: (Fact | null)[] = [
    { name: '最近一次备份', value: when(status.lastBackupTime) },
    secondCopy === undefined ? null : { name: '抄到 Dropbox', value: when(secondCopy.copyTime) },
    verification === undefined ? null : { name: '试着恢复过', value: when(verification.endTime) },
  ];
  return facts(rows.filter((row) => row !== null));
}

function working(library: Library): HTMLElement {
  const busy = library.shelved.filter(({ state }) => state !== Book_State.READY);
  if (busy.length === 0) return el('p', { class: 'quiet' }, '每本书都转好了，没有在排队的。');
  return el(
    'ul',
    { class: 'plain' },
    ...busy.map((book) =>
      el(
        'li',
        {},
        el('b', {}, book.title),
        el('span', { class: 'quiet' }, stateWords(book, library.arrives(book)) || failureWords(book)),
      ),
    ),
  );
}

/** What reading the scanned books cost; a book with a text of its own asks no model. */
function reading(books: readonly Book[]): HTMLElement | null {
  const pages = books.reduce((sum, book) => sum + book.readPageCount, 0);
  if (pages === 0) return null;
  const cost = books.reduce((sum, book) => sum + book.readCostMicrousd, 0);
  return el('p', { class: 'quiet' }, `扫描的书由 AI 认字，认过 ${String(pages)} 页，一共花了 ${costWords(cost)}。`);
}

/** The books on this device, and how to have the page there as an app. */
function here(library: Library): HTMLElement {
  if (!possible()) return el('p', { class: 'quiet' }, '这个浏览器不让网页存文件，没有网络时打不开书。');
  const { kept } = library;
  const installed = matchMedia('(display-mode: standalone)').matches;
  const rows = kept.all.map(({ id, bytes }) => {
    const title = library.books.get(id)?.title ?? '';
    return el(
      'li',
      {},
      el('b', {}, title),
      el('span', { class: 'quiet' }, sizeWords(bytes)),
      kitButton('拿掉', () => void kept.drop(id), {
        size: 's',
        kind: 'quiet',
        'aria-label': `从这台设备拿掉《${title}》`,
      }),
    );
  });
  return el(
    'div',
    {},
    el(
      'p',
      { class: 'quiet' },
      `打开过的书会存在这台设备上，存满 ${sizeWords(ROOM)} 就先拿掉最久没看的。`,
      installed ? '' : '在手机浏览器的分享菜单里选“添加到主屏幕”，它就像一个应用。',
    ),
    rows.length === 0 ? null : el('ul', { class: 'plain here' }, ...rows),
  );
}

export class SettingsPage {
  readonly root = el('div', { class: 'settings-page' });
  private readonly library: Library;
  private readonly backup = el('div', {}, el('p', { class: 'quiet' }, '正在看…'));
  private readonly backupNote = el('p', { class: 'quiet' });

  constructor(library: Library) {
    this.library = library;
  }

  async load(): Promise<void> {
    this.draw();
    try {
      const status = await backups.getBackupStatus({ name: 'backupStatus' });
      this.backup.replaceChildren(backupFacts(status));
      this.backupNote.textContent = `${BACKUP[status.state]}。书的原文件、划线、笔记和阅读位置都在里面。`;
    } catch (error) {
      this.backup.replaceChildren(el('p', { class: 'quiet' }, errorMessage(error)));
    }
  }

  draw(): void {
    const { shelved, deleted } = this.library;
    const all = [...shelved, ...deleted];
    const total = all.reduce((sum, book) => sum + stored(book), 0);
    const { kept } = this.library;
    const keptNote =
      kept.all.length === 0 ? {} : { note: `这台设备上有 ${String(kept.all.length)} 本，${sizeWords(kept.bytes)}` };
    this.root.replaceChildren(
      el('h1', {}, '设置'),
      board(
        panel({ title: '存储', note: `一共 ${sizeWords(total)}，包括原来的 PDF`, span: 7 }, room(all)),
        el(
          'div',
          { class: 'settings-side' },
          panel({ title: '备份' }, this.backup, this.backupNote),
          panel({ title: '把 PDF 转成书' }, working(this.library), reading(all)),
        ),
        panel({ title: '没有网络也能读', ...keptNote, span: 5 }, here(this.library)),
        panel({ title: '删掉的书', note: '删掉 30 天后才会真的清掉', span: 7 }, this.bin(deleted)),
      ),
    );
  }

  private bin(books: readonly Book[]): HTMLElement {
    if (books.length === 0) return el('p', { class: 'quiet' }, '没有删掉的书。');
    return el(
      'ul',
      { class: 'bin' },
      ...books.map((book) =>
        el(
          'li',
          {},
          cover(book, 'mini'),
          el(
            'div',
            {},
            el('b', {}, book.title),
            el('small', {}, `${monthDay(at(book.purgeTime))} 清掉`),
            el(
              'div',
              { class: 'bin-acts' },
              kitButton('放回书架', () => void this.library.change(() => api.undeleteBook({ name: book.name })), {
                size: 's',
              }),
              kitButton('下载 PDF', () => location.assign(`/originals/${idOf(book)}`), { size: 's', kind: 'quiet' }),
            ),
          ),
        ),
      ),
    );
  }
}
