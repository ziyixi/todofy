/** A key result's milestone as its form holds it; a new one has no ID yet. */
export interface MilestoneDraft {
  id: string;
  title: string;
}

/**
 * The milestones of a key result form that opens again (parity/fixtures/kept-milestones.json): the goal's own as they
 * are now, with what was done in the form over them. One added elsewhere stays and one removed elsewhere stays away. A
 * new one is not added twice when a save whose answer was lost added it already.
 */
export function laidMilestones(
  start: readonly MilestoneDraft[],
  typed: readonly MilestoneDraft[],
  now: readonly MilestoneDraft[],
): MilestoneDraft[] {
  const before = new Map(start.map(({ id, title }) => [id, title]));
  const after = new Map(typed.map(({ id, title }) => [id, title]));
  const elsewhere = new Set(now.filter(({ id }) => !before.has(id)).map(({ title }) => title));
  return [
    ...now
      .filter(({ id }) => !before.has(id) || after.has(id))
      .map((milestone) => {
        const title = after.get(milestone.id);
        return title === undefined || title === before.get(milestone.id) ? milestone : { ...milestone, title };
      }),
    ...typed.filter(({ id, title }) => !id && !elsewhere.has(title.trim())),
  ];
}
