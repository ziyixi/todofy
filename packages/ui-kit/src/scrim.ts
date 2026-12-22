/**
 * Calls `close` for a press on a modal <dialog>'s scrim, which lands on the <dialog> itself (its content fills the
 * box); answers what stops it. A press that began inside is not one, though the browser reports its click there too:
 * selecting a field's text and letting go outside keeps the dialog and what was typed.
 */
export function onScrimPress(dialog: HTMLDialogElement, close: () => void): () => void {
  let inside = false;
  const press = (event: Event) => {
    inside = event.target !== dialog;
  };
  const click = (event: Event) => {
    if (event.target === dialog && !inside) close();
  };
  // Captured, so a control that keeps its press to itself still counts as inside.
  dialog.addEventListener('pointerdown', press, true);
  dialog.addEventListener('click', click);
  return () => {
    dialog.removeEventListener('pointerdown', press, true);
    dialog.removeEventListener('click', click);
  };
}
