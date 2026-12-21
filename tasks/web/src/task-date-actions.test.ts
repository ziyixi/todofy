import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { PreviewDateResponseSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { api } from './api';
import { DATE_ONLY, keepTimeLabel, typedSchedule, typedTimeNote } from './task-date-actions';
import { isSchedulable } from './task-planning';

/** tasks/parity/fixtures/typed-time.json, which the Mac app's TypedTimeTests reads too. */
interface TypedTimeFixture {
  keeps: { name: string; kind: string; flags: string[]; expect: boolean }[];
  text: { time: string; one: string; several: string; keep: string; dateOnly: string };
}
const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/typed-time.json'), 'utf8'),
) as TypedTimeFixture;

afterEach(() => vi.restoreAllMocks());

const ZONE = 'America/Los_Angeles';
const TIMED = { dueDatetime: '2030-01-02T23:00:00.000Z', dueTimezone: ZONE };
function answers(values: object) {
  const answer = create(PreviewDateResponseSchema, { dueDate: '2030-01-02', recurrence: 'every day', ...values });
  return vi.spyOn(api, 'previewDate').mockResolvedValue(answer);
}

it.each(fixture.keeps)('$name keeps a time: $expect', ({ kind, flags, expect: keeps }) => {
  expect(isSchedulable({ kind, planningFlags: flags })).toBe(keeps);
});

it('says in the shared words what happens to a time that is not kept', () => {
  const { time, one, several, keep, dateOnly } = fixture.text;
  expect(typedTimeNote(time)).toBe(one);
  expect(typedTimeNote(time, true)).toBe(several);
  expect(keepTimeLabel(time)).toBe(keep);
  expect(DATE_ONLY).toBe(dateOnly);
});

it('gives a task that keeps times the typed one', async () => {
  const previewDate = answers(TIMED);
  expect(await typedSchedule('tomorrow at 3pm', ZONE, true)).toEqual({
    values: { dueDate: '2030-01-02', recurrence: 'every day', ...TIMED },
  });
  expect(previewDate).toHaveBeenCalledWith({ text: 'tomorrow at 3pm', timeZone: ZONE });
});

it('hands the typed time back beside the date when the task does not keep times', async () => {
  answers(TIMED);
  expect(await typedSchedule('tomorrow at 3pm', ZONE, false)).toEqual({
    values: { dueDate: '2030-01-02', dueDatetime: '', dueTimezone: '', recurrence: 'every day' },
    dropped: { dueDate: '2030-01-02', ...TIMED, time: '15:00' },
  });
});

it('has nothing to say about a date without a time', async () => {
  answers({});
  expect((await typedSchedule('tomorrow', ZONE, false)).dropped).toBeUndefined();
});
