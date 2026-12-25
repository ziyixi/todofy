/**
 * The errors of which the owner misses nothing (docs/design.md §11): they open no item, so the inbox's conditions leave
 * them out, but one may be why another is there. Sending that the owner paused is no error of its own, and it is why the
 * mail waits: without it, what waits would wake a repair run for a pause the owner chose.
 */
import type { StatusDoc } from '../docs.ts';
import { freshStatus } from '../evaluate.ts';
import { lossOf, type SignalCard } from '../signal-cards.ts';
import { keyOf } from './cards.ts';

/** Those errors (keyOf) in the apps' fresh statuses, by the errors' cards. */
export function quietErrors(
  cards: readonly SignalCard[],
  statuses: Readonly<Record<string, StatusDoc>>,
  now: number,
): ReadonlySet<string> {
  return new Set(
    Object.entries(statuses).flatMap(([source, doc]) =>
      (freshStatus(doc, now)?.signals ?? [])
        .filter((signal) => lossOf(cards, source, signal.code) === 'nothing')
        .map((signal) => keyOf(source, signal.code)),
    ),
  );
}
