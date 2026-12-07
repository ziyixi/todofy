-- Allow the generic private-app TaskInbox source (task_inbox_days and task_inbox_routes) while keeping every
-- existing row and the 20-requests-per-UTC-day CHECK constraint intact.
CREATE TABLE task_inbox_routes_next (
  source TEXT PRIMARY KEY CHECK(source IN ('home','review','private-app')), project_id TEXT NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO task_inbox_routes_next(source, project_id, updated_at)
SELECT source, project_id, updated_at FROM task_inbox_routes;
DROP TABLE task_inbox_routes;
ALTER TABLE task_inbox_routes_next RENAME TO task_inbox_routes;

CREATE TABLE task_inbox_days_next (
  source TEXT NOT NULL CHECK(source IN ('home','watch','private-app')), day TEXT NOT NULL CHECK(length(day)=10),
  requests INTEGER NOT NULL CONSTRAINT task_inbox_daily_limit CHECK(requests BETWEEN 1 AND 20),
  PRIMARY KEY(source, day)
);
INSERT INTO task_inbox_days_next(source, day, requests)
SELECT source, day, requests FROM task_inbox_days;
DROP TABLE task_inbox_days;
ALTER TABLE task_inbox_days_next RENAME TO task_inbox_days;
