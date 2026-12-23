/**
 * Empties the page for the next one. Its windows close first, as they end with a page in a browser: one left open would
 * answer a step in the history that the next page takes.
 */
export function endPage(): void {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
  document.body.replaceChildren();
}
