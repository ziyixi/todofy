# The assistant's scheduled tasks by how often they come

Branch: claude/project-thread-99t7bd
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Home's 定时任务 showed every task of the assistant in one list, whether it comes every day or once a year, so it would
become unreadable as the list grows. A reminder that comes once had no place at all.

## Changes

- The page sorts the tasks into 每天, 每周, 每月, 每年 and 一次性提醒, read from each task's own schedule, with one address
  for each. What does not come every day has the last four weeks and the next time on one axis.
- `ScheduledTask.once_at` in `assistant.records.v1`: the one time of a reminder. Absent for every other task.
- A channel that is only an id is no longer written behind each name.

## Evidence

- `//dashboard/web:check`: the words, the categories, the addresses, an empty category, the reminders' board and detail;
  the page check has pictures of all, weekly, yearly and once at 1440 and 390.
- `//proto:breaking` against `main`: the new field breaks nothing.

## Left open

Personal MCP's registry cannot keep a task that comes once yet, so 一次性提醒 stays empty until it does. That is a change
of its own.
