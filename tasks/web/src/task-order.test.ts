import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { staysInPlace, taskDropOrder } from './task-order';

/** tasks/parity/fixtures/list-rows.json, which the Mac app's ListRowsTests reads too. */
interface OrderFixture {
  siblings: { id: string; order: number }[];
  drops: { moving: string; target: string; after: boolean; order?: number; stays?: boolean }[];
}
const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/list-rows.json'), 'utf8'),
) as OrderFixture;
const siblings = file.siblings.map(({ id, order }) => ({ id, sortOrder: order }));

it.each(file.drops)('places $moving at $target (after: $after)', ({ moving, target, after, order, stays = false }) => {
  expect(taskDropOrder(siblings, moving, target, after)).toBe(order);
  expect(staysInPlace(siblings, moving, target, after)).toBe(stays);
});
