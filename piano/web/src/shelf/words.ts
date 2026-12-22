/** A piece in a few words, the same on the large card and on the small ones. */
import { dayOf, practiceOf, type Piece } from '../piece.ts';
import { numberOf, scoreOf } from '../score.ts';
import type { Sync } from '../sync/sync.ts';
import { minutes } from './practice.ts';

const DAY = 86_400_000;

/** What the sync says of the pieces it is at work on. */
export type Work = Pick<Sync, 'ready' | 'rising' | 'coming' | 'progress' | 'wanted' | 'spoiled'>;

export function dayAgo(at: number, now: number): string {
  const days = Math.round((Date.parse(dayOf(now)) - Date.parse(dayOf(at))) / DAY);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  return days < 30 ? `${String(days)} 天前` : `${String(Math.round(days / 30))} 个月前`;
}

/** Facts one after the other; a line may only end between two of them. */
const facts = (...all: readonly string[]): string => all.map((fact) => fact.replaceAll(' ', '\u00A0')).join(' · ');

function factsOf(piece: Piece, now: number): string {
  const score = scoreOf(piece.pages);
  const all = Object.values(practiceOf(piece).days).reduce((sum, seconds) => sum + seconds, 0);
  const last = numberOf(score, piece, score.bars.length - 1);
  const size = score.read ? `${String(last)} 小节` : `${String(piece.pages.length)} 页`;
  if (all === 0) return facts(size, '还没练', `${dayAgo(piece.added, now)}放进来`);
  return facts(size, `练了 ${String(minutes(all))} 分钟`, `${dayAgo(piece.opened, now)}练过`);
}

/** What still has to happen before a piece can be opened here. `here` says whether its files are on this device. */
function firstOf(piece: Piece, { coming, progress, wanted }: Work, here: boolean): string {
  const now = coming === piece.id;
  if (!here && now) return '正在取这份谱';
  // Asked for, it may still wait: for the piece that is under way, or for the network.
  if (!here) return wanted === piece.id ? '等着取这份谱' : '还没放到这台设备上';
  if (!now) return '等着认谱';
  if (progress === null) return '正在认谱';
  // So many are read; the one after them is being read now.
  const { done, all } = progress;
  return `正在认谱，第 ${String(Math.min(done + 1, all))} 页，共 ${String(all)} 页`;
}

/** The line under a piece: what it is and how it was practised, or what is under way until it can be opened. */
export function lineOf(piece: Piece, work: Work, here: boolean, now: number): string {
  if (!work.ready(piece)) {
    const why = work.spoiled.get(piece.id);
    return why ?? firstOf(piece, work, here) + (work.wanted === piece.id ? '，好了就打开' : '');
  }
  const share = work.rising.get(piece.id);
  const what = factsOf(piece, now);
  return share === undefined ? what : `${what} · 正在传到云端，${String(Math.round(share * 100))}%`;
}
