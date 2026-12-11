import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { KeyResult, Objective } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api, describeError } from '../api';
import { Dialog } from './Dialog';

type SavedGoal = Objective | KeyResult;
interface EditorProps {
  year: number;
  objectives: readonly Objective[];
  objective?: Objective;
  keyResult?: KeyResult;
  kind: 'objective' | 'keyResult';
  onClose: () => void;
  onSaved: (goal: SavedGoal) => Promise<void>;
}

interface Milestone {
  id: string;
  title: string;
  completed: boolean;
}
interface GoalDraft {
  title: string;
  description: string;
  objectiveId: string;
  resultKind: string;
  floorText: string;
  targetText: string;
  notes: string;
  milestones: Milestone[];
  sourceUrl: string;
  archived: boolean;
}
type SetField = <K extends keyof GoalDraft>(key: K, value: GoalDraft[K]) => void;
type SetMilestones = (change: (current: Milestone[]) => Milestone[]) => void;

/** A key result's own fields, or a new outcome's. */
function resultDraft(keyResult: KeyResult | undefined) {
  return {
    resultKind: keyResult?.kind || 'outcome',
    floorText: keyResult?.floorText ?? '',
    targetText: keyResult?.targetText ?? '',
    notes: keyResult?.notes ?? '',
    milestones:
      keyResult?.milestones.map((milestone) => ({
        id: milestone.id,
        title: milestone.title,
        completed: milestone.completed,
      })) ?? [],
  };
}

/** The draft this opening of the editor starts from: the goal's own values, or a new goal's defaults. */
function initialDraft({ objectives, objective, keyResult, kind }: EditorProps): GoalDraft {
  const item = kind === 'objective' ? objective : keyResult;
  return {
    title: item?.title ?? '',
    description: objective?.description ?? '',
    objectiveId: keyResult?.objectiveId ?? objective?.id ?? objectives[0]?.id ?? '',
    ...resultDraft(keyResult),
    sourceUrl: item?.sourceUrl ?? '',
    archived: item?.archived ?? false,
  };
}

function writeObjective({ year, objectives, objective }: EditorProps, draft: GoalDraft, requestId: string) {
  const values = {
    name: objective?.name,
    title: draft.title.trim(),
    description: draft.description,
    sourceUrl: draft.sourceUrl,
    archived: draft.archived,
  };
  return objective
    ? api.updateObjective({
        objective: values,
        etag: objective.etag,
        requestId,
        updateMask: {
          paths: ['title', 'description', 'source_url', 'archived'],
        },
      })
    : api.createObjective({
        objective: { ...values, year, sortOrder: objectives.length },
        requestId,
      });
}

function writeKeyResult({ keyResult }: EditorProps, draft: GoalDraft, requestId: string) {
  const values = {
    name: keyResult?.name,
    title: draft.title.trim(),
    objectiveId: draft.objectiveId,
    kind: draft.resultKind,
    floorText: draft.floorText,
    targetText: draft.targetText,
    notes: draft.notes,
    milestones: draft.milestones,
    sourceUrl: draft.sourceUrl,
    archived: draft.archived,
  };
  return keyResult
    ? api.updateKeyResult({
        keyResult: values,
        etag: keyResult.etag,
        requestId,
        updateMask: {
          paths: [
            'title',
            'objective_id',
            'kind',
            'floor_text',
            'target_text',
            'notes',
            'milestones',
            'source_url',
            'archived',
          ],
        },
      })
    : api.createKeyResult({ keyResult: values, requestId });
}

/** An outcome's milestones (at most 20): each needs a title; a new one has no ID yet. */
function MilestoneFields({ milestones, setMilestones }: { milestones: Milestone[]; setMilestones: SetMilestones }) {
  return (
    <fieldset className="goal-milestone-fields">
      <legend>Milestones</legend>
      {milestones.map((milestone, index) => (
        <div key={milestone.id || `new-${index}`}>
          <input
            aria-label={`Milestone ${index + 1}`}
            required
            maxLength={300}
            value={milestone.title}
            onChange={(event) =>
              setMilestones((current) =>
                current.map((value, position) =>
                  position === index ? { ...value, title: event.target.value } : value,
                ),
              )
            }
          />
          <button
            className="icon-button"
            type="button"
            aria-label={`Remove milestone ${index + 1}`}
            onClick={() => setMilestones((current) => current.filter((_, position) => position !== index))}
          >
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      {milestones.length < 20 && (
        <button
          type="button"
          className="text-button"
          onClick={() => setMilestones((current) => [...current, { id: '', title: '', completed: false }])}
        >
          <Plus size={14} />
          Add milestone
        </button>
      )}
    </fieldset>
  );
}

/** A key result's objective, kind, floor, ceiling, notes and, for an outcome, its milestones. */
function KeyResultFields({
  objectives,
  draft,
  setField,
  setMilestones,
}: {
  objectives: readonly Objective[];
  draft: GoalDraft;
  setField: SetField;
  setMilestones: SetMilestones;
}) {
  return (
    <>
      <div className="goal-form-pair">
        <label>
          Objective
          <select required value={draft.objectiveId} onChange={(event) => setField('objectiveId', event.target.value)}>
            {objectives.map((value) => (
              <option key={value.id} value={value.id}>
                {value.title}
                {value.archived ? ' · Archived' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          Kind
          <select value={draft.resultKind} onChange={(event) => setField('resultKind', event.target.value)}>
            <option value="outcome">Outcome</option>
            <option value="routine">Routine</option>
            <option value="exploration">Exploration</option>
          </select>
        </label>
      </div>
      <label>
        Floor
        <textarea
          rows={2}
          maxLength={2000}
          value={draft.floorText}
          onChange={(event) => setField('floorText', event.target.value)}
        />
      </label>
      <label>
        Ceiling
        <textarea
          rows={2}
          maxLength={2000}
          value={draft.targetText}
          onChange={(event) => setField('targetText', event.target.value)}
        />
      </label>
      <label>
        Notes
        <textarea
          rows={3}
          maxLength={8000}
          value={draft.notes}
          onChange={(event) => setField('notes', event.target.value)}
        />
      </label>
      {draft.resultKind === 'outcome' && (
        <MilestoneFields milestones={draft.milestones} setMilestones={setMilestones} />
      )}
    </>
  );
}

// feature: goals.edit
/** A draft belongs to this opening of the editor; background reads never replace the owner's typing. */
export function GoalEditor(props: EditorProps) {
  const { objectives, objective, keyResult, kind, onClose, onSaved } = props;
  const item = kind === 'objective' ? objective : keyResult;
  const [draft, setDraft] = useState(() => initialDraft(props));
  const setField: SetField = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const setMilestones: SetMilestones = (change) =>
    setDraft((current) => ({ ...current, milestones: change(current.milestones) }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const saved: SavedGoal =
        kind === 'objective'
          ? await writeObjective(props, draft, requestId)
          : await writeKeyResult(props, draft, requestId);
      await onSaved(saved);
      onClose();
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={`${item ? 'Edit' : 'Add'} ${kind === 'objective' ? 'objective' : 'key result'}`}
      className="goal-editor"
      onClose={onClose}
    >
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <label>
          Title
          <input
            data-autofocus
            required
            maxLength={300}
            value={draft.title}
            onChange={(event) => setField('title', event.target.value)}
          />
        </label>
        {kind === 'objective' ? (
          <label>
            Description
            <textarea
              rows={3}
              maxLength={2000}
              value={draft.description}
              onChange={(event) => setField('description', event.target.value)}
            />
          </label>
        ) : (
          <KeyResultFields objectives={objectives} draft={draft} setField={setField} setMilestones={setMilestones} />
        )}
        <label>
          Source link
          <input
            type="url"
            maxLength={2000}
            placeholder="https://"
            value={draft.sourceUrl}
            onChange={(event) => setField('sourceUrl', event.target.value)}
          />
        </label>
        {item && (
          <label className="goal-checkbox">
            <input
              type="checkbox"
              checked={draft.archived}
              onChange={(event) => setField('archived', event.target.checked)}
            />
            Archived
          </label>
        )}
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button className="secondary-button" type="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy || !draft.title.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

export function GoalFocusEditor({
  keyResult,
  onClose,
  onSaved,
}: {
  keyResult: KeyResult;
  onClose: () => void;
  onSaved: (value: KeyResult) => Promise<void>;
}) {
  const [start, setStart] = useState(keyResult.focusStartMonth);
  const [end, setEnd] = useState(keyResult.focusEndMonth);
  const [text, setText] = useState(keyResult.focusText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const saved = await api.updateKeyResult({
        keyResult: {
          name: keyResult.name,
          focusStartMonth: start,
          focusEndMonth: end,
          focusText: text,
        },
        etag: keyResult.etag,
        requestId,
        updateMask: {
          paths: ['focus_start_month', 'focus_end_month', 'focus_text'],
        },
      });
      await onSaved(saved);
      onClose();
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Adjust current focus" className="goal-editor" onClose={onClose}>
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <div className="goal-form-pair">
          <label>
            From
            <input
              data-autofocus
              type="month"
              required={Boolean(text || end)}
              min={`${keyResult.year}-01`}
              max={`${keyResult.year}-12`}
              value={start}
              onChange={(event) => setStart(event.target.value)}
            />
          </label>
          <label>
            Through
            <input
              type="month"
              required={Boolean(text || start)}
              min={start || `${keyResult.year}-01`}
              max={`${keyResult.year}-12`}
              value={end}
              onChange={(event) => setEnd(event.target.value)}
            />
          </label>
        </div>
        <label>
          Current focus
          <textarea
            rows={3}
            required={Boolean(start || end)}
            maxLength={1000}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="text-button"
          onClick={() => {
            setStart('');
            setEnd('');
            setText('');
          }}
        >
          Clear focus
        </button>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
