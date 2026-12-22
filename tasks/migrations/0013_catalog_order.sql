-- Projects and sections can be dragged into order, which writes a place between two neighbours. Items added since the
-- import all have place 0, so there is nothing between them: this numbers every live sibling 1, 2, 3… in the order the
-- clients show today. A new item now takes the place after the last one.
UPDATE projects SET sort_order=o.place, revision=revision+1, updated_at=unixepoch()*1000
FROM (SELECT id, row_number() OVER (PARTITION BY parent_id ORDER BY sort_order,id) AS place
  FROM projects WHERE deleted_at IS NULL) o
WHERE o.id=projects.id AND projects.sort_order<>o.place;
UPDATE sections SET sort_order=o.place, revision=revision+1, updated_at=unixepoch()*1000
FROM (SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY sort_order,id) AS place
  FROM sections WHERE deleted_at IS NULL) o
WHERE o.id=sections.id AND sections.sort_order<>o.place;
