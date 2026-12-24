/**
 * What an entry's card says about it (应用): its level as a word and its one number or reason, from the
 * home view's EntryState. Never a made-up green: an entry without a state is 未知, an unmonitored one 未接入监控.
 */
import type {
  EntryState,
  Level,
  RegistryEntry,
  ShellFields,
  TileMetric,
  TileMetricDef,
} from '../../../worker/src/api-types.ts';
import { formatDayHour, formatNumber } from './format';
import { LEVEL, counterInfo, counterShort, counterValue } from './labels';
import type { Reg } from './registry';
import { signalName } from './signals';

/** The one number of an entry: "今日收件 37", "24 小时 41 封", "响应 180 ms", "今天 06 时有请求". */
export function metricText(metric: TileMetric | null, now: Date): string | null {
  if (!metric) return null;
  switch (metric.kind) {
    case 'counter':
      return metric.name === 'ingest_today_messages'
        ? `今日收件 ${formatNumber(metric.value)}`
        : counterShort(metric.name, metric.value);
    case 'latency':
      return `响应 ${formatNumber(Math.round(metric.ms))} ms`;
    case 'last_active':
      return `${formatDayHour(metric.hour, now)}有请求`;
  }
}

/** What an entry's one number is called (its registry definition), before or without a value. */
export function metricLabel(def: TileMetricDef): string {
  switch (def.kind) {
    case 'counter':
      return counterInfo(def.name ?? '').label;
    case 'latency':
      return '响应时间';
    case 'last_active':
      return '最近有请求';
  }
}

/** The same number's value alone, for an app page's numbers. */
export function metricValue(metric: TileMetric, now: Date): string {
  switch (metric.kind) {
    case 'counter':
      return counterValue(metric.name, metric.value);
    case 'latency':
      return `${formatNumber(Math.round(metric.ms))} ms`;
    case 'last_active':
      return formatDayHour(metric.hour, now);
  }
}

export interface StatusLine {
  readonly level: Level;
  readonly word: string;
  readonly detail: string | null;
}

/** What a card says about its entry; null for a link-only one (it has no status). */
export function statusLine(
  reg: Reg,
  entry: RegistryEntry,
  state: EntryState | undefined,
  now: Date,
): StatusLine | null {
  if (entry.status_type === 'link_only' || state?.level === 'link') return null;
  if (!state) return { level: 'unknown', word: '未知', detail: null };
  if (state.level === 'unmonitored') return { level: 'unmonitored', word: '未接入监控', detail: null };
  if (state.reason === 'never_checked') return { level: 'unknown', word: '尚未检查', detail: null };
  if (state.reason === 'unreachable' && state.consecutive_failures > 0) {
    return { level: state.level, word: '无法连接', detail: `连续 ${state.consecutive_failures} 次` };
  }
  const metric = metricText(state.metric, now);
  const reason = state.level !== 'ok' && state.reason ? signalName(reg, entry.id, state.reason) : null;
  // A level that is not ok says why first; the number then waits for its page.
  return { level: state.level, word: LEVEL[state.level].word, detail: reason ?? metric };
}

/**
 * Home's own entry (status `self`), which the home view leaves out: judged as the Worker judges it (evaluate.ts), from
 * the view's last tick and its `tick_stale` item (the strip's); never checked before the first tick.
 */
export function selfState(entry: RegistryEntry, view: ShellFields | undefined): EntryState | undefined {
  if (view === undefined) return undefined;
  const tick = view.refresh.last_tick_at;
  const stale = [...view.attention.items, ...(view.attention.dismissed_items ?? [])].some(
    (item) => item.source === 'dashboard' && item.code === 'tick_stale',
  );
  const verdict: Pick<EntryState, 'level' | 'reason'> =
    tick === null
      ? { level: 'unknown', reason: 'never_checked' }
      : stale
        ? { level: 'critical', reason: 'tick_stale' }
        : { level: 'ok', reason: null };
  return { id: entry.id, ...verdict, checked_at: tick, consecutive_failures: 0, top_signals: [], metric: null };
}

/**
 * The entries' states as the home view gives them, with Home's own (selfState); undefined while it loads, none (every
 * card 未知) when it cannot be read.
 */
export function entryStates(
  entries: readonly RegistryEntry[],
  view: (ShellFields & { readonly entries: readonly EntryState[] }) | undefined,
  failed = false,
): EntryState[] | undefined {
  if (view === undefined) return failed ? [] : undefined;
  const self = entries.find((entry) => entry.status_type === 'self');
  const own = self === undefined ? undefined : selfState(self, view);
  return own === undefined ? [...view.entries] : [...view.entries, own];
}
