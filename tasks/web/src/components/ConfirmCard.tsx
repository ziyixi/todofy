import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { Dialog as KitDialog } from '@ziyixi/ui-kit';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { DeleteChoice } from './DeleteChoice';

/**
 * Asks before something is deleted, as the Mac's confirmation does (Overlays.confirm): a small glass card with the
 * question as its title, what goes in its body, then Cancel and the red Delete button, which carry the confirmation's
 * keys (useDeleteConfirmation; a caller that already holds them passes `keys`).
 */
export function ConfirmCard({
  title,
  children,
  remove,
  busy,
  error,
  keys,
  onKeep,
  onRemove,
}: {
  title: string;
  children: ReactNode;
  /** The Delete button's words. */
  remove: ReactNode;
  /** The delete is on its way. */
  busy: boolean;
  error?: string;
  keys?: { confirmButton: RefObject<HTMLButtonElement | null>; onKeyDown: (event: KeyboardEvent<HTMLElement>) => void };
  onKeep: () => void;
  onRemove: () => void;
}) {
  const own = useDeleteConfirmation(!keys, busy, onKeep);
  const { confirmButton, onKeyDown } = keys ?? own;
  return (
    <KitDialog
      open
      variant="confirm"
      hideClose
      title={title}
      onClose={onKeep}
      footer={
        <DeleteChoice
          keep="Cancel"
          remove={remove}
          keepClass="secondary-button"
          removeClass="danger-button"
          disabled={busy}
          confirmButton={confirmButton}
          onKeyDown={onKeyDown}
          onKeep={onKeep}
          onRemove={onRemove}
        />
      }
    >
      <p className="task-delete-copy">{children}</p>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
    </KitDialog>
  );
}
