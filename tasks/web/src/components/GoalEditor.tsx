import { Plus, Trash2 } from 'lucide-react';
import { Checkbox, Select } from '@ziyixi/ui-kit';
import type { KeyResult, Objective } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api } from '../api';
import { clearGoalCatalogCache } from '../goals-client';
import { laidMilestones, type MilestoneDraft } from '../goal-milestones';
import { useGoalForm } from '../useGoalForm';
import { Dialog } from './Dialog';

const RESULT_KINDS = [
  { value: 'outcome', label: 'Outcome' },
  { value: 'routine', label: 'Routine' },
  { value: 'exploration', label: 'Exploration' },
];

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** The year's months (YYYY-MM) from `from` on, after a choice of none. */
function monthOptions(year: number, from: string) {
  const months = MONTHS.map((label, index) => ({ value: `${year}-${String(index + 1).padStart(2, '0')}`, label }));
  return [{ value: '', label: 'Not set' }, ...months.filter((month) => !from || month.value >= from)];
}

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

interface GoalDraft {
  title: string;
  description: string;
  objectiveId: string;
  resultKind: string;
  floorText: string;
  targetText: string;
  notes: string;
  milestones: MilestoneDraft[];
  sourceUrl: string;
  archived: boolean;
  /** A new objective's place after the year's others. */
  sortOrder: number;
}
type Change = (fields: Partial<GoalDraft>) => void;

/** A key result's own fields, or a new outcome's. */
function resultDraft(keyResult: KeyResult | undefined) {
  return {
    resultKind: keyResult?.kind || 'outcome',
    floorText: keyResult?.floorText ?? '',
    targetText: keyResult?.targetText ?? '',
    notes: keyResult?.notes ?? '',
    milestones: keyResult?.milestones.map(({ id, title }) => ({ id, title })) ?? [],
  };
}

/** What the editor shows before anything is changed: the goal's own values, or a new goal's defaults. */
function initialDraft({ objectives, objective, keyResult, kind }: EditorProps): GoalDraft {
  const item = kind === 'objective' ? objective : keyResult;
  return {
    title: item?.title ?? '',
    description: objective?.description ?? '',
    objectiveId: keyResult?.objectiveId ?? objective?.id ?? objectives[0]?.id ?? '',
    ...resultDraft(keyResult),
    sourceUrl: item?.sourceUrl ?? '',
    archived: item?.archived ?? false,
    sortOrder: objectives.length,
  };
}

function writeObjective(year: number, objective: Objective | undefined, draft: GoalDraft, requestId: string) {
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
        objective: { ...values, year, sortOrder: draft.sortOrder },
        requestId,
      });
}

function writeKeyResult(keyResult: KeyResult | undefined, draft: GoalDraft, requestId: string) {
  const values = {
    name: keyResult?.name,
    title: draft.title.trim(),
    objectiveId: draft.objectiveId,
    kind: draft.resultKind,
    floorText: draft.floorText,
    targetText: draft.targetText,
    notes: draft.notes,
    // The page confirms milestones, not this form: one confirmed since it was typed in stays confirmed.
    milestones: draft.milestones.map((milestone) => ({
      ...milestone,
      completed: keyResult?.milestones.some(({ id, completed }) => id === milestone.id && completed) ?? false,
    })),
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
function MilestoneFields({
  milestones,
  setMilestones,
}: {
  milestones: MilestoneDraft[];
  setMilestones: (milestones: MilestoneDraft[]) => void;
}) {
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
              setMilestones(
                milestones.map((value, position) =>
                  position === index ? { ...value, title: event.target.value } : value,
                ),
              )
            }
          />
          <button
            className="icon-button"
            type="button"
            aria-label={`Remove milestone ${index + 1}`}
            onClick={() => setMilestones(milestones.filter((_, position) => position !== index))}
          >
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      {milestones.length < 20 && (
        <button
          type="button"
          className="text-button"
          onClick={() => setMilestones([...milestones, { id: '', title: '' }])}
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
  change,
}: {
  objectives: readonly Objective[];
  draft: GoalDraft;
  change: Change;
}) {
  return (
    <>
      <div className="goal-form-pair">
        <Select
          label="Objective"
          showLabel
          value={draft.objectiveId || null}
          options={objectives.map((value) => ({
            value: value.id,
            label: `${value.title}${value.archived ? ' · Archived' : ''}`,
          }))}
          onChange={(objectiveId) => change({ objectiveId })}
        />
        <Select
          label="Kind"
          showLabel
          value={draft.resultKind}
          options={RESULT_KINDS}
          onChange={(resultKind) => change({ resultKind })}
        />
      </div>
      <label>
        Floor
        <textarea
          rows={2}
          maxLength={2000}
          value={draft.floorText}
          onChange={(event) => change({ floorText: event.target.value })}
        />
      </label>
      <label>
        Ceiling
        <textarea
          rows={2}
          maxLength={2000}
          value={draft.targetText}
          onChange={(event) => change({ targetText: event.target.value })}
        />
      </label>
      <label>
        Notes
        <textarea
          rows={3}
          maxLength={8000}
          value={draft.notes}
          onChange={(event) => change({ notes: event.target.value })}
        />
      </label>
      {draft.resultKind === 'outcome' && (
        <MilestoneFields milestones={draft.milestones} setMilestones={(milestones) => change({ milestones })} />
      )}
    </>
  );
}

// feature: goals.edit
// ui: goals/editor
/** Adds or edits an objective or a key result; background reads never replace the owner's typing. */
export function GoalEditor(props: EditorProps) {
  const { year, objectives, objective, keyResult, kind, onClose, onSaved } = props;
  const item = kind === 'objective' ? objective : keyResult;
  const { draft, change, busy, error, save, close, cancel } = useGoalForm<GoalDraft, SavedGoal>({
    id: `${kind}/${item?.id ?? year}`,
    start: (current) =>
      initialDraft({
        ...props,
        ...(kind === 'objective'
          ? { objective: current as Objective | undefined }
          : { keyResult: current as KeyResult | undefined }),
      }),
    reload: async (current) => {
      clearGoalCatalogCache();
      if ('objectiveId' in current) return api.getKeyResult({ name: current.name });
      const catalog = await api.getGoalCatalog({ name: 'goalCatalog', year: current.year });
      return catalog.objectives.find((value) => value.id === current.id);
    },
    original: item,
    lists: (start, typed, now) => ({ milestones: laidMilestones(start.milestones, typed.milestones, now.milestones) }),
    send: async (form, original, requestId) => {
      const saved =
        kind === 'objective'
          ? await writeObjective(year, original as Objective | undefined, form, requestId)
          : await writeKeyResult(original as KeyResult | undefined, form, requestId);
      await onSaved(saved);
      return saved;
    },
    onClose,
  });
  return (
    // surface: goal.editor
    <Dialog
      title={`${item ? 'Edit' : 'Add'} ${kind === 'objective' ? 'objective' : 'key result'}`}
      className="goal-editor"
      onClose={close}
    >
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <label>
          Title
          <input
            data-autofocus
            required
            maxLength={300}
            value={draft.title}
            onChange={(event) => change({ title: event.target.value })}
          />
        </label>
        {kind === 'objective' ? (
          <label>
            Description
            <textarea
              rows={3}
              maxLength={2000}
              value={draft.description}
              onChange={(event) => change({ description: event.target.value })}
            />
          </label>
        ) : (
          <KeyResultFields objectives={objectives} draft={draft} change={change} />
        )}
        <label>
          Source link
          <input
            type="url"
            maxLength={2000}
            placeholder="https://"
            value={draft.sourceUrl}
            onChange={(event) => change({ sourceUrl: event.target.value })}
          />
        </label>
        {item && (
          <div className="goal-checkbox">
            <Checkbox checked={draft.archived} onChange={(archived) => change({ archived })}>
              Archived
            </Checkbox>
          </div>
        )}
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button className="secondary-button" type="button" onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={busy || !draft.title.trim() || (kind !== 'objective' && !draft.objectiveId)}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

interface FocusDraft {
  start: string;
  end: string;
  text: string;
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
  const { draft, change, busy, error, save, close, cancel } = useGoalForm<FocusDraft, KeyResult>({
    id: `focus/${keyResult.id}`,
    start: (current = keyResult) => ({
      start: current.focusStartMonth,
      end: current.focusEndMonth,
      text: current.focusText,
    }),
    original: keyResult,
    reload: (current) => api.getKeyResult({ name: current.name }),
    // A focus is both months and its text, or nothing (the text box asks for itself).
    check: ({ start, end, text }) =>
      (start || end || text) && (!start || !end)
        ? 'Choose the first and the last month of the focus, or clear it.'
        : '',
    send: async (form, original = keyResult, requestId) => {
      const saved = await api.updateKeyResult({
        keyResult: {
          name: keyResult.name,
          focusStartMonth: form.start,
          focusEndMonth: form.end,
          focusText: form.text,
        },
        etag: original.etag,
        requestId,
        updateMask: {
          paths: ['focus_start_month', 'focus_end_month', 'focus_text'],
        },
      });
      await onSaved(saved);
      return saved;
    },
    onClose,
  });
  const { start, end, text } = draft;
  return (
    // surface: goal.focus
    <Dialog title="Adjust current focus" className="goal-editor" onClose={close}>
      <form className="goal-form" onSubmit={(event) => void save(event)}>
        <div className="goal-form-pair">
          <Select
            label="From"
            showLabel
            firstFocus
            value={start}
            options={monthOptions(keyResult.year, '')}
            onChange={(month) => change({ start: month, end: month && end < month ? '' : end })}
          />
          <Select
            label="Through"
            showLabel
            value={end}
            options={monthOptions(keyResult.year, start)}
            onChange={(month) => change({ end: month })}
          />
        </div>
        <label>
          Current focus
          <textarea
            rows={3}
            required={Boolean(start || end)}
            maxLength={1000}
            value={text}
            onChange={(event) => change({ text: event.target.value })}
          />
        </label>
        <button type="button" className="text-button" onClick={() => change({ start: '', end: '', text: '' })}>
          Clear focus
        </button>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <footer className="goal-form-actions">
          <button type="button" className="secondary-button" onClick={cancel} disabled={busy}>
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
