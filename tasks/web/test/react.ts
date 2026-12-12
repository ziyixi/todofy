import { act, fireEvent, screen } from '@testing-library/react';

/**
 * Runs one step inside React's act and waits for it, so the renders and promise callbacks it starts settle before
 * the test goes on: act's async form, for a step that is not itself async.
 */
export async function settle(step: () => unknown): Promise<void> {
  await act(() => Promise.resolve(step()));
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** A kit Select's trigger, by its label (its name is the label, then the value). */
export function selectNamed(label: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`^${escaped(label)}(?:：|: | )`, 'u') });
}

/** Opens the kit Select labelled `label` and picks the option whose text is `option`, as the owner does. */
export function pick(label: string, option: string): void {
  fireEvent.click(selectNamed(label));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

/** The text a kit Select shows for its value. */
export function shown(label: string): string {
  return selectNamed(label).querySelector('.pc-select-value')?.textContent ?? '';
}
