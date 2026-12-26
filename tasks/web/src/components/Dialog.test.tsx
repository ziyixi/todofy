import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';

beforeAll(() => {
  // jsdom has no modal dialogs: opening and closing only set the attribute.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
afterEach(cleanup);

it('keeps the rest of the double click that opened it from closing it or pressing its controls', () => {
  const close = vi.fn();
  const press = vi.fn();
  render(
    <Dialog title="Synthetic task" onClose={close}>
      <button onClick={press}>Synthetic control</button>
    </Dialog>,
  );
  const dialog = screen.getByRole('dialog', { name: 'Synthetic task' });
  const control = screen.getByRole('button', { name: 'Synthetic control' });
  // The second press and click of the double click whose first click opened it.
  expect(fireEvent.mouseDown(dialog, { detail: 2 })).toBe(false);
  fireEvent.click(dialog, { detail: 2 });
  fireEvent.click(control, { detail: 2 });
  expect(close).not.toHaveBeenCalled();
  expect(press).not.toHaveBeenCalled();
  // A single press is left alone, and a click on the backdrop still closes it.
  fireEvent.click(control, { detail: 1 });
  expect(press).toHaveBeenCalledOnce();
  fireEvent.click(dialog, { detail: 1 });
  expect(close).toHaveBeenCalledOnce();
});

it('stays open when a press inside it is let go on the backdrop', () => {
  const close = vi.fn();
  render(
    <Dialog title="Synthetic task" onClose={close}>
      <input aria-label="Synthetic field" />
    </Dialog>,
  );
  const dialog = screen.getByRole('dialog', { name: 'Synthetic task' });
  // Text selected past the dialog's edge: the click lands on what both ends share, the dialog itself.
  fireEvent.pointerDown(screen.getByRole('textbox', { name: 'Synthetic field' }));
  fireEvent.click(dialog, { detail: 1 });
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerDown(dialog);
  fireEvent.click(dialog, { detail: 1 });
  expect(close).toHaveBeenCalledOnce();
});

it('leaves Escape to an input method over an open popup', () => {
  render(
    <Dialog title="Synthetic" onClose={vi.fn()}>
      <input data-popup-open="" />
    </Dialog>,
  );
  const field = screen.getByRole('textbox');
  expect(fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })).toBe(true);
  expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);
});
