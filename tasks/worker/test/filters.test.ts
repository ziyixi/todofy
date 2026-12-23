import { expect, test } from 'vitest';
import { filterReferences, renameFilterTerm, taskFilter } from '../src/filters.ts';
test('parses the existing grouped lead-time filter using bound values', () => {
  const filter = taskFilter(
    'deadline before: today & !@active, (@lead_1w & deadline after: yesterday & deadline before: in 7 days & !@waiting)',
    '2026-10-17',
  );
  expect(filter.sql).toContain(' OR ');
  expect(filter.values).toEqual(['2026-10-17', 'active', 'lead_1w', '2026-10-16', '2026-10-24', 'waiting']);
  expect(filter.sql).not.toContain('active');
});
test('a project term treats the empty project ID as the Inbox project', () => {
  const filter = taskFilter('#Inbox & !#Work', '2026-10-17');
  expect(filter.values).toEqual(['Inbox', 'Work']);
  expect(filter.sql).toContain("p.inbox=1 AND t.project_id=''");
});
test('rename preserves grouping, whitespace, non-ASCII case, prefixes and punctuation', () => {
  const input = ' (!@Old Name | @old name , #OLD NAME) & @Old Names & @Ö';
  const updated = renameFilterTerm(input, '@Old Name', '@New $1');
  expect(updated).toBe(' (!@New $1 | @New $1 , #OLD NAME) & @Old Names & @Ö');
  expect(renameFilterTerm(input, '@ö', '@New')).toBe(input);
  expect(filterReferences(input)).toEqual(['@Old Name', '@old name', '#OLD NAME', '@Old Names', '@Ö']);
  expect(renameFilterTerm('!#Old', '#Old', '#New', true)).toBe('!(#Old | #New)');
  expect(() => renameFilterTerm('@Old', '@Old', '@New | all')).toThrow();
  expect(renameFilterTerm('@Other', '@Old', '@New | all')).toBe('@Other');
});

test('invalid expressions never become a wider filter', () => {
  for (const filter of ['@x &', '(@x', 'some unsupported term', 'due before: banana'])
    expect(() => taskFilter(filter, '2026-10-17')).toThrow();
});
