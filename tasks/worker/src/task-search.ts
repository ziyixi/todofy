/**
 * Search text as SQL over `tasks t`: every word, in any order, in the title, the description, the project's name or a
 * label's. The names are matched once per word, so a search reads the catalog once and not for every task. Inbox is
 * where tasks start rather than a name that says something about them, so its own is left out.
 */
export const SEARCH_WORDS = `WITH words AS MATERIALIZED (SELECT q.value AS word,
  (SELECT json_group_array(p.id) FROM projects p WHERE p.deleted_at IS NULL AND p.inbox=0
    AND instr(lower(p.title),lower(q.value))>0) AS projects,
  (SELECT json_group_array(l.id) FROM labels l WHERE l.deleted_at IS NULL
    AND instr(lower(l.title),lower(q.value))>0) AS labels
  FROM json_each(?) q)`;
const IN_TEXT = '(instr(lower(t.title),lower(w.word))>0 OR instr(lower(t.description),lower(w.word))>0)';
/** The task has every word. IDs hold no quotes (checkedId), so a quoted one is found whole in a JSON list. */
export const SEARCH_MATCH = `NOT EXISTS(SELECT 1 FROM words w WHERE NOT(${IN_TEXT}
  OR instr(w.projects,'"'||t.project_id||'"')>0
  OR (w.labels<>'[]' AND EXISTS(SELECT 1 FROM task_labels k WHERE k.task_id=t.id AND instr(w.labels,'"'||k.label_id||'"')>0))))`;
/** 1 when the title and the description have every word by themselves, else 0. */
export const SEARCH_IN_TEXT = `NOT EXISTS(SELECT 1 FROM words w WHERE NOT ${IN_TEXT})`;

/** The value SEARCH_WORDS binds: the query's words, each once. */
export function searchWords(query: string): string {
  return JSON.stringify([...new Set(query.trim().split(/\s+/u))]);
}
