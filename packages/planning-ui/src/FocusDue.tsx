import { useId } from 'react';
import { Plus } from 'lucide-react';
import { clockTime, displayedTitle } from './domain';
import { words } from './i18n';
import { dueToday } from './today';
import type { Language, PlanState, PlanningTask } from './model';

// feature: focus.due-today
// ui: focus/due
/** Tasks due today, each with the button that puts it into today's empty Focus; nothing without one. */
export function FocusDue({
  plan,
  language,
  busy,
  onOpen,
  onAdd,
}: {
  plan: PlanState;
  language: Language;
  busy: boolean;
  onOpen: (task: PlanningTask) => void;
  /** `openChildren`: Plan holds open children of the task. */
  onAdd: (task: PlanningTask, openChildren: boolean) => void;
}) {
  const text = words(language);
  const headingId = useId();
  const due = dueToday(plan.tasks, plan.today);
  if (!due.length) return null;
  return (
    <section className="plus-focus-due" aria-labelledby={headingId}>
      <h2 id={headingId}>{text.dueToday}</h2>
      <ul>
        {due.map((task) => {
          const title = displayedTitle(task.title);
          const time = task.dueDatetime ? clockTime(task.dueDatetime, task.dueTimezone || plan.timezone, language) : '';
          return (
            <li key={task.id}>
              <button type="button" className="plus-focus-due-title" onClick={() => onOpen(task)}>
                {title}
              </button>
              {time && <small>{time}</small>}
              <button
                type="button"
                className="plus-button"
                disabled={busy}
                aria-label={`${text.doToday}: ${title}`}
                onClick={() =>
                  onAdd(
                    task,
                    plan.tasks.some((child) => child.parentId === task.id),
                  )
                }
              >
                <Plus size={14} />
                {text.doToday}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
