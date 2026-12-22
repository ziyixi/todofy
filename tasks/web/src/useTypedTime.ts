import { useState } from 'react';
import type { TaskDraft } from './api';
import type { DroppedTime, TypedTime } from './task-date-actions';

/**
 * The typed time that a form's draft does not keep, for its date picker, until the draft takes another date or keeps
 * times (`keeps`). The date itself is in the draft already; `keep` makes the draft Standalone and gives it the time.
 */
export function useTypedTime(
  dueDate: string,
  keeps: boolean,
  keep: (clock: Pick<TaskDraft, 'dueDatetime' | 'dueTimezone'>) => void,
): { typedTime: TypedTime | undefined; setDropped: (dropped: DroppedTime | undefined) => void } {
  const [dropped, setDropped] = useState<DroppedTime>();
  const typedTime =
    dropped && !keeps && dropped.dueDate === dueDate
      ? {
          time: dropped.time,
          onKeep: () => {
            setDropped(undefined);
            keep({ dueDatetime: dropped.dueDatetime, dueTimezone: dropped.dueTimezone });
          },
        }
      : undefined;
  return { typedTime, setDropped };
}
