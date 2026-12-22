import type { MessageNote } from '@ziyixi/proto/mailhero/ui/v2/message_pb';

/** The letter's one sentence as Todofy wrote it, and whether it became a task. */
export function LetterBrief({ note }: { note: MessageNote | undefined }) {
  if (!note?.brief && !note?.hasTask) return null;
  return (
    <p className="letter-sum">
      {note.brief}
      {note.hasTask && <span className="letter-task">已经在 Tasks 里</span>}
    </p>
  );
}
