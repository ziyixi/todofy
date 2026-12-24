import { CalendarDays, Check, ChevronRight, Repeat2, Tag, Timer } from 'lucide-react';
import type { Catalog, Task } from '../api';
import { dateLabel } from '../dates';
import { usePhone } from '../phone';
import { repeatLabel } from '../recurrence-controls';
import { planningDraft, TASK_OPTIONS } from '../task-planning';
import { completedLabel, namesDate, namesProject, rowProject, type RowPlace } from '../task-rows';
import { scheduledTime } from '../task-schedule';
import { dateTone, minutesLabel, TONE_COLOR } from '../ui-spec';
import './task-metadata.css';

const stages: Record<string, string> = {
  quarterly: 'Quarter',
  monthly: 'Month',
  weekly: 'Week',
  committed: 'Committed',
};

/**
 * The task's planning facts as tags: stage, Start now, deadline, effort, options, area and lead window. Completed
 * tasks carry no planning tags.
 */
function propertyText(task: Task, today: string) {
  const properties: string[] = [];
  // Completed tasks carry no planning tags.
  const planning = task.completed ? undefined : task;
  if (planning?.stage && stages[planning.stage]) properties.push(`#${stages[planning.stage]}`);
  if (planning?.mustStart) properties.push('#Start now');
  if (task.deadline) properties.push(`#Deadline ${dateLabel(task.deadline, today)}`);
  if (task.effort === 'deep') properties.push('#Deep');
  if (task.effort === 'shallow') properties.push('#Shallow');
  const options = planningDraft(planning);
  for (const [field, , label] of TASK_OPTIONS) {
    if (options[field]) properties.push(`#${label}`);
  }
  if (planning?.area === 'work') properties.push('#Work');
  if (planning?.area === 'personal') properties.push('#Personal');
  if (planning?.leadDays && !planning.mustStart) properties.push(`#Start ${planning.leadDays}d`);
  return properties.join(' · ');
}

// ui: lists/row.date
/**
 * The date in its tone (ui-spec dateTone: overdue, today, tomorrow, else quiet), with a timed task's time on 24 hours.
 * A task due today on Today shows only its time.
 */
function DueDate({ task, today, timeZone, place }: { task: Task; today: string; timeZone: string; place?: RowPlace }) {
  const due = task.dueDate || task.dueDatetime.slice(0, 10);
  const day = namesDate(due, today, place) ? dateLabel(due, today) : '';
  const time = scheduledTime(task.dueDatetime, task.dueTimezone || timeZone);
  if (!due || !(day || time)) return null;
  const tone = dateTone(due, today, 'row', task.completed);
  return (
    <span
      className={tone === 'overdue' ? 'overdue' : ''}
      style={{ color: TONE_COLOR[tone] }}
      data-tone={tone}
      data-due={task.dueDatetime ? 'timed' : 'date'}
    >
      <CalendarDays size={12} />
      {[day, time].filter(Boolean).join(' ')}
    </span>
  );
}

// ui: lists/row.completed
/** When a task on the Completed page was done. */
function CompletedTime({ task, today, timeZone }: { task: Task; today: string; timeZone: string }) {
  const label = completedLabel(task, timeZone, today);
  return label ? (
    <span title={`Completed ${label}`}>
      <Check size={12} />
      {label}
    </span>
  ) : null;
}

/** On a phone, the row's project (or Inbox) after its colour's dot; a wider row names it beside itself. */
function PhoneProject({ task, catalog, place }: { task: Task; catalog: Catalog; place?: RowPlace }) {
  const phone = usePhone();
  if (!phone || !namesProject(task.projectId, place)) return null;
  const project = rowProject(catalog, task.projectId);
  return (
    <span className="task-meta-project">
      <span className="project-dot" style={{ background: project.color }} />
      <span className="task-context-name">{project.title}</span>
    </span>
  );
}

// ui: lists/row.meta
export function TaskMetadata({
  task,
  catalog,
  today,
  place,
  nested,
}: {
  task: Task;
  catalog: Catalog;
  today: string;
  place?: RowPlace;
  /** Inside an expanded branch, whose parent row already names the project. */
  nested: boolean;
}) {
  const text = propertyText(task, today);
  const labels = task.labelIds.flatMap((id) => {
    const label = catalog.labels.find((value) => value.id === id);
    return label ? [label] : [];
  });
  return (
    <span className="task-meta">
      {place?.page === 'completed' && <CompletedTime task={task} today={today} timeZone={catalog.timeZone} />}
      <DueDate task={task} today={today} timeZone={catalog.timeZone} place={place} />
      {task.recurrence && (
        <span title={task.recurrence}>
          <Repeat2 size={12} />
          {repeatLabel(task.recurrence)}
        </span>
      )}
      {task.childCount > 0 && (
        <span>
          <ChevronRight size={12} />
          {task.completedChildCount}/{task.childCount}
        </span>
      )}
      {task.durationMinutes > 0 && (
        <span>
          <Timer size={12} />
          {minutesLabel(task.durationMinutes)}
        </span>
      )}
      <span className="task-native-properties" title={text ? `Task properties: ${text}` : undefined}>
        {text}
      </span>
      {labels.length > 0 && (
        <span className="task-real-labels" title={`Labels: ${labels.map((label) => label.title).join(', ')}`}>
          {labels.map((label) => (
            <span key={label.id} style={{ color: label.color || undefined }}>
              <Tag size={11} />
              {label.title.startsWith('#') ? label.title : `#${label.title}`}
            </span>
          ))}
        </span>
      )}
      {!nested && <PhoneProject task={task} catalog={catalog} place={place} />}
    </span>
  );
}
