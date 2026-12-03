import type { OpsView, RegistryEntry } from '../../../worker/src/api-types.ts'
import { useBackupStatus } from '../api/queries'
import { VerificationFact } from '../components/AppSections'
import { EntryIcon } from '../components/status'
import { Card, Fact, Facts, Grid, Pill, Section, Stats, Time } from '../components/ui'
import { appBackup, appVerification, homeBackup, NOT_REPORTED, type BackupState, type Verification } from '../lib/backup'
import { formatNumber } from '../lib/format'
import { appGroups, appHash, type Reg } from '../lib/registry'

/**
 * 备份 `#/backups` (DESIGN 4.10; docs/design.md "Home's pages"): every app's backup as it reports it (its last complete
 * backup and its backup signals, through its ops-v1 status) and Home's own (GetBackupStatus), in 应用's order, with an
 * app's newest verification once one ended. The second copies are added to each card when Home learns them; nothing
 * stands in for them before.
 */
export function BackupsView({ registry, ops, now }: { registry: Reg; ops: OpsView; now: Date }) {
  const own = useBackupStatus(true)
  // The apps in 应用's order (Home itself last, under 平台): those Home reads a status of, and Home's own.
  const rows: { entry: RegistryEntry; backup: BackupState; verification: Verification | null }[] = appGroups(registry)
    .flatMap(({ entries }) => entries)
    .filter((entry) => entry.status_type === 'ops_v1' || entry.status_type === 'self')
    .map((entry) => {
      if (entry.status_type === 'self') return { entry, backup: homeBackup(own.data), verification: null }
      const card = ops.apps.find((candidate) => candidate.entry === entry.id)
      return { entry, backup: appBackup(card), verification: appVerification(card) }
    })
  // An app that reports no backup at all is named once below the cards, not given a card of its own; so is one whose
  // status Home does not read (not connected, or probed or linked only), each with why.
  const silent = rows.filter((row) => row.backup.label === NOT_REPORTED)
  const unread = appGroups(registry)
    .flatMap(({ entries }) => entries)
    .filter((entry) => entry.status_type !== 'ops_v1' && entry.status_type !== 'self')
  const unlisted = [
    { why: '不报告备份', names: silent.map((row) => row.entry.name) },
    { why: '未接入监控', names: unread.filter((entry) => entry.status_type === 'none').map((entry) => entry.name) },
    { why: 'Home 不读状态', names: unread.filter((entry) => entry.status_type !== 'none').map((entry) => entry.name) },
  ].filter((group) => group.names.length > 0)
  const shown = rows.filter((row) => row.backup.label !== NOT_REPORTED)
  const reported = rows.filter((row) => row.backup.at !== null).length
  const attention = rows.filter((row) => row.backup.tone === 'warn' || row.backup.tone === 'danger').length
  return (
    <div className="view">
      <div className="view-head">
        <h1>备份</h1>
        <p className="small muted">各应用自己报告的最近一次完整备份。</p>
      </div>
      <Stats
        label="备份概况"
        items={[
          { label: '有备份记录', value: `${formatNumber(reported)} / ${formatNumber(shown.length)}` },
          { label: '过旧或失败', value: formatNumber(attention) },
        ]}
      />
      <Section id="backups-apps" title="应用">
        <Grid list label="各应用的备份">
          {shown.map(({ entry, backup, verification }) => (
            <li key={entry.id}>
              <BackupCard entry={entry} backup={backup} verification={verification} now={now} />
            </li>
          ))}
        </Grid>
        {unlisted.length > 0 ? (
          <ul className="small muted" aria-label="没有列出的应用">
            {unlisted.map((group) => <li key={group.why}>{group.why}：{group.names.join('、')}。</li>)}
          </ul>
        ) : null}
      </Section>
    </div>
  )
}

function BackupCard({ entry, backup, verification, now }: { entry: RegistryEntry; backup: BackupState; verification: Verification | null; now: Date }) {
  return (
    <Card
      id={`backup-${entry.id}`}
      title={
        <span className="cluster">
          <EntryIcon icon={entry.icon} accent={entry.accent} small />
          <a href={appHash(entry.id)}>{entry.name}</a>
        </span>
      }
      actions={<Pill tone={backup.tone}>{backup.label}</Pill>}
    >
      {/* The value always under its label: every card reads the same, however long its time. */}
      <Facts stacked>
        <Fact label="上次完整备份">{backup.at !== null ? <Time iso={backup.at} now={now} /> : '没有记录'}</Fact>
        <VerificationFact verification={verification} lastBackupAt={backup.at} now={now} />
      </Facts>
      {backup.note !== null ? <p className="small muted">{backup.note}</p> : null}
    </Card>
  )
}
