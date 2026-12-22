-- When reminders come, one row once the owner changed a setting (worker/src/reminders.ts has the defaults). In D1 so that
-- the daily backup holds it; the devices and the push keys stay the jobs object's.
CREATE TABLE reminder_settings (
  id TEXT PRIMARY KEY CHECK(id='settings'),
  timed INTEGER NOT NULL CHECK(timed IN (0,1)),
  timed_lead_minutes INTEGER NOT NULL CHECK(timed_lead_minutes BETWEEN 0 AND 1440),
  daily_summary INTEGER NOT NULL CHECK(daily_summary IN (0,1)),
  summary_hour INTEGER NOT NULL CHECK(summary_hour BETWEEN 0 AND 23)
);
