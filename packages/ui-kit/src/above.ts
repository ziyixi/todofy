/**
 * Puts `region`, the page's toasts, where they can be read and pressed; called with every new toast. An open modal
 * <dialog> covers the page and makes it inert, so while one is open the region stands inside it, in the browser's top
 * layer, and goes back to the page when the dialog closes.
 */
export function standAbove(region: HTMLElement): void {
  const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (dialog === undefined || typeof region.showPopover !== 'function') {
    goHome(region);
    return;
  }
  if (region.parentElement !== dialog) {
    dialog.append(region);
    const leave = () => {
      if (region.parentElement === dialog) goHome(region);
    };
    dialog.addEventListener('close', leave, { once: true });
  }
  region.setAttribute('popover', 'manual');
  // Shown anew each time: the last one shown lies on top.
  if (region.matches(':popover-open')) region.hidePopover();
  region.showPopover();
}

function goHome(region: HTMLElement): void {
  // Only out of a dialog: with none in play it stays where the app put it.
  if (region.closest('dialog') === null) return;
  region.removeAttribute('popover');
  document.body.append(region);
}
