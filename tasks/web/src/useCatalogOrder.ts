import { api } from './api';
import type { CatalogDrag, CatalogDrop } from './task-drag';
import { staysInPlace, taskDropOrder } from './task-order';

const NAMES = { project: 'Project', section: 'Section' };

/** Writes one project's or section's place; answers its new etag, for Undo. */
async function writeOrder({ kind, item }: CatalogDrag, etag: string, sortOrder: number): Promise<string> {
  const common = { etag, requestId: crypto.randomUUID(), updateMask: { paths: ['sort_order'] } };
  const resource = { name: item.name, etag, sortOrder };
  const saved = await (kind === 'project'
    ? api.updateProject({ ...common, project: resource })
    : api.updateSection({ ...common, section: resource }));
  return saved.etag;
}

// feature: catalog.reorder
/** Moves a dragged project or section before or after a sibling, in one write with Undo. */
export function useCatalogOrder(
  offerUndo: (message: string, run: () => Promise<void>) => void,
  refreshCatalog: () => Promise<void>,
) {
  return async function placeItem(drag: CatalogDrag, { target, after }: CatalogDrop) {
    const { kind, item, siblings } = drag;
    const sortOrder = taskDropOrder(siblings, item.id, target.id, after);
    if (sortOrder === undefined || staysInPlace(siblings, item.id, target.id, after)) return;
    const etag = await writeOrder(drag, item.etag, sortOrder);
    await refreshCatalog();
    offerUndo(`${NAMES[kind]} moved`, async () => {
      await writeOrder(drag, etag, item.sortOrder);
    });
  };
}
