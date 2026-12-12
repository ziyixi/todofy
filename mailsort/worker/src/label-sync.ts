/**
 * SyncLabels' reading of Gmail's labels into the store (api.ts), the only place a label is adopted. Only Gmail's user
 * labels count: a system label is never linked. No other Gmail label is ever imported: with no prefix to tell them
 * apart, every label the owner has would be one.
 */
import type { GmailLabel } from './gmail.ts';
import { pathOfGmailName, treeConflict } from './paths.ts';
import type { LabelRow, Store } from './store.ts';
import { hasSublabels, linkGmailLabel, setNameTaken, userLabelsByName } from './writes.ts';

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
