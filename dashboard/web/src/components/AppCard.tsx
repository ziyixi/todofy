import type { EntryState, RegistryEntry } from '../../../worker/src/api-types.ts';
import { statusLine } from '../lib/entry-status';
import { appHash } from '../lib/registry';
import { httpsUrl } from '../lib/url';
import { useSignalsDismissed } from './AttentionActions';
import { EntryIcon, LevelMark } from './status';
import { CardLink, Grid, Parts, Pill } from './ui';

/**
 * A card's name: what the card shows, in its order (name, description, status word and reason, or the host of a
 * link-only app; nothing more while it loads), then where it goes. A label must hold the visible text (WCAG 2.5.3).
 */
function cardLabel(
  entry: RegistryEntry,
  line: ReturnType<typeof statusLine> | undefined,
  described: boolean,
  dismissed: boolean,
  inside: boolean,
): string {
  const opens = inside ? '查看应用页' : '打开应用';
  const shown = described ? `${entry.name}，${entry.description}` : entry.name;
  if (line === undefined) return `${shown}，${opens}`;
  if (line === null) return `${shown}，${entry.host ?? '仅链接'}，${opens}`;
  return `${shown}：${dismissed ? '提醒已关闭' : line.word}${line.detail ? `，${line.detail}` : ''}，${opens}`;
}

/**
 * One app as a card (首页's apps, 应用): its icon and name, one status mark and its one number or reason. An app with its
 * own address opens there from the whole card, and its 详情 link in the corner opens the app's page here; one without
 * (a background service) opens its page from the whole card. `described` adds the registry's one-line description (应用; two lines at most on a phone). While the home view loads the
 * status line is a placeholder; a warning whose reminders the owner dismissed says so instead of its level.
 */
export function AppCard({
  entry,
  state,
  loading,
  described = false,
  now,
}: {
  entry: RegistryEntry;
  state: EntryState | undefined;
  loading: boolean;
  described?: boolean;
  now: Date;
}) {
  const line = loading ? null : statusLine(entry, state, now);
  const dismissed = useSignalsDismissed(entry.id, state?.top_signals ?? [], state?.level);
  const url = httpsUrl(entry.url);
  const label = cardLabel(entry, loading ? undefined : line, described, dismissed, url === null);
  return (
    <li className={url === null ? undefined : 'app-card'}>
      <CardLink href={url ?? appHash(entry.id)} label={label} className="card-compact">
        <span className="cluster">
          <EntryIcon icon={entry.icon} accent={entry.accent} small />
          <span className="card-title">{entry.name}</span>
        </span>
        {/* Spaces between the parts (not drawn in this flex column): text read off the card keeps them apart, so the
            label above holds it word for word ("个人 MCP ChatGPT…", not "MCPChatGPT"). */}{' '}
        {described ? <span className="small muted card-desc">{entry.description}</span> : null}{' '}
        {loading ? (
          <span className="skeleton-line" aria-hidden="true" />
        ) : line === null ? (
          <span className="small muted">{entry.host ?? '仅链接'}</span>
        ) : (
          // The level and its reason wrap as whole parts: a reason never splits mid-phrase or leaves a "·" behind.
          <Parts className="small">
            {[
              dismissed ? (
                <Pill key="level" tone="neutral">
                  提醒已关闭
                </Pill>
              ) : (
                <LevelMark key="level" level={line.level} word={line.word} size={10} />
              ),
              line.detail ? (
                <span key="detail" className="muted">
                  {line.detail}
                </span>
              ) : null,
            ]}
          </Parts>
        )}
      </CardLink>
      {url === null ? null : (
        <a className="app-card-detail" href={appHash(entry.id)} aria-label={`详情：${entry.name}`}>
          详情
        </a>
      )}
    </li>
  );
}

/**
 * The apps as cards, in the order given (registry order: a card never moves because of its status). 首页 and 应用 lay
 * them out by the same rule at every width (two to a row on a phone); 应用's one-line descriptions show at every width.
 */
export function AppGrid({
  entries,
  states,
  now,
  described = false,
  label,
}: {
  entries: readonly RegistryEntry[];
  /** The home view's entries; undefined while it loads. */
  states: readonly EntryState[] | undefined;
  now: Date;
  described?: boolean;
  label: string;
}) {
  return (
    <Grid list narrow label={label}>
      {entries.map((entry) => (
        <AppCard
          key={entry.id}
          entry={entry}
          state={states?.find((state) => state.id === entry.id)}
          loading={states === undefined}
          described={described}
          now={now}
        />
      ))}
    </Grid>
  );
}
