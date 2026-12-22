-- Two facts a task's write keeps for itself, never sent to a client. `recurrence_anchor` is the date a repeating task's
-- interval counts from after one occurrence moved ('' means the due date, as every task had it before). `left_place`
-- is the list a task last left and its place there, which the Undo of a move gives back.
ALTER TABLE tasks ADD COLUMN recurrence_anchor TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN left_place TEXT NOT NULL DEFAULT '';

-- A task moved to another list kept the place number of the one it left, so a list could hold several open tasks with
-- one number: nothing fits between them, and a drag there saved nothing. This numbers each such list once, 1, 2, 3… in
-- the order the clients show it, with a new revision per changed task; the Worker now gives a moved task a new place.
WITH tied AS (
  SELECT DISTINCT project_id, parent_id, section_id FROM tasks WHERE deleted_at IS NULL AND completed=0
  GROUP BY project_id, parent_id, section_id, sort_order HAVING count(*)>1
)
UPDATE tasks SET sort_order=o.place, revision=revision+1, updated_at=unixepoch()*1000
FROM (SELECT t.id, row_number() OVER (PARTITION BY t.project_id, t.parent_id, t.section_id ORDER BY t.sort_order, t.id)
    AS place FROM tasks t JOIN tied USING(project_id, parent_id, section_id) WHERE t.deleted_at IS NULL) o
WHERE o.id=tasks.id AND tasks.sort_order<>o.place;
