-- A Quick task is one action of its own, kept in Plan's Quick tray: it has no planning stage. The Worker has read a
-- Quick task's week and month as none, and from this release stores none for every Quick write; this clears the
-- stages older Quick tasks still carry (Committed or quarterly ones too). Each cleared task takes a new revision and
-- change, so both clients read it again; GTD's week memberships (gtd_week_commitments) stay as history.
UPDATE tasks SET stage='none', committed_week='', revision=revision+1, updated_at=unixepoch()*1000
WHERE deleted_at IS NULL AND (stage<>'none' OR committed_week<>'')
  AND EXISTS(SELECT 1 FROM json_each(planning_flags) WHERE value='quick');
