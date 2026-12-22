-- TaskInbox takes any app of the account that binds it under its own name, so the sources are no list here any more:
-- a source is a Worker's name (lower case, digits and hyphens). Every row and the daily limit stay as they are.
CREATE TABLE task_inbox_routes_next (
  source TEXT PRIMARY KEY CONSTRAINT task_inbox_source CHECK(
    length(source) BETWEEN 1 AND 48 AND source GLOB '[a-z]*' AND source NOT GLOB '*[^a-z0-9-]*'
  ),
  project_id TEXT NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO task_inbox_routes_next(source, project_id, updated_at)
SELECT source, project_id, updated_at FROM task_inbox_routes;
DROP TABLE task_inbox_routes;
ALTER TABLE task_inbox_routes_next RENAME TO task_inbox_routes;

CREATE TABLE task_inbox_days_next (
  source TEXT NOT NULL CONSTRAINT task_inbox_source CHECK(
    length(source) BETWEEN 1 AND 48 AND source GLOB '[a-z]*' AND source NOT GLOB '*[^a-z0-9-]*'
  ),
  day TEXT NOT NULL CHECK(length(day)=10),
  requests INTEGER NOT NULL CONSTRAINT task_inbox_daily_limit CHECK(requests BETWEEN 1 AND 20),
  PRIMARY KEY(source, day)
);
INSERT INTO task_inbox_days_next(source, day, requests)
SELECT source, day, requests FROM task_inbox_days;
DROP TABLE task_inbox_days;
ALTER TABLE task_inbox_days_next RENAME TO task_inbox_days;
