import type { EntryState, RegistryEntry } from '../../../worker/src/api-types.ts'
import { statusLine } from '../lib/entry-status'
import { appHash } from '../lib/registry'
import { useSignalsDismissed } from './AttentionActions'
import { EntryIcon, LevelMark } from './status'
import { CardLink, Grid, Parts, Pill } from './ui'

/**
 * One app as a card (首页's apps, 应用): its icon and name, one status mark and its one number or reason; the whole card
 * opens the app's page. `described` adds the registry's one-line description (应用; two lines at most on a phone). While the home view loads the
 * status line is a placeholder; a warning whose reminders the owner dismissed says so instead of its level.
 */
export function AppCard({ entry, state, loading, described = false, now }: {
  entry: RegistryEntry
  state: EntryState | undefined
  loading: boolean
  described?: boolean
  now: Date
}) {
  const line = loading ? null : statusLine(entry, state, now)
  const dismissed = useSignalsDismissed(entry.id, state?.top_signals ?? [], state?.level)
  const label = line === null ? `${entry.name}，查看应用页` : `${entry.name}：${dismissed ? '本批提醒已关闭' : line.word}${line.detail ? `，${line.detail}` : ''}，查看应用页`
  return (
    <li>
      <CardLink href={appHash(entry.id)} label={label} className="card-compact">
        <span className="cluster">
          <EntryIcon icon={entry.icon} accent={entry.accent} small />
          <span className="card-title">{entry.name}</span>
        </span>
        {described ? <span className="small muted card-desc">{entry.description}</span> : null}
        {loading ? (
          <span className="skeleton-line" aria-hidden="true" />
        ) : line === null ? (
          <span className="small muted">{entry.host ?? '仅链接'}</span>
        ) : (
          // The level and its reason wrap as whole parts: a reason never splits mid-phrase or leaves a "·" behind.
          <Parts className="small">
            {[
              dismissed ? <Pill key="level" tone="neutral">提醒已关闭</Pill> : <LevelMark key="level" level={line.level} word={line.word} size={10} />,
              line.detail ? <span key="detail" className="muted">{line.detail}</span> : null,
            ]}
          </Parts>
        )}
      </CardLink>
    </li>
  )
}

/**
 * The apps as cards, in the order given (registry order: a card never moves because of its status). 首页 and 应用 lay
 * them out by the same rule at every width (two to a row on a phone); 应用's one-line descriptions show at every width.
 */
export function AppGrid({ entries, states, now, described = false, label }: {
  entries: readonly RegistryEntry[]
  /** The home view's entries; undefined while it loads. */
  states: readonly EntryState[] | undefined
  now: Date
  described?: boolean
  label: string
}) {
  return (
    <Grid list narrow label={label}>
      {entries.map((entry) => (
        <AppCard key={entry.id} entry={entry} state={states?.find((state) => state.id === entry.id)} loading={states === undefined} described={described} now={now} />
      ))}
    </Grid>
  )
}
