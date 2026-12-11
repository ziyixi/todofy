import type { OpsView, RegistryEntry } from '../../../worker/src/api-types.ts';
import type { AppBackup } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { useBackupOverview, useBackupStatus } from '../api/queries';
import { BackupExtraFacts } from '../components/AppSections';
import { EntryIcon } from '../components/status';
import { Card, Fact, Facts, Grid, Pill, Section, Stats, Time } from '../components/ui';
import { appBackup, homeBackup, NOT_REPORTED, type BackupState } from '../lib/backup';
import { formatNumber } from '../lib/format';
import { appGroups, appHash, readsStatus, type Reg } from '../lib/registry';

/**
 * 备份 `#/backups` (DESIGN 4.10; docs/design.md "Home's pages"): every app's backup as it reports it (its last complete
 * backup and its backup signals, through its ops-v1 status) and Home's own (GetBackupStatus), in 应用's order, each with
 * its second copy and newest verification as GetBackupOverview answers them; nothing stands in for what is not reported.
 */
export function BackupsView({ registry, ops, now }: { registry: Reg; ops: OpsView; now: Date }) {
  const own = useBackupStatus(true);
  const overview = useBackupOverview(true);
  // The apps in 应用's order (Home itself last, under 平台): those Home reads a status of (through their Ops entrypoint or
  // their probe's answer), and Home's own.
  const rows: { entry: RegistryEntry; backup: BackupState; extra: AppBackup | undefined }[] = appGroups(registry)
    .flatMap(({ entries }) => entries)
    .filter((entry) => entry.status_type === 'self' || readsStatus(entry, ops))
    .map((entry) => ({
      entry,
      backup:
        entry.status_type === 'self'
          ? homeBackup(own.data)
          : appBackup(ops.apps.find((card) => card.entry === entry.id)),
      extra: overview.data?.apps.find((app) => app.entry === entry.id),
    }));
  // An app that reports no backup at all is named once below the cards, not given a card of its own; so is one whose
  // status Home does not read (not connected, or probed or linked only), each with why.
  const silent = rows.filter((row) => row.backup.label === NOT_REPORTED);
  const unread = appGroups(registry)
    .flatMap(({ entries }) => entries)
    .filter((entry) => entry.status_type !== 'self' && !readsStatus(entry, ops));
  const unlisted = [
    { why: '不报告备份', names: silent.map((row) => row.entry.name) },
    { why: '未接入监控', names: unread.filter((entry) => entry.status_type === 'none').map((entry) => entry.name) },
    { why: 'Home 不读状态', names: unread.filter((entry) => entry.status_type !== 'none').map((entry) => entry.name) },
  ].filter((group) => group.names.length > 0);
  const shown = rows.filter((row) => row.backup.label !== NOT_REPORTED);
  const reported = rows.filter((row) => row.backup.at !== null).length;
  const attention = rows.filter((row) => row.backup.tone === 'warn' || row.backup.tone === 'danger').length;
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
          {shown.map(({ entry, backup, extra }) => (
            <li key={entry.id}>
              <BackupCard entry={entry} backup={backup} extra={extra} now={now} />
            </li>
          ))}
        </Grid>
        {unlisted.length > 0 ? (
          <ul className="small muted" aria-label="没有列出的应用">
            {unlisted.map((group) => (
              <li key={group.why}>
                {group.why}：{group.names.join('、')}。
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
    </div>
  );
}

function BackupCard({
  entry,
  backup,
  extra,
  now,
}: {
  entry: RegistryEntry;
  backup: BackupState;
  extra: AppBackup | undefined;
  now: Date;
}) {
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
        <BackupExtraFacts extra={extra} lastBackupAt={backup.at} now={now} />
      </Facts>
      {backup.note !== null ? <p className="small muted">{backup.note}</p> : null}
    </Card>
  );
}
