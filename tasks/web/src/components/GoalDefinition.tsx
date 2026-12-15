import type { ReactNode } from 'react';
import { Check, Circle, ExternalLink, SquarePen } from 'lucide-react';
import { Checkbox } from '@ziyixi/ui-kit';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { KeyResultSchema, type KeyResult } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import DescriptionMarkdown from './DescriptionMarkdown';
import { goalDate } from './GoalProgress';

/** The objective above the result's title, its Source link, and Edit key result beside the title. */
function GoalHeading({
  goal,
  objectiveTitle,
  onEdit,
}: {
  goal: KeyResult;
  objectiveTitle?: string;
  onEdit: () => void;
}) {
  return (
    <>
      <p className="goal-objective-caption">
        {objectiveTitle}
        {(goal.archived || goal.objectiveArchived) && <span className="goal-archived">Archived</span>}
        {goal.sourceUrl && (
          <a className="goal-evidence" href={goal.sourceUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={13} />
            Source
          </a>
        )}
      </p>
      <div className="goal-title-row">
        <h2>{goal.title}</h2>
        <button className="icon-button" aria-label="Edit key result" onClick={onEdit}>
          <SquarePen size={16} />
        </button>
      </div>
    </>
  );
}

// feature: goals.milestones
// ui: goals/milestones
export function GoalDefinition({
  goal,
  objectiveTitle,
  timeZone,
  saving,
  onUpdate,
  onEdit,
  children,
}: {
  goal: KeyResult;
  objectiveTitle?: string;
  timeZone: string;
  saving: boolean;
  onUpdate: (values: MessageInitShape<typeof KeyResultSchema>, paths: string[]) => Promise<void>;
  onEdit: () => void;
  children: ReactNode;
}) {
  const confirmed = goal.milestones.filter((item) => item.completed).length;
  return (
    <article className="goal-definition">
      <GoalHeading goal={goal} objectiveTitle={objectiveTitle} onEdit={onEdit} />
      {goal.kind !== 'exploration' && (goal.floorText || goal.targetText) && (
        <dl className={`goal-bounds ${!goal.floorText || !goal.targetText ? 'goal-single-bound' : ''}`}>
          {goal.floorText && (
            <div>
              <dt>Floor</dt>
              <dd>{goal.floorText}</dd>
            </div>
          )}
          {goal.targetText && (
            <div>
              <dt>Ceiling</dt>
              <dd>{goal.targetText}</dd>
            </div>
          )}
        </dl>
      )}
      {goal.notes && (
        // feature: goals.notes.markdown
        <div className="goal-notes description-preview">
          <DescriptionMarkdown>{goal.notes}</DescriptionMarkdown>
        </div>
      )}
      {goal.kind === 'outcome' ? (
        <section className="goal-outcomes" aria-labelledby="goal-outcomes-heading">
          <div className="goal-section-heading">
            <h3 id="goal-outcomes-heading">Result progress</h3>
            <span>
              {confirmed} {confirmed === 1 ? 'milestone' : 'milestones'} confirmed
            </span>
          </div>
          <p className="goal-muted">Confirm milestones from actual results.</p>
          {goal.milestones.length ? (
            <ul className="goal-milestones">
              {goal.milestones.map((milestone) => (
                <li key={milestone.id}>
                  <button
                    className={`complete-button ${milestone.completed ? 'is-completed' : ''}`}
                    disabled={saving}
                    aria-label={`${milestone.completed ? 'Reopen' : 'Confirm'} milestone ${milestone.title}`}
                    onClick={() =>
                      void onUpdate(
                        {
                          milestones: goal.milestones.map((value) =>
                            value.id === milestone.id
                              ? {
                                  ...value,
                                  completed: !value.completed,
                                }
                              : value,
                          ),
                        },
                        ['milestones'],
                      )
                    }
                  >
                    {milestone.completed ? <Check size={13} /> : <Circle size={21} />}
                  </button>
                  <span>{milestone.title}</span>
                  <time>{goalDate(milestone.completeTime, timeZone) || '—'}</time>
                </li>
              ))}
            </ul>
          ) : (
            <p className="goal-muted goal-no-milestones">No milestones defined.</p>
          )}
          <div className="goal-checkbox goal-result-completion">
            <Checkbox
              checked={goal.completed}
              disabled={saving}
              onChange={(completed) => void onUpdate({ completed }, ['completed'])}
            >
              Result confirmed complete
            </Checkbox>
          </div>
        </section>
      ) : (
        <section className="goal-outcomes">
          <h3>{goal.kind === 'routine' ? 'Routine' : 'Exploration'}</h3>
          <p className="goal-muted">
            {goal.kind === 'routine'
              ? 'Record how this routine is going and what needs adjustment.'
              : 'Keep notes on what you tried, learned and want to explore next.'}
          </p>
        </section>
      )}
      {children}
    </article>
  );
}
