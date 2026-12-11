/**
 * The task branches the owner expanded in a list, remembered in this browser so a branch stays open on the next
 * visit to any view that lists it. Only the newest `LIMIT` are kept; a blocked or full storage only forgets.
 */
const KEY = 'tasks.expanded-tasks';
const LIMIT = 100;

function read(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

// feature: task.expand
export function wasExpanded(id: string): boolean {
  return read().includes(id);
}

export function rememberExpanded(id: string, open: boolean): void {
  const ids = read().filter((known) => known !== id);
  if (open) ids.push(id);
  try {
    localStorage.setItem(KEY, JSON.stringify(ids.slice(-LIMIT)));
  } catch {
    // Remembering is a convenience; the branch still toggles.
  }
}
