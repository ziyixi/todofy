-- The synthetic database the backup in testdata/python was made from, by the Python program this package replaced. The
-- package must rebuild that backup and write the same rows and manifest for the same database.
PRAGMA journal_mode = WAL;
PRAGMA user_version = 7;
CREATE TABLE editions (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, sent_at DATETIME, "order" REAL);
INSERT INTO editions (title, sent_at, "order") VALUES
    ('synthetic one', '2026-12-09 10:40:00', 1.0),
    ('synthetic “two” & <three> 中文 🙂', NULL, 1e21),
    ('deleted', NULL, 0),
    ('line' || char(10) || 'tab' || char(9) || 'nul' || char(0) || char(8232) || '\"', '', -0.0000001);
DELETE FROM editions WHERE title = 'deleted';
CREATE TABLE anything (value);
INSERT INTO anything VALUES
    (NULL), (0), (1), (1.0), (-1), (9223372036854775807), (-9223372036854775808), (0.1), (1e300), (5e-324), (9e999), (-9e999),
    (''), ('1'), (x''), (x'00ff10'), ('true'), (123456789012345680.0);
DELETE FROM anything WHERE rowid = 5;
CREATE TABLE settings (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
INSERT INTO settings VALUES ('b', x'01'), ('a', 'text');
CREATE TABLE empty_one (a INTEGER, b TEXT DEFAULT 'x');
CREATE TABLE audit (note TEXT);
CREATE INDEX editions_by_title ON editions (title) WHERE title <> '';
CREATE VIEW titles AS SELECT title FROM editions;
CREATE TRIGGER editions_added AFTER INSERT ON editions BEGIN INSERT INTO audit VALUES (new.title); END;
INSERT INTO editions (title) VALUES ('after the trigger');
