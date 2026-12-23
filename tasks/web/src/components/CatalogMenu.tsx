import { useState, type ReactElement } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { Menu } from '@base-ui/react/menu';
import { Archive, ArchiveRestore, MoreHorizontal, Pencil, Star } from 'lucide-react';
import { api, describeError, type Catalog, type CatalogKind } from '../api';
import './task-menus.css';

type Item = Catalog['projects'][number] | Catalog['labels'][number] | Catalog['filters'][number];
type Kind = Exclude<CatalogKind, 'section'>;

// feature: catalog.favorite
// feature: catalog.archive
export function CatalogMenu({
  kind,
  item,
  children,
  onEdit,
  onArchive,
  onSaved,
  onError,
}: {
  kind: Kind;
  item: Item;
  children?: ReactElement;
  onEdit: () => void;
  /** Archives or unarchives the project; left out where that would change nothing, as under an archived project. */
  onArchive?: () => Promise<void>;
  onSaved: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  async function toggleFavorite() {
    const resource = { name: item.name, favorite: !item.favorite };
    const common = {
      requestId: crypto.randomUUID(),
      etag: item.etag,
      updateMask: { paths: ['favorite'] },
    };
    if (kind === 'project') await api.updateProject({ ...common, project: resource });
    else if (kind === 'label') await api.updateLabel({ ...common, label: resource });
    else await api.updateSavedFilter({ ...common, savedFilter: resource });
    await onSaved();
  }
  async function change(write: () => Promise<void>) {
    setBusy(true);
    try {
      await write();
    } catch (reason) {
      onError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  const items = (
    <>
      <Menu.Item className="task-menu-item" onClick={onEdit}>
        <Pencil size={15} />
        Edit
      </Menu.Item>
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => void change(toggleFavorite)}>
        <Star size={15} />
        {item.favorite ? 'Remove from favorites' : 'Add to favorites'}
      </Menu.Item>
      {onArchive && 'archived' in item && !item.inbox && (
        <>
          <Menu.Separator className="task-menu-separator" />
          <Menu.Item className="task-menu-item" disabled={busy} onClick={() => void change(onArchive)}>
            {item.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            {item.archived ? 'Unarchive' : 'Archive'}
          </Menu.Item>
        </>
      )}
    </>
  );
  if (children)
    return (
      // surface: catalog.menu
      <ContextMenu.Root>
        <ContextMenu.Trigger render={children} />
        <ContextMenu.Portal>
          <ContextMenu.Positioner className="task-menu-positioner">
            <ContextMenu.Popup className="task-menu-popup" aria-label={`Actions for ${item.title}`}>
              {items}
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    );
  return (
    // surface: catalog.menu
    <Menu.Root>
      <Menu.Trigger className="icon-button catalog-more-button" aria-label={`More actions for ${item.title}`}>
        <MoreHorizontal size={17} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={5} className="task-menu-positioner">
          <Menu.Popup className="task-menu-popup" aria-label={`Actions for ${item.title}`}>
            {items}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
