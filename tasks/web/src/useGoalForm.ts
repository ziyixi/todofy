import { useState, type FormEvent } from 'react';
import { changedElsewhere, describeError } from './api';
import { useRetriedWrite, type Attempt } from './useRetriedWrite';

/** What a goal form holds that is not saved. */
interface Kept<Form, Saved> {
  /** What the form showed before anything was changed, and what it holds. */
  start: Form;
  form: Form;
  /** The save whose answer is not known: it may be done, so the next save starts from it. */
  lost?: Attempt<Form, Saved>;
  /** Why the last save was refused, until the owner has read it. */
  error: string;
}

/** The unsaved forms by their ID, kept in memory (never on disk) until Save or Cancel, whatever closed the dialog. */
const keptForms = new Map<string, unknown>();

function changedFields<Form extends object>(form: Form, start: Form): Partial<Form> {
  const fields = Object.entries(form).filter(
    ([field, value]) => JSON.stringify(value) !== JSON.stringify(start[field as keyof Form]),
  );
  return Object.fromEntries(fields) as Partial<Form>;
}

/**
 * The draft of a Goals dialog and its save. No way out loses what was typed: until Save or Cancel the form opens again
 * with it, over the goal as it is by then. While a save runs only its answer closes the dialog, so a refusal is always
 * read.
 */
export function useGoalForm<Form extends object, Saved>(options: {
  /** Which form it is and of which goal. */
  id: string;
  /** What the form shows before anything is changed. */
  start: (current: Saved | undefined) => Form;
  original: Saved | undefined;
  /** The latest version, if this goal still exists, after a stale write. */
  reload: (item: Saved) => Promise<Saved | undefined>;
  /** The fields that hold a list: what was changed in it, over the goal's own list as it is `now`. */
  lists?: (start: Form, typed: Form, now: Form) => Partial<Form>;
  /** Why this draft cannot be saved, if it cannot. */
  check?: (form: Form) => string;
  send: (form: Form, original: Saved | undefined, requestId: string) => Promise<Saved>;
  onClose: () => void;
}) {
  const { id, original, onClose } = options;
  const [base, setBase] = useState(() => original);
  const [start, setStart] = useState(() => options.start(original));
  const [kept] = useState(() => keptForms.get(id) as Kept<Form, Saved> | undefined);
  function overlay(before: Form, typed: Form, current: Form) {
    return { ...current, ...changedFields(typed, before), ...options.lists?.(before, typed, current) };
  }
  const [draft, setDraft] = useState<Form>(() => (kept ? overlay(kept.start, kept.form, start) : start));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(kept?.error ?? '');
  const retried = useRetriedWrite<Form, Saved>(kept?.lost);
  function keep(part: Partial<Kept<Form, Saved>>) {
    const before = keptForms.get(id) as Kept<Form, Saved> | undefined;
    keptForms.set(id, { start, form: draft, error: '', ...before, ...part });
  }
  function change(fields: Partial<Form>) {
    const next = { ...draft, ...fields };
    setDraft(next);
    keep({ start, form: next });
  }
  async function refusal(reason: unknown) {
    if (!changedElsewhere(reason) || !base) return describeError(reason);
    try {
      const latest = await options.reload(base);
      if (!latest) return 'This item was removed elsewhere. Your draft is still here.';
      // Keep only local edits. The second Save uses a new request ID and the version just read.
      const initial = options.start(latest);
      // The owner may have kept typing while the fresh copy was being read.
      const current = keptForms.get(id) as Kept<Form, Saved> | undefined;
      const form = overlay(start, current?.form ?? draft, initial);
      retried.forget();
      setBase(latest);
      setStart(initial);
      setDraft(form);
      keep({ start: initial, form });
      return 'This goal changed elsewhere. Review your edits. Save again to apply them.';
    } catch (readError) {
      return describeError(readError);
    }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    const problem = options.check?.(draft) ?? '';
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      const answer = retried.write(draft, base, options.send);
      // Leaving the page is the one way out of a running save: a form opened again then sends this same request.
      keep({ lost: retried.lost(), error: '' });
      await answer;
      keptForms.delete(id);
      onClose();
    } catch (reason) {
      const refused = await refusal(reason);
      keep({ lost: retried.lost(), error: refused });
      setError(refused);
    } finally {
      setBusy(false);
    }
  }
  return {
    draft,
    change,
    busy,
    error,
    save,
    /** ✕, Escape, a press beside the dialog or a pulled sheet. */
    close: () => {
      if (busy) return;
      keep({ error: '' });
      onClose();
    },
    /** Gives the form up. */
    cancel: () => {
      keptForms.delete(id);
      onClose();
    },
  };
}
