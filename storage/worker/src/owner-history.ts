/** The owner API's history (storage.ui.v1 history.proto): each namespace's UTC days, and the second copies' drills. */
import { create, type MessageShape } from '@ziyixi/proto/protobuf';
import { timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { BackupCopy_DrillState, BackupCopySchema, NamespaceDaySchema } from '@ziyixi/proto/storage/ui/v1/history_pb';
import type { CopyDrill, CopyFacts } from './copies.ts';
import type { NamespaceDay } from './quota.ts';
import type { WriteDay } from './write-days.ts';

const timestamp = (milliseconds: number) => timestampFromDate(new Date(milliseconds));

/** The days either record knows, by day and then namespace: a namespace's opening bytes and what was written into it. */
export function dayMessages(
  opening: readonly NamespaceDay[],
  writes: readonly WriteDay[],
): MessageShape<typeof NamespaceDaySchema>[] {
  const nameOf = (row: { readonly day: string; readonly namespace: string }) =>
    'namespaces/' + row.namespace + '/days/' + row.day;
  const days = new Map<string, { day: string; namespace: string; start?: number; write?: WriteDay }>();
  for (const { day, namespace, bytes } of opening)
    days.set(nameOf({ day, namespace }), { day, namespace, start: bytes });
  for (const write of writes) {
    const { day, namespace } = write;
    days.set(nameOf(write), { ...days.get(nameOf(write)), day, namespace, write });
  }
  return [...days]
    .sort(([, a], [, b]) => a.day.localeCompare(b.day) || a.namespace.localeCompare(b.namespace))
    .map(([name, { start, write }]) =>
      create(NamespaceDaySchema, {
        name,
        ...(start === undefined ? {} : { startBytes: start }),
        ...(write === undefined
          ? {}
          : { objectCount: write.objects, writtenBytes: write.bytes, failureCount: write.failures }),
        ...(write !== undefined && write.last_time > 0 ? { lastWriteTime: timestamp(write.last_time) } : {}),
      }),
    );
}

const DRILLS: Readonly<Record<CopyDrill, BackupCopy_DrillState>> = {
  waiting: BackupCopy_DrillState.WAITING,
  passed: BackupCopy_DrillState.PASSED,
  failed: BackupCopy_DrillState.FAILED,
  elsewhere: BackupCopy_DrillState.ELSEWHERE,
};

export function copyMessage(copy: CopyFacts): MessageShape<typeof BackupCopySchema> {
  return create(BackupCopySchema, {
    app: copy.app,
    namespace: copy.namespace,
    drillState: DRILLS[copy.drill],
    ...(copy.drillTime > 0 ? { drillTime: timestamp(copy.drillTime) } : {}),
    ...(copy.passTime > 0 ? { lastPassTime: timestamp(copy.passTime) } : {}),
    provenBackup: copy.proven,
    failureReason: copy.reason,
    tableCount: copy.tables,
    rowCount: copy.rows,
    fileCount: copy.files,
    checkedBytes: copy.bytes,
  });
}
