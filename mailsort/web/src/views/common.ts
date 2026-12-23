/** Shared priority loading, the priority select, view frames and mutation feedback. */
import type { Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { api, errorMessage, listAll, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { emptyState } from '../components.ts';
import { el, kitButton, selectField, toast } from '@ziyixi/ui-dom';
import { PRIORITIES } from '../priorities.ts';

export async function allLabels(): Promise<Label[]> {
  const labels = await listAll(async (pageToken) => {
    const page = await api.listLabels({ pageSize: 50, pageToken });
    return { items: page.labels, next: page.nextPageToken };
  });
  return PRIORITIES.flatMap((priority) => labels.filter((label) => label.name === `labels/${priority.id}`));
}

/** The kit's select of fixed priorities (named 分级), with an optional first option for the whole range. */
export function labelSelect(
  labels: readonly Label[],
  selected: string,
  first: string | null,
  onChange: (name: string) => void,
): HTMLElement {
  return selectField({
    label: '分级',
    value: selected,
    options: [
      ...(first === null ? [] : [{ value: '', label: first }]),
      ...labels.map((label) => ({ value: label.name, label: label.displayName })),
    ],
    onChange,
  });
}

/**
 * Renders the page's title (for assistive technology: the tab already names the page) and a body that `load` fills;
 * a failure shows its message there, with 重试: an app on the home screen has no reload of its own.
 */
export async function frame(
  { main, refreshStatus }: Pick<ViewContext, 'main' | 'refreshStatus'>,
  title: string,
  load: (body: HTMLElement) => Promise<void>,
): Promise<() => Promise<void>> {
  const waiting = () => el('p', { class: 'hint' }, '加载中…');
  const body = el('div', { class: 'body' }, waiting());
  main.replaceChildren(el('h1', { class: 'visually-hidden' }, title), body);
  const run = async () => {
    try {
      await load(body);
    } catch (error) {
      const again = kitButton('重试', () => {
        body.replaceChildren(waiting());
        refreshStatus();
        void run();
      });
      body.replaceChildren(emptyState(errorMessage(error), '', again));
    }
  };
  await run();
  return run;
}

/**
 * Runs one user action with a fresh request ID (repeated once on a transient failure), then toasts and runs `after`
 * (a reload, or a row leaving); a failure only toasts its message, and answers null. The toast is `done`, or what
 * `done` makes of the answer (the counts a sync or an export reports).
 */
export async function act<T>(
  run: (requestId: string) => Promise<T>,
  done: string | ((answer: T) => string),
  after: () => Promise<void> | void,
): Promise<T | null> {
  const requestId = newRequestId();
  try {
    const answer = await withRetry(() => run(requestId));
    toast(typeof done === 'string' ? done : done(answer));
    await after();
    return answer;
  } catch (error) {
    toast(errorMessage(error), { tone: 'danger' });
    return null;
  }
}
