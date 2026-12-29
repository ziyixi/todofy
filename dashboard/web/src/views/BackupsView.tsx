import { bars, timeline, type Colour, type Share, type TimelineLane } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts as Line, Figure, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import type { OpsView, RegistryEntry } from '../../../worker/src/api-types.ts';
import type { AppBackup } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { toApiError } from '../api/client';
import { useBackupOverview, useBackupStatus } from '../api/queries';
import { BackupExtraFacts, LastBackup } from '../components/AppSections';
import { unreadWord } from '../components/PageRead';
import { Facts, Notice, Pill } from '../components/ui';
import { appBackup, copyTroubled, homeBackup, NOT_REPORTED, type BackupState } from '../lib/backup';
import { formatRelative } from '../lib/format';
import type { Tone } from '../lib/labels';
import { backupRuns } from '../lib/past';
import { appGroups, appHash, readsStatus, type Reg } from '../lib/registry';

interface Row {
  readonly entry: RegistryEntry;
  readonly group: string;
  readonly backup: BackupState;
  readonly extra: AppBackup | undefined;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The axis reaches back to the oldest backup shown, within these. */
const REACH = [DAY_MS, 14 * DAY_MS] as const;

const BAND: Readonly<Record<Tone, Colour>> = {
  ok: 'ok-soft',
  info: 'ok-soft',
  neutral: 'quiet',
  warn: 'warn',
  danger: 'danger',
};

const ago = (iso: string, now: Date): number => now.getTime() - Date.parse(iso);

/** Every app that reports a backup, and the others by why nothing is known of theirs. */
function read(reg: Reg, ops: OpsView, own: BackupState, apps: readonly AppBackup[]) {
  const entries = appGroups(reg).flatMap(({ domain, entries: all }) =>
    all.map((entry) => ({ entry, group: domain.name })),
  );
  const reads = (entry: RegistryEntry) => entry.status_type === 'self' || readsStatus(entry, ops);
  const rows = entries
    .filter(({ entry }) => reads(entry))
    .map(({ entry, group }): Row => ({
      entry,
      group,
      backup: entry.status_type === 'self' ? own : appBackup(ops.apps.find((card) => card.entry === entry.id)),
      extra: apps.find((app) => app.entry === entry.id),
    }));
  const unread = entries.map(({ entry }) => entry).filter((entry) => !reads(entry));
  const unlisted = [
    {
      why: '不报告备份',
      names: rows.filter((row) => row.backup.label === NOT_REPORTED).map((row) => row.entry.name),
    },
    { why: '未接入监控', names: unread.filter((entry) => entry.status_type === 'none').map((entry) => entry.name) },
    { why: 'Home 不读状态', names: unread.filter((entry) => entry.status_type !== 'none').map((entry) => entry.name) },
  ].filter((group) => group.names.length > 0);
  return { shown: rows.filter((row) => row.backup.label !== NOT_REPORTED), unlisted };
}

/** Every app on one time axis: a band from its newest complete backup to now, and what was made or checked of it. */
function Ages({ rows, now, onPick }: { rows: readonly Row[]; now: Date; onPick: (entry: string) => void }) {
  const drawing = useMemo(() => {
    const oldest = Math.max(0, ...rows.map(({ backup }) => (backup.at === null ? 0 : ago(backup.at, now))));
    const from = now.getTime() - Math.min(REACH[1], Math.max(REACH[0], oldest * 1.15));
    return timeline({
      label: '每个应用最近一次完整备份、第二副本和读回校验',
      from,
      to: now.getTime(),
      laneHeight: 25,
      lanes: rows.map(({ entry, group, backup, extra }): TimelineLane => {
        const pick = () => onPick(entry.id);
        return {
          name: entry.name,
          group,
          note: backup.tone === 'ok' && backup.at !== null ? formatRelative(backup.at, now) : backup.label,
          pick,
          runs: [
            ...(backup.at === null
              ? []
              : [
                  {
                    from: Math.max(from, Date.parse(backup.at)),
                    to: now.getTime(),
                    colour: BAND[backup.tone],
                    tip: {
                      title: entry.name,
                      rows: [{ name: '最近一份', value: formatRelative(backup.at, now) }],
                      note: backup.label,
                    },
                    pick,
                  },
                ]),
            ...backupRuns(backup.at, extra, now)
              .filter((run) => run.from >= from)
              .map((run) => ({ ...run, pick })),
          ],
        };
      }),
    });
  }, [rows, now, onPick]);
  return (
    <Panel
      title="每份备份有多新"
      note="色带从最近一份完整备份画到现在，越短越新；点一行看它的副本和校验"
      aside={
        <Legend
          items={[
            { name: '完整备份', colour: 1 },
            { name: '第二副本', colour: 4 },
            { name: '读回校验', colour: 'ok' },
            { name: '过旧或失败', colour: 'warn' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

const LONGEST = 4;

/** When the newest backup that was read back came through; undefined for one that did not. */
const passedAt = (extra: AppBackup | undefined): string | null | undefined =>
  extra?.backup?.verification?.result === 'passed' ? extra.backup.verification.end_time : undefined;

/** How long ago something was, the longest first. */
function agesOf(
  rows: readonly Row[],
  time: (row: Row) => string | null | undefined,
  now: Date,
  onPick: (entry: string) => void,
): Share[] {
  return rows
    .flatMap((row): Share[] => {
      const at = time(row);
      if (at == null) return [];
      return [
        {
          name: row.entry.name,
          value: Math.max(0.1, ago(at, now) / HOUR_MS),
          text: formatRelative(at, now),
          pick: () => onPick(row.entry.id),
        },
      ];
    })
    .toSorted((a, b) => b.value - a.value);
}

/** One of the three things a backup should have: how many apps have it, and where it is the oldest. */
function Have({
  title,
  sub,
  parts,
  total,
  recent,
  unread = false,
}: {
  title: string;
  sub: string;
  parts: readonly Share[];
  total: number;
  /** Counts only what is no older than this many hours. */
  recent?: number;
  /** The answer it counts is not there: nobody knows how many, which is not none. */
  unread?: boolean;
}) {
  const drawing = useMemo(() => bars({ label: title, parts: parts.slice(0, LONGEST) }), [title, parts]);
  const have = recent === undefined ? parts.length : parts.filter(({ value }) => value <= recent).length;
  return (
    <Figure title={title} number={unread ? '—' : String(have)} unit={`/ ${String(total)} 个应用`} sub={sub} span={4}>
      {parts.length === 0 ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

interface WindowProps {
  row: Row;
  /** In place of its copy and its verification while they are not read (unreadWord). */
  unread: string | null;
  now: Date;
  onClose: () => void;
}

function BackupWindow({ row, unread, now, onClose }: WindowProps) {
  const { entry, backup, extra } = row;
  return (
    <Detail title={`${entry.name}的备份`} onClose={onClose}>
      <p>
        <Pill tone={backup.tone}>{backup.label}</Pill>
      </p>
      <Facts>
        <LastBackup backup={backup} now={now} />
        <BackupExtraFacts extra={extra} unread={unread} lastBackupAt={backup.at} now={now} />
      </Facts>
      {backup.note !== null ? <p className="small muted">{backup.note}</p> : null}
      <p className="small">
        <a href={appHash(entry.id)}>{entry.name} 的应用页 →</a>
      </p>
    </Detail>
  );
}

/**
 * 备份 `#/backups` (DESIGN 4.10; docs/design.md "Home's pages"): every app's backup as it reports it (its last complete
 * backup and its backup signals, through its ops-v1 status) and Home's own (GetBackupStatus), each with its second copy
 * and newest verification as GetBackupOverview answers them, on one time axis; nothing stands in for what is not
 * reported.
 */
export function BackupsView({ registry, ops, now }: { registry: Reg; ops: OpsView; now: Date }) {
  const status = useBackupStatus(true);
  const copies = useBackupOverview(true);
  const own = useMemo(() => homeBackup(status.data, status.isError), [status.data, status.isError]);
  const apps = copies.data?.apps;
  const unread = unreadWord(copies);
  // The charts' clock is the newest answer's: they repaint when the page reads again, not every few seconds.
  const answered = Math.max(Date.parse(ops.generated_at), status.dataUpdatedAt, copies.dataUpdatedAt);
  const at = useMemo(() => new Date(answered), [answered]);
  const [picked, setPicked] = useState<string | null>(null);
  const { shown, unlisted } = useMemo(() => read(registry, ops, own, apps ?? []), [registry, ops, own, apps]);
  const have = useMemo(
    () => ({
      made: agesOf(shown, ({ backup }) => backup.at, at, setPicked),
      copied: agesOf(shown, ({ extra }) => extra?.backup?.second_copy?.copy_time, at, setPicked),
      checked: agesOf(shown, ({ extra }) => passedAt(extra), at, setPicked),
    }),
    [shown, at],
  );
  const attention = shown.filter(({ backup }) => backup.tone === 'warn' || backup.tone === 'danger');
  const troubled = shown.filter(({ extra }) => copyTroubled(extra?.backup?.second_copy));
  const row = shown.find(({ entry }) => entry.id === picked);
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">备份</h1>
      <Line
        items={[
          {
            name: '有备份记录',
            value: `${String(shown.filter(({ backup }) => backup.at !== null).length)} / ${String(shown.length)}`,
          },
          {
            name: '过旧或失败',
            value: attention.length === 0 ? '没有' : attention.map(({ entry }) => entry.name).join('、'),
          },
          ...(troubled.length === 0
            ? []
            : [{ name: '第二副本有问题', value: troubled.map(({ entry }) => entry.name).join('、') }]),
          ...unlisted.map(({ why, names }) => ({ name: why, value: `${String(names.length)} 个` })),
        ]}
      />
      {copies.isError && apps === undefined ? (
        <Notice tone="warn">读不到第二副本和读回校验的记录：{toApiError(copies.error).message}</Notice>
      ) : null}
      <Board>
        <Ages rows={shown} now={at} onPick={setPicked} />
        <Have title="一天之内备份过" sub="下面是隔得最久的几个" parts={have.made} total={shown.length} recent={26} />
        <Have
          title="有第二副本"
          sub="在另一家存着的一份，隔得最久的几个"
          parts={have.copied}
          total={shown.length}
          unread={unread !== null}
        />
        <Have
          title="读回来校验过"
          sub="把备份读回来核对，隔得最久的几个"
          parts={have.checked}
          total={shown.length}
          unread={unread !== null}
        />
      </Board>
      {unlisted.length === 0 ? null : (
        <p className="small muted">
          没有画在上面的：{unlisted.map(({ why, names }) => `${why} ${names.join('、')}`).join('；')}。
        </p>
      )}
      {row === undefined ? null : <BackupWindow row={row} unread={unread} now={now} onClose={() => setPicked(null)} />}
    </div>
  );
}
