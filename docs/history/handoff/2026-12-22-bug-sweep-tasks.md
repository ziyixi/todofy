# Bug sweep: Tasks

Branch: claude/project-thread-4vltdq
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Third part of the read of both repositories (the first is
[backups, Home, Newsletter, Recall, website](2026-12-22-bug-sweep-backups-home.md)). Each finding was read again by a second
reader and reproduced before the fix; the Mac fixes were reproduced on the extracted Swift logic.

## Done

- **Worker**: a task that repeats every two or more weeks, months or years keeps its rhythm when one occurrence is moved;
  "after completion" months take a shorter month's last day; a moved task goes last in its new list and an undo gives the
  old place back; undoing a completion restores its Steps and Focus rows; a time saved while reminders are being sent is
  still reminded; a list sorted by name pages past long titles. Migration `0014_task_places.sql` adds two columns with
  defaults and numbers the lists that hold a place twice, once.
- **Web**: a step that was typed but not entered is saved with the task; a retry after a lost answer neither adds twice
  nor is refused; a batch skips tasks that are gone; a typed time is taken only when both parts are finished; a dialog
  closes only for a press that began outside it; a tapped notification and a new release keep an open form; a failed read
  no longer holds a finished pomodoro back.
- **Mac**: bulk actions no longer stop the app; Plan follows the current week; subtasks can move to another project and be
  dragged; steps and pomodoros completed from the menu bar arrive; an update waits for anything unsaved; typed steps and
  retries as on the web.
- **Component kit**: the time field, the calendar's next-month day, the list's Up key and the dialog's backdrop.

## Not done

- A device added while a reminder is being pushed may miss that one push.
- Running an old failed Mac publish again can still name an older version in the update feed.

## After the merge

- `Tasks Mac` publishes a new release and the app offers it.
- The migration has run once: no list holds the same place twice, and the order on screen did not change.
