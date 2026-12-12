import type { KeyboardEvent, ReactNode, RefObject } from 'react';

/**
 * A delete confirmation's Keep and Delete buttons, which carry its keys (useDeleteConfirmation): Escape keeps, and
 * Enter presses the focused button once.
 */
export function DeleteChoice({
  keep,
  remove,
  keepClass,
  removeClass,
  disabled,
  confirmButton,
  onKeyDown,
  onKeep,
  onRemove,
}: {
  keep: ReactNode;
  remove: ReactNode;
  keepClass: string;
  removeClass: string;
  /** The delete is on its way. */
  disabled: boolean;
  confirmButton: RefObject<HTMLButtonElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onKeep: () => void;
  onRemove: () => void;
}) {
  return (
    <>
      <button type="button" className={keepClass} onClick={onKeep} onKeyDown={onKeyDown}>
        {keep}
      </button>
      <button
        ref={confirmButton}
        type="button"
        className={removeClass}
        disabled={disabled}
        onClick={onRemove}
        onKeyDown={onKeyDown}
      >
        {remove}
      </button>
    </>
  );
}
