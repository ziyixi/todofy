-- A session left running asks whether it still goes on: ask_after_seconds of counted time after its start, and what it
-- is saved with when it then ends unanswered. NULL while idle, for a pomodoro and for a session older than this file,
-- which never asks. off_computer marks one started on a phone, which no computer pauses for being idle.
ALTER TABLE focus_timer ADD COLUMN ask_after_seconds INTEGER;
ALTER TABLE focus_timer ADD COLUMN suggested_seconds INTEGER;
ALTER TABLE focus_timer ADD COLUMN off_computer INTEGER NOT NULL DEFAULT 0 CHECK(off_computer IN (0,1));
-- What the timer counted, whatever the record says; NULL for time added by hand and for records older than this file.
ALTER TABLE focus_entries ADD COLUMN clock_seconds INTEGER;
