/** Whether this device and the server are the same, in a word on the bar, and what to do about it when they are not. */
import { el, kitButton } from '@ziyixi/ui-dom';
import { sign, type Sign } from '../icons.ts';
import { loginAddress } from '../offline.ts';
import type { Store } from '../store.ts';
import type { Health, Sync } from '../sync/sync.ts';
import { closePanel, openPanel } from './panel.ts';

/** How it stands on this device and between it and the server. */
export interface Standing {
  readonly health: Health;
  /** The device says it has a network; the server may be out of reach all the same. */
  readonly online: boolean;
  /** Pieces with changes the server has not heard. */
  readonly waiting: number;
  /** Whether what is kept here is still here next time. */
  readonly lasting: boolean;
  /** This device cannot keep what changes now. */
  readonly failing: boolean;
  /** Something is here, or was once: a new device must not say that all scores are on it. */
  readonly stocked: boolean;
  /** Pieces on the shelf whose files are not on this device: they do not open without a network. */
  readonly missing: number;
}

interface Words {
  readonly sign: Sign;
  readonly short: string;
  readonly long: string;
  /** The owner has to do something about it. */
  readonly urgent?: boolean;
}

const HERE = '谱子、批注和练习记录都在这台设备上，照常能用。';
const NOTHING_HERE = '这台设备上还没有谱，连上后你在别的设备上放的谱会自己出现。';

/** 刚刚, 12 分钟前, 3 小时前 or 5 天前. */
export function agoWords(at: number, now: number): string {
  const gone = Math.max(0, Math.round((now - at) / 60_000));
  if (gone < 1) return '刚刚';
  if (gone < 60) return `${String(gone)} 分钟前`;
  if (gone < 48 * 60) return `${String(Math.round(gone / 60))} 小时前`;
  return `${String(Math.round(gone / 1440))} 天前`;
}

const WHEN: Readonly<Record<Health, string>> = {
  fresh: '马上会自己传',
  busy: '马上会自己传',
  offline: '连上后会自己传',
  'signed-out': '登录后会自己传',
  refused: '过一会儿会再试',
};

/** What has not gone up yet, and when it will. */
const waitWords = ({ waiting, health }: Standing): string =>
  waiting === 0 ? '' : `有 ${String(waiting)} 份谱的改动还没传到云端，${WHEN[health]}。`;

/** Which scores can be played here without a network, and when the others can. */
function hereWords({ health, missing, stocked }: Standing): string {
  if (!stocked) return NOTHING_HERE;
  if (missing === 0) return HERE;
  const when = health === 'signed-out' ? '登录后' : health === 'offline' ? '连上网后' : '连着网打开练琴';
  return `还有 ${String(missing)} 份谱没放到这台设备上，${when}会自己取；取好的没有网也能练。`;
}

/** What comes before the server: a device that does not keep things loses what never got there. */
function keepWords({ failing, lasting }: Standing): Words | null {
  if (failing)
    return {
      sign: 'cloud-off',
      short: '存不下了',
      long: '这台设备现在存不下新东西：新写的批注和练习记录只留到关掉练琴为止，但还是会传到云端。先等它传完，再关掉练琴重新打开；还是这样，就到 iPad 的“设置 › 通用 › iPad 储存空间”腾出一些地方。',
      urgent: true,
    };
  if (lasting) return null;
  return {
    sign: 'cloud-off',
    short: '不会留下',
    long: '这个窗口不留东西（可能是无痕浏览），关掉后没传完的就没了。',
    urgent: true,
  };
}

export function statusWords(standing: Standing): Words {
  const { health, online, waiting, missing } = standing;
  const here = hereWords(standing);
  const lacking = missing === 0 ? '' : here;
  const kept = keepWords(standing);
  if (kept !== null) return { ...kept, long: `${kept.long}${waitWords(standing)}` };
  if (health === 'signed-out')
    return {
      sign: 'cloud-off',
      short: '要重新登录',
      long: `登录过期了，登录一次就接着同步。${here}${waitWords(standing)}`,
      urgent: true,
    };
  if (health === 'offline')
    return {
      sign: 'cloud-off',
      short: online ? '连不上云端' : '没有网络',
      long: `${here}${waitWords(standing)}`,
    };
  if (health === 'refused')
    return { sign: 'cloud-off', short: '没同步完', long: `${waitWords(standing)}${lacking}`, urgent: true };
  if (health === 'busy') return { sign: 'cloud', short: '正在同步', long: `正在和云端对一遍。${lacking}` };
  if (waiting > 0) return { sign: 'cloud-off', short: '还没传完', long: `${waitWords(standing)}${lacking}` };
  if (missing > 0) return { sign: 'cloud', short: `还差 ${String(missing)} 份谱`, long: lacking };
  return { sign: 'cloud', short: '已同步', long: '云端和这台设备上的一样，换一台设备打开就能接着练。' };
}

export class Status {
  readonly root: HTMLButtonElement;
  private readonly store: Store;
  private readonly sync: Sync;

  constructor(store: Store, sync: Sync) {
    this.store = store;
    this.sync = sync;
    this.root = kitButton('', () => this.show(), { kind: 'quiet', class: 'status' });
    this.draw();
  }

  private get words(): Words {
    const { store, sync } = this;
    return statusWords({
      health: sync.health,
      online: navigator.onLine,
      waiting: store.waiting.length,
      lasting: store.lasting,
      failing: store.failing,
      stocked: store.synced > 0 || store.every.length > 0,
      missing: store.all.filter(({ id }) => !store.hasFiles(id)).length,
    });
  }

  draw(): void {
    const { sign: name, short, urgent = false } = this.words;
    if (this.root.dataset['shown'] === short) return;
    this.root.dataset['shown'] = short;
    this.root.toggleAttribute('data-urgent', urgent);
    this.root.replaceChildren(sign(name), el('span', {}, short));
    this.root.setAttribute('aria-label', `同步：${short}`);
  }

  private show(): void {
    const { sync, store } = this;
    const { long } = this.words;
    const { health, trouble } = sync;
    const last = store.synced === 0 ? '还没有同步过' : `上次同步是${agoWords(store.synced, Date.now())}`;
    const again = kitButton(
      health === 'signed-out' ? '去登录' : '现在同步',
      () => {
        closePanel();
        if (health === 'signed-out') location.assign(loginAddress());
        else void sync.run();
      },
      { kind: health === 'signed-out' ? 'primary' : 'secondary', class: 'wide' },
    );
    const content = el(
      'div',
      { class: 'panel' },
      long === '' ? null : el('p', { class: 'news' }, long),
      trouble === '' ? null : el('p', { class: 'trouble' }, trouble),
      el('p', { class: 'hint' }, last),
      again,
    );
    openPanel(this.root, '同步', content);
  }
}
