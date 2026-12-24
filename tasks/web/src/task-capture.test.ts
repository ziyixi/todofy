import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ProjectSchema, SectionSchema, TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Route } from './routes';
import { addedNotice, newDraft, onBoardDay, valuesToRestore, worthKeeping } from './task-draft';
import { groupTasks, isOverdueGroup, rescheduledNotice, type GroupBy } from './task-groups';
import { pageDefaults } from './useTaskOpening';

type Fields = Record<string, unknown>;
/** tasks/parity/fixtures/task-capture.json, which the Mac app's TaskCaptureTests runs too. */
interface CaptureFixture {
  today: string;
  pageDefaults: { page: Route['page']; id: string; upcoming_date: string; expect: Fields }[];
  boardDay: { draft: Fields; date: string; expect: Fields }[];
  addedNotice: { projects: Fields[]; sections: Fields[]; cases: { task: Fields; expect: string }[] };
  worthKeeping: { draft: Fields; expect: boolean }[];
  restore: { before: Fields; after: Fields; expect: string[] }[];
  overdueGroups: { by: GroupBy; key: string; expect: boolean }[];
  rescheduledNotice: { count: number; expect: string }[];
  groups: { by: GroupBy; sections: Fields[]; tasks: Fields[]; expect: [string, string[]][] }[];
}

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/task-capture.json'), 'utf8'),
) as CaptureFixture;
/** Wire fields (snake_case) as the client's. */
const fields = (value: Fields) =>
  Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase()),
      field,
    ]),
  );
const task = (value: Fields) => create(TaskSchema, fields(value));
const section = (value: Fields) => create(SectionSchema, fields(value));

it('fills in a new task from its page as the fixtures say', () => {
  for (const { page, id, upcoming_date: upcoming, expect: want } of file.pageDefaults)
    expect(pageDefaults({ page, id }, upcoming, file.today), `${page} ${upcoming}`).toEqual(fields(want));
});

it("puts a kept draft on a day of Upcoming's board as the fixtures say, without its old time", () => {
  for (const { draft, date, expect: want } of file.boardDay)
    expect({ ...newDraft(fields(draft)), ...onBoardDay(date) }).toEqual(newDraft(fields(want)));
});

it('names where a new task went as the fixtures say', () => {
  const catalog = {
    projects: file.addedNotice.projects.map((project) => create(ProjectSchema, fields(project))),
    sections: file.addedNotice.sections.map(section),
  };
  for (const item of file.addedNotice.cases) expect(addedNotice(task(item.task), catalog)).toBe(item.expect);
});

it('keeps a closed new task as the fixtures say', () => {
  for (const item of file.worthKeeping) expect(worthKeeping(newDraft(fields(item.draft)))).toBe(item.expect);
});

it('puts back what a details save changed as the fixtures say', () => {
  for (const { before, after, expect: want } of file.restore)
    expect(Object.keys(valuesToRestore(task(before), task(after))).sort(), JSON.stringify(after)).toEqual(
      Object.keys(fields(Object.fromEntries(want.map((path) => [path, true])))).sort(),
    );
});

it('groups a list as the fixtures say', () => {
  for (const item of file.groups)
    expect(
      groupTasks(item.tasks.map(task), item.by, file.today, item.sections.map(section)).map(([key, tasks]) => [
        key,
        tasks.map(({ id }) => id),
      ]),
    ).toEqual(item.expect);
});

it('offers Reschedule on the groups the fixtures say, and says what moved', () => {
  for (const { by, key, expect: want } of file.overdueGroups)
    expect(isOverdueGroup(key, by, file.today), `${by} ${key}`).toBe(want);
  for (const { count, expect: want } of file.rescheduledNotice) expect(rescheduledNotice(count)).toBe(want);
});
