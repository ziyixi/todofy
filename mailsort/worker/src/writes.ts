/**
 * Gmail writes through the ledger (../../docs/design.md §7). Every write is a ledger row first (`intended`, or
 * `undo_intended` for an undo), committed before the request; then the request through gmail.ts, whose guard accepts a
 * modify only for such a row; then the row's outcome. A run interrupted between the two retries the same row: adding a
 * label that is already there, or removing one that is gone, changes nothing in Gmail.
 *
 * An `intended` row is written only if the caller's gate allows it at that moment: the row may be from an earlier
 * pass, and since then the owner may have chosen shadow or the label may have been disabled. A refused row fails
 * (`mode_changed`, ...) and its decision stays only recorded (`suggested`); the mail is left as it is. Undo rows are
 * never gated: they restore the original priority labels and Inbox position.
 *
 * An automatic row left by an earlier pass (a 503, a pass cut short) is also checked against the mail as it is now,
 * one metadata read before the write: if the owner has meanwhile changed its Inbox position or added another user
 * label, the row fails (`mail_changed`). Its own completed write is allowed after a lost answer.
 *
 * Labels are created in Gmail by their single English name just before the first write that needs them. A
 * write never takes over a Gmail label this app did not make: when Gmail already has a label of a label's exact path,
 * the label stays pending (`gmail_name_taken`) and the row fails (`label_name_taken`) until the owner renames the
 * label or adopts that Gmail label (从 Gmail 同步, api.ts syncLabels, the only place a label is adopted).
 *
 * Nor does a write add a label the mail already carries (`already_labelled`), so an undo never takes off a label that
 * was there before: the labels its intent recorded, and for an adopted label (the owner's own, which they may put on
 * mail themselves) the ones the mail has right before the write. A retry whose earlier try reached Gmail with its
 * answer lost fails that way too for an adopted label: the label stays, as one the owner may have put there.
 *
 * An applied label keeps its mail in the inbox when the ledger row says so (`archived` = 0: the label's keep-in-inbox;
 * before 2026-10-11 also a mail that asked the owner to act soon); the guard checks the modify against that flag, and
 * the undo restores the position recorded in `base_inbox`. A row recorded to archive keeps instead when its label
 * keeps its mail by the time it goes out (keepIfLabelKeeps).
 */
import { effectiveLedgerRow } from './label-identity.ts';
import { priorityGmailIds, PRIORITY_IDS } from './priority.ts';
import { setCurrentLabels } from './feedback.ts';
import { countDecision } from './flow.ts';
import {
  GmailRefused,
  GoogleError,
  isUserLabelId,
  type GmailClient,
  type GmailLabel,
  type LabelWrite,
} from './gmail.ts';
import { WRITE_ATTEMPTS_MAX } from './limits.ts';
import { ownerPath, pathOfGmailName, treeConflict } from './paths.ts';
import { noteGoogleError } from './session.ts';
import { timeId } from './ids.ts';
import { utcDay, type LabelRow, type LedgerRow, type Store } from './store.ts';
import type { Budget } from './session.ts';

/**
 * Asked right before an `intended` row is written: null to write, `wait` to keep queued, or a failure code. It reads the mode,
 * the label and the limits as they are now, and may count the write (the alarm's caps); a `peek` counts nothing.
 */
export type WriteGate = (row: LedgerRow, label: LabelRow, peek?: boolean) => string | null;

export interface WriteContext {
  readonly store: Store;
  readonly gmail: GmailClient;
  readonly budget: Budget;
  readonly now: () => number;
  readonly transact: <T>(fn: () => T) => T;
  readonly gate: WriteGate;
}

/** One write to record: the mail, its label, whether it archives, and who chose it. */
export interface Intent {
  readonly messageId: string;
  readonly label: LabelRow;
  readonly archive: boolean;
  readonly origin: 'auto' | 'owner';
  /** The labels the mail carries as the decision read it; unknown for an owner's choice. */
  readonly labelIds?: readonly string[];
}

/**
 * Records the intent to add `label` to `messageId` (and archive it). `labelIds` are the labels the mail carries as the
 * decision read it; its user labels are kept for the later-pass check (mailChanged), and SPAM for a mail read in Spam
 * (spam rescue: the write takes it out of Spam, an undo puts it back). Run inside the caller's transaction.
 */
export function intend(store: Store, { messageId, label, archive, origin, labelIds }: Intent, now: number): string {
  const id = timeId(now);
  store.run(
    `INSERT INTO ledger (id, message_id, label_id, gmail_label_id, archived, origin, state, create_time, base_labels, base_inbox) VALUES (?, ?, ?, ?, ?, ?, 'intended', ?, ?, ?)`,
    id,
    messageId,
    label.id,
    label.gmail_state === 'linked' ? label.gmail_id : null,
    archive ? 1 : 0,
    origin,
    now,
    JSON.stringify((labelIds ?? []).filter((id) => isUserLabelId(id) || id === 'SPAM')),
    labelIds === undefined || labelIds.includes('INBOX') ? 1 : 0,
  );
  return id;
}

/**
 * Whether the mail changed since `row`'s intent in a way that makes the write wrong: its Inbox position changed, or it carries a
 * user label it did not have then (the owner's own, or another of this app's), other than the row's own label (a write
 * that reached Gmail before its answer was lost).
 */
export function mailChanged(row: LedgerRow, labelIds: readonly string[]): boolean {
  const inbox = labelIds.includes('INBOX');
  const ownWrite =
    row.gmail_label_id !== null && labelIds.includes(row.gmail_label_id) && inbox === (row.archived !== 1);
  if (inbox !== (row.base_inbox === 1) && !ownWrite) return true;
  const base = new Set(JSON.parse(row.base_labels) as string[]);
  // A rescue whose mail already left Spam (the owner moved it) is the owner's choice now.
  if (base.has('SPAM') && !labelIds.includes('SPAM') && !ownWrite) return true;
  return labelIds.some((id) => isUserLabelId(id) && id !== row.gmail_label_id && !base.has(id));
}

/** Whether the row's mail was in Spam when its decision read it (spam rescue). */
function inSpam(row: LedgerRow): boolean {
  return (JSON.parse(row.base_labels) as string[]).includes('SPAM');
}

/** The modify of `row` with the Gmail label `labelId`, replacing `replaceLabels`: what the guard checks it against. */
function labelWrite(row: LedgerRow, labelId: string, replaceLabels: readonly string[]): LabelWrite {
  return {
    labelId,
    archived: row.archived === 1,
    replaceLabels,
    baseInbox: row.base_inbox === 1,
    baseSpam: inSpam(row),
  };
}

/** Only other priority labels present when this message's write was intended may be replaced. */
function replacedPriorities(store: Store, row: LedgerRow): string[] {
  const priorityIds = priorityGmailIds(store);
  return (JSON.parse(row.base_labels) as string[]).filter((id) => id !== row.gmail_label_id && priorityIds.has(id));
}

/**
 * Whether UndoLedgerEntry accepts `row`: mailsort's label still stands as it put it (applied, or an undo already
 * under way; not changed by the owner in Gmail since), and the label is still owned (`owned`: Store.ownedGmailIds).
 * A label deleted here, or missing in Gmail, is no longer owned, so the guard would refuse its undo.
 */
export function undoable(row: LedgerRow, owned: ReadonlySet<string>): boolean {
  return (
    (row.state === 'applied' || row.state === 'undo_intended') &&
    row.superseded === 0 &&
    row.gmail_label_id !== null &&
    owned.has(row.gmail_label_id)
  );
}

/** Marks an applied row for undo, restoring the original priority labels and Inbox position. */
export function intendUndo(store: Store, row: LedgerRow): void {
  store.run(`UPDATE ledger SET state = 'undo_intended', attempts = 0 WHERE id = ? AND state = 'applied'`, row.id);
}

/** The Gmail requests ensureGmailLabel may make: list existing labels, then create one. */
export function labelCreationCost(label: Pick<LabelRow, 'display_name' | 'gmail_state' | 'gmail_id'>): number {
  return label.gmail_state === 'linked' && label.gmail_id !== null ? 0 : 2;
}

/**
 * Gmail's user labels by name: the only ones a label of this app may be linked to. A system label (INBOX, SPAM,
 * CATEGORY_*, ...) is never adopted, whatever its name.
 */
export function userLabelsByName(labels: readonly GmailLabel[]): Map<string, string> {
  return new Map(
    labels.filter((item) => item.type !== 'system' && isUserLabelId(item.id)).map((item) => [item.name, item.id]),
  );
}

/** Whether Gmail has user labels nested under `path` (`社团/活动` under `社团`): `path` is a parent there, never linked. */
export function hasSublabels(existing: ReadonlyMap<string, string>, path: string): boolean {
  return [...existing.keys()].some((name) => name.startsWith(`${path}/`));
}

/**
 * Creates `name` in Gmail and answers its ID; null on a 409: Gmail has a label of that name, made since its labels were
 * read, so by someone else (the owner): never one this app made.
 */
async function createUnlessTaken(gmail: GmailClient, name: string): Promise<string | null> {
  try {
    return await gmail.createLabel(name);
  } catch (error) {
    if (error instanceof GoogleError && error.code === 'labels_create_409') return null;
    throw error;
  }
}

/** Whether this app created the Gmail label `gmailId` as a parent (legacy grouping record). */
export function isOwnParent(store: Store, gmailId: string): boolean {
  return store.one(`SELECT 1 AS x FROM gmail_parents WHERE gmail_id = ?`, gmailId) !== undefined;
}

/**
 * Links the label `labelId` to the Gmail label `gmailId`: owned from here on (the guard's set). Adopted when this app
 * did not create that Gmail label: a user label of exactly the label's path that Gmail already had (the owner's, linked
 * by their 从 Gmail 同步); a parent this app made earlier is its own, and its record goes. Run inside a transaction.
 */
export function linkGmailLabel(store: Store, labelId: string, gmailId: string, created: boolean, now: number): void {
  const ownParent = isOwnParent(store, gmailId);
  store.run(`DELETE FROM gmail_parents WHERE gmail_id = ?`, gmailId);
  store.run(
    `UPDATE labels SET gmail_id = ?, gmail_state = 'linked', gmail_adopted = ?, gmail_name_taken = 0 WHERE id = ?`,
    gmailId,
    created || ownParent ? 0 : 1,
    labelId,
  );
  store.touchLabel(labelId, now);
  store.run(
    `UPDATE ledger SET gmail_label_id = ? WHERE label_id = ? AND gmail_label_id IS NULL AND state = 'intended'`,
    gmailId,
    labelId,
  );
}

/** Records whether a pending label's path is the name of a Gmail label that is not its own. Run inside a transaction. */
export function setNameTaken(store: Store, labelId: string, taken: boolean, now: number): void {
  const flag = taken ? 1 : 0;
  if (
    store.run(
      `UPDATE labels SET gmail_name_taken = ? WHERE id = ? AND gmail_state = 'pending' AND gmail_name_taken != ?`,
      flag,
      labelId,
      flag,
    ) > 0
  )
    store.touchLabel(labelId, now);
}

/*
 * SyncLabels' reading of Gmail's labels into the store (api.ts), the only place a label is adopted. Only Gmail's user
 * labels count: a system label is never linked. No other Gmail label is ever imported: with no prefix to tell them
 * apart, every label the owner has would be one.
 */

/**
 * A linked label, by the name Gmail now gives its ID: missing once Gmail no longer has the ID; else renamed to the path
 * of that name, unless the name nests labels or is no valid path, or the path is another label's or conflicts with the
 * tree. Answers what it counts as.
 */
function syncLinked(
  store: Store,
  row: LabelRow,
  name: string | undefined,
  idByName: ReadonlyMap<string, string>,
  now: number,
): 'renamed' | 'missing' | null {
  if (name === undefined) {
    store.run(`UPDATE labels SET gmail_state = 'missing' WHERE id = ?`, row.id);
    store.touchLabel(row.id, now);
    return 'missing';
  }
  const path = pathOfGmailName(name);
  const problem = hasSublabels(idByName, name) ? 'has_children' : path === null ? 'invalid_name' : '';
  if (problem !== row.problem) {
    store.run(`UPDATE labels SET problem = ? WHERE id = ?`, problem, row.id);
    store.touchLabel(row.id, now);
  }
  if (
    problem !== '' ||
    path === null ||
    path === row.display_name ||
    store.one(`SELECT 1 AS x FROM labels WHERE display_name = ?`, path) !== undefined ||
    treeConflict(path, store.labelPaths(row.id)) !== null
  )
    return null;
  store.run(`UPDATE labels SET display_name = ? WHERE id = ?`, path, row.id);
  store.touchLabel(row.id, now);
  return 'renamed';
}

/** Brings every label in line with Gmail's labels `labels`; answers how many it linked, renamed and found missing. */
export function syncLabelRows(
  store: Store,
  labels: readonly GmailLabel[],
  now: number,
): { linked: number; renamed: number; missing: number } {
  const idByName = userLabelsByName(labels);
  const nameById = new Map([...idByName].map(([name, id]) => [id, name]));
  // The record of a parent this app made goes once Gmail no longer has it.
  for (const { gmail_id } of store.all<{ gmail_id: string }>(`SELECT gmail_id FROM gmail_parents`))
    if (!nameById.has(gmail_id)) store.run(`DELETE FROM gmail_parents WHERE gmail_id = ?`, gmail_id);
  const counts = { linked: 0, renamed: 0, missing: 0 };
  for (const row of store.labels()) {
    if (row.gmail_state === 'linked' && row.gmail_id !== null) {
      const synced = syncLinked(store, row, nameById.get(row.gmail_id), idByName, now);
      if (synced !== null) counts[synced]++;
      continue;
    }
    // Not in Gmail yet, or gone from it: the owner's sync adopts the user label of exactly its path, unless another
    // label here holds it or labels are nested under it (a mail's label is always a leaf). Otherwise a pending label
    // whose path names a Gmail label stays out of Gmail: its name is taken.
    const match = idByName.get(row.display_name);
    const problem =
      pathOfGmailName(row.display_name) === null
        ? 'invalid_name'
        : match !== undefined && hasSublabels(idByName, row.display_name)
          ? 'has_children'
          : '';
    if (problem !== row.problem) {
      store.run(`UPDATE labels SET problem = ? WHERE id = ?`, problem, row.id);
      store.touchLabel(row.id, now);
    }
    if (problem === '' && match !== undefined && store.labelByGmailId(match) === undefined) {
      linkGmailLabel(store, row.id, match, false, now);
      counts.linked++;
      continue;
    }
    setNameTaken(
      store,
      row.id,
      labels.some((item) => item.name === row.display_name),
      now,
    );
  }
  return counts;
}

/**
 * The label's Gmail ID, creating the label in Gmail when it is still pending. Null when it went
 * missing, or when its path is taken (`gmail_name_taken`): Gmail has a label of that name that is not its own (the
 * owner's, a system label, another label's here renamed to it in Gmail). Such a label is never adopted here, only by
 * the owner's 从 Gmail 同步. The one exception is a parent this app made, with no sublabels left: its own, so linked.
 */
export async function ensureGmailLabel(ctx: WriteContext, label: LabelRow): Promise<string | null> {
  if (label.gmail_state === 'linked' && label.gmail_id !== null) return label.gmail_id;
  if (label.gmail_state === 'missing' || ownerPath(label.display_name) !== label.display_name) return null;
  // One read of Gmail's labels, then only what is missing.
  const labels = await ctx.gmail.labels();
  const existing = userLabelsByName(labels);
  const path = label.display_name;
  const there = labels.find((item) => item.name === path);
  let id: string | null;
  if (there === undefined) {
    id = await createUnlessTaken(ctx.gmail, path);
  } else {
    // Taken, unless it is a parent this app made that nests nothing any more.
    id = isOwnParent(ctx.store, there.id) && !hasSublabels(existing, path) ? there.id : null;
  }
  const now = ctx.now();
  ctx.transact(() => {
    if (id === null) setNameTaken(ctx.store, label.id, true, now);
    else linkGmailLabel(ctx.store, label.id, id, there === undefined, now);
  });
  return id;
}

/**
 * Whether the mail already carries `gmailId`: as its intent recorded it (base_labels), or as it is now (`labelsNow`,
 * read for an adopted label). Writing it would change nothing, and its undo would take off a label that was there.
 */
export function alreadyLabelled(row: LedgerRow, gmailId: string, labelsNow: readonly string[] | null): boolean {
  return (JSON.parse(row.base_labels) as string[]).includes(gmailId) || (labelsNow?.includes(gmailId) ?? false);
}

export interface WriteOutcome {
  readonly applied: number;
  readonly undone: number;
  readonly failed: number;
  /** Google stopped answering (auth, rate, unavailable): the rest waits for the next alarm. */
  readonly stopped: boolean;
}

/** Fails an `intended` row for good. Run inside a transaction. */
function fail(store: Store, row: LedgerRow, code: string): void {
  store.run(`UPDATE ledger SET state = 'failed', last_code = ? WHERE id = ?`, code, row.id);
  // An auto write that failed for good (in this pass or a later retry) leaves its decision only recorded, as in
  // shadow mode: the mail stays in the inbox as it is. The review queue holds uncertain mail only.
  if (
    row.origin === 'auto' &&
    store.run(
      `UPDATE decisions SET outcome = 'suggested' WHERE message_id = ? AND outcome = 'applied'`,
      row.message_id,
    ) > 0
  ) {
    // The flow counted the decision as written: it is only recorded now, on its own day.
    const decision = store.decision(row.message_id);
    if (decision !== undefined) {
      countDecision(store, decision, row.archived === 1 ? 'archived' : 'kept_in_inbox', -1);
      countDecision(store, decision, 'suggested', 1);
    }
  }
}

/**
 * Fails the automatic writes of a mail still waiting for Gmail (`owner_chose`): the owner has chosen another label for
 * it, which no later pass may override (contracts/mailsort-lifecycle-v1). Run inside the caller's transaction.
 */
export function cancelAutomatic(store: Store, messageId: string): void {
  const rows = store.all<LedgerRow>(
    `SELECT * FROM ledger WHERE message_id = ? AND origin = 'auto' AND state = 'intended' ORDER BY id`,
    messageId,
  );
  for (const row of rows) fail(store, row, 'owner_chose');
}

/**
 * A restored store's writes in flight (restore.ts): the backup cannot tell whether they reached Gmail, and the old
 * object may have made them since, so none is sent again. An `intended` row fails with `code` like any write not made
 * (its decision only recorded); an undo not yet made leaves its write applied. Run inside the caller's transaction.
 */
export function abandonInFlight(store: Store, code: string): number {
  const rows = store.all<LedgerRow>(`SELECT * FROM ledger WHERE state = 'intended' ORDER BY id`);
  for (const row of rows) fail(store, row, code);
  return (
    rows.length + store.run(`UPDATE ledger SET state = 'applied', last_code = ? WHERE state = 'undo_intended'`, code)
  );
}

/**
 * Lowers an `intended` row from archive to keep when its label keeps its mail in the inbox now (归档 turned off since
 * the intent, for a write a 429 or 5xx left for a retry): keeping is the direction the owner just chose, and the safe
 * one, so the retry only adds the label. Never the other way: a row that keeps (a label that kept then, or before
 * 2026-10-11 a mail that asked the owner to act) never starts archiving. The flow's count of an automatic write moves with it. Answers the row as it is now.
 * Run inside the gate's transaction, so the guard checks the modify against the flag the row now has.
 */
function keepIfLabelKeeps(store: Store, row: LedgerRow): LedgerRow {
  if (row.archived !== 1 || store.label(row.label_id)?.keep_in_inbox !== 1) return row;
  store.run(`UPDATE ledger SET archived = 0 WHERE id = ? AND state = 'intended'`, row.id);
  const decision = row.origin === 'auto' ? store.decision(row.message_id) : undefined;
  if (decision !== undefined && decision.outcome === 'applied') {
    countDecision(store, decision, 'archived', -1);
    countDecision(store, decision, 'kept_in_inbox', 1);
  }
  return { ...row, archived: 0 };
}

/** What one row's write came to: the counter it adds to, or none (`skip`: it waits, or had nothing to write). */
type RowOutcome = 'applied' | 'undone' | 'failed' | 'skip';

/** Fails an `intended` row for good, in its own transaction. */
function failNow(ctx: WriteContext, row: LedgerRow, code: string): RowOutcome {
  ctx.transact(() => {
    fail(ctx.store, row, code);
  });
  return 'failed';
}

/** What a row's write needs, known before its budget is spent. */
interface RowPlan {
  readonly label: LabelRow | undefined;
  /** An automatic row an earlier pass left, or one that already failed once: checked against the mail as it is now. */
  readonly recheck: boolean;
  /** The owner's own label, adopted: the mail's labels are read right before the write (alreadyLabelled). */
  readonly adopted: boolean;
  /** Gmail requests: a modify, one read of the mail (a recheck, an adopted label), the label's creation if pending. */
  readonly cost: number;
}

function planRow(store: Store, row: LedgerRow, retry: boolean): RowPlan {
  const intended = row.state === 'intended';
  const recheck = intended && row.origin === 'auto' && (retry || row.attempts > 0);
  const label = store.label(row.label_id);
  const adopted = intended && label?.gmail_state === 'linked' && label.gmail_adopted === 1;
  const creation = intended && row.gmail_label_id === null && label !== undefined ? labelCreationCost(label) : 0;
  return { label, recheck, adopted, cost: 1 + (recheck || adopted ? 1 : 0) + creation };
}

/**
 * Writes an `intended` row: the gate, then the label's creation if pending, then the modify. `current` holds the row as
 * it is now (the gate may lower it to keep, the label's creation links it), which a failure is recorded against.
 */
async function writeIntended(ctx: WriteContext, current: { row: LedgerRow }, plan: RowPlan): Promise<RowOutcome> {
  const { store } = ctx;
  const { label, recheck, adopted } = plan;
  let row = current.row;
  if (label === undefined || label.problem !== '' || store.canonicalLabelId(row.label_id) !== row.label_id)
    return failNow(ctx, row, 'label_deleted');
  // A write the caps hold anyway needs no read of the mail first.
  if ((recheck || adopted) && ctx.transact(() => ctx.gate(row, label, true)) === 'wait') return 'skip';
  const labelsNow = recheck || adopted ? await ctx.gmail.labelIdsOf(row.message_id) : null;
  // Before the gate, so a mail that is not written does not use up a write of the run's cap.
  if (recheck && labelsNow !== null && mailChanged(row, labelsNow)) return failNow(ctx, row, 'mail_changed');
  // The gate runs before anything reaches Gmail, label creation included.
  const refused = ctx.transact(() => {
    const code = ctx.gate(row, label);
    if (code === null) {
      current.row = keepIfLabelKeeps(store, row);
      row = current.row;
    } else if (code !== 'wait') fail(store, row, code);
    return code;
  });
  if (refused !== null) return refused === 'wait' ? 'skip' : 'failed';
  const gmailId = row.gmail_label_id ?? (await ensureGmailLabel(ctx, label));
  if (gmailId === null)
    return failNow(ctx, row, label.gmail_state === 'missing' ? 'label_missing' : 'label_name_taken');
  if (alreadyLabelled(row, gmailId, adopted ? labelsNow : null)) return failNow(ctx, row, 'already_labelled');
  if (row.gmail_label_id === null) {
    ctx.transact(() => store.run(`UPDATE ledger SET gmail_label_id = ? WHERE id = ?`, gmailId, row.id));
    current.row = { ...row, gmail_label_id: gmailId };
    row = current.row;
  }
  await ctx.gmail.classify(row.message_id, labelWrite(row, gmailId, replacedPriorities(store, row)));
  const now = ctx.now();
  ctx.transact(() => {
    store.run(`UPDATE ledger SET state = 'applied', apply_time = ?, last_code = NULL WHERE id = ?`, now, row.id);
    const decision = store.decision(row.message_id);
    if (decision !== undefined)
      setCurrentLabels(store, row.message_id, [
        ...(JSON.parse(decision.current_labels) as string[]).filter((id) => !PRIORITY_IDS.has(id)),
        row.label_id,
      ]);
    if (row.origin === 'auto') store.addUsage(utcDay(now), 'applied', 1);
  });
  return 'applied';
}

/** Writes an `undo_intended` row: the original priority labels and Inbox position back. */
async function writeUndo(ctx: WriteContext, row: LedgerRow): Promise<RowOutcome> {
  const { store } = ctx;
  if (row.superseded === 1) {
    ctx.transact(() =>
      store.run(`UPDATE ledger SET state = 'applied', last_code = 'merge_undo_unsafe' WHERE id = ?`, row.id),
    );
    return 'failed';
  }
  if (row.gmail_label_id === null) {
    ctx.transact(() => store.run(`UPDATE ledger SET state = 'undone', undo_time = ? WHERE id = ?`, ctx.now(), row.id));
    return 'skip';
  }
  const replaced = replacedPriorities(store, row);
  await ctx.gmail.undo(row.message_id, labelWrite(row, row.gmail_label_id, replaced));
  const now = ctx.now();
  ctx.transact(() => {
    store.run(`UPDATE ledger SET state = 'undone', undo_time = ?, last_code = NULL WHERE id = ?`, now, row.id);
    const decision = store.decision(row.message_id);
    if (decision !== undefined)
      setCurrentLabels(store, row.message_id, [
        ...(JSON.parse(decision.current_labels) as string[]).filter((item) => item !== row.label_id),
        ...replaced.flatMap((id) => {
          const prior = store.labelByGmailId(id);
          return prior === undefined ? [] : [prior.id];
        }),
      ]);
  });
  return 'undone';
}

/** A row's write that threw, recorded; answers whether Google stopped answering, which stops the run. */
function writeFailed(ctx: WriteContext, row: LedgerRow, error: unknown): boolean {
  const { store } = ctx;
  return ctx.transact(() => {
    // Permanent for this one row: the mail is gone, the grant is read-only, Gmail refused the request itself, or
    // the guard refused it (its label is no longer owned: deleted here, or missing in Gmail). Retrying cannot
    // help, and the other rows are not affected, so the run goes on.
    const permanent =
      error instanceof GmailRefused
        ? 'guard_refused'
        : error instanceof GoogleError &&
            (error.kind === 'not_found' || error.kind === 'forbidden' || error.kind === 'bad_answer')
          ? error.code
          : null;
    if (permanent !== null) {
      store.pushError(error instanceof GmailRefused ? 'gmail_guard_refused' : permanent);
      if (row.state === 'intended')
        fail(store, row, error instanceof GoogleError && error.kind === 'forbidden' ? 'read_only_grant' : permanent);
      else store.run(`UPDATE ledger SET state = 'applied', last_code = ? WHERE id = ?`, permanent, row.id);
      return false;
    }
    const attempts = row.attempts + 1;
    store.run(
      `UPDATE ledger SET attempts = ?, last_code = ? WHERE id = ?`,
      attempts,
      error instanceof GoogleError ? error.code : 'gmail_unexpected',
      row.id,
    );
    if (attempts >= WRITE_ATTEMPTS_MAX) {
      if (row.state === 'intended') fail(store, row, 'attempts');
      else store.run(`UPDATE ledger SET state = 'applied' WHERE id = ?`, row.id);
    }
    return noteGoogleError(store, error);
  });
}

/**
 * Executes ledger rows in `intended` or `undo_intended` (the given IDs, or the oldest `limit`), one Gmail modify each,
 * while the budget lasts. `ids === null` is the alarm's retry of rows earlier passes left: an automatic one among them,
 * like any automatic row that already failed once, is first checked against the mail as it is now (mailChanged).
 */
export async function executeWrites(
  ctx: WriteContext,
  ids: readonly string[] | null,
  limit: number,
): Promise<WriteOutcome> {
  const { store } = ctx;
  const rows =
    ids === null
      ? store.all<LedgerRow>(
          `SELECT * FROM ledger WHERE state IN ('intended', 'undo_intended') ORDER BY id LIMIT ?`,
          limit,
        )
      : ids.flatMap((id) => {
          const row = store.ledgerRow(id);
          return row !== undefined && (row.state === 'intended' || row.state === 'undo_intended') ? [row] : [];
        });
  const counts = { applied: 0, undone: 0, failed: 0 };
  for (const original of rows) {
    const current = { row: effectiveLedgerRow(store, original) };
    const plan = planRow(store, current.row, ids === null);
    if (!ctx.budget.has(plan.cost)) break;
    let outcome: RowOutcome;
    try {
      outcome =
        current.row.state === 'intended' ? await writeIntended(ctx, current, plan) : await writeUndo(ctx, current.row);
    } catch (error) {
      if (writeFailed(ctx, current.row, error)) return { ...counts, failed: counts.failed + 1, stopped: true };
      outcome = 'failed';
    }
    if (outcome !== 'skip') counts[outcome]++;
  }
  return { ...counts, stopped: false };
}
