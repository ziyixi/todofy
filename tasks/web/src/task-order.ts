/** What custom order knows of a task, a project or a section. */
export interface Ordered {
  id: string;
  sortOrder?: number;
}

/** The supplied siblings are already in custom order, as returned by ListTasks and the catalog. */
export function taskDropOrder(
  siblings: readonly Ordered[],
  movingId: string,
  targetId: string,
  after = false,
): number | undefined {
  if (movingId === targetId) return;
  const remaining = siblings.filter((task) => task.id !== movingId);
  const target = remaining.findIndex((task) => task.id === targetId);
  if (target < 0) return;
  const position = target + Number(after);
  const previous = remaining[position - 1];
  const next = remaining[position];
  if (previous && next) return ((previous.sortOrder ?? 0) + (next.sortOrder ?? 0)) / 2;
  return next ? (next.sortOrder ?? 0) - 1 : (previous!.sortOrder ?? 0) + 1;
}

/** Whether the drop leaves the item where it already is: before its next sibling or after its previous one. */
export function staysInPlace(
  siblings: readonly Ordered[],
  movingId: string,
  targetId: string,
  after: boolean,
): boolean {
  const from = siblings.findIndex((item) => item.id === movingId);
  const target = siblings.findIndex((item) => item.id === targetId);
  return from === target || (after ? target === from - 1 : target === from + 1);
}
