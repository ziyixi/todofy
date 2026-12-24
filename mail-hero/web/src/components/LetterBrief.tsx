import type { MessageNote } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { APPS, appUrl } from '@ziyixi/ui-shell';

/** Where Tasks opens a task, in the zone of this page. */
function taskUrl(id: string): string {
  const path = `/?task=${encodeURIComponent(id)}`;
  const tasks = APPS.find((app) => app.id === 'tasks');
  return tasks === undefined ? path : appUrl(tasks, window.location, path);
}

/** The letter's one sentence as Todofy wrote it, and the way to the task it became. */
export function LetterBrief({ note }: { note: MessageNote | undefined }) {
  if (!note?.brief && !note?.taskId) return null;
  return (
    <p className="letter-sum">
      {note.brief}
      {note.taskId && (
        <a className="letter-task" href={taskUrl(note.taskId)} target="_blank" rel="noopener noreferrer">
          已经在 Tasks 里
        </a>
      )}
    </p>
  );
}
