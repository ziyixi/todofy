/** openPage (src/page.tsx): what stands in #root, and how often a read that fails is asked; useChange (src/change.ts). */
import { useQuery } from '@tanstack/react-query';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { openPage, useChange } from '../src/index.ts';

afterEach(() => {
  document.body.replaceChildren();
});

it('shows the app in #root, with a read that is asked twice before it fails', async () => {
  const read = vi.fn(() => Promise.reject(new Error('no answer')));
  function App() {
    const { isError } = useQuery({ queryKey: ['read'], queryFn: read, retryDelay: 0 });
    return <p>{isError ? 'it failed' : 'reading'}</p>;
  }
  document.body.append(Object.assign(document.createElement('div'), { id: 'root' }));
  const client = openPage(<App />);
  expect((await screen.findByText('it failed')).parentElement?.id).toBe('root');
  expect(read).toHaveBeenCalledTimes(2);
  expect(client.getQueryState(['read'])?.status).toBe('error');
});

it('says so when the page has no root', () => {
  expect(() => openPage(null)).toThrow('index.html has no #root');
});

it('reads the page anew when a change went well, and says when it did not', async () => {
  let stored = 'before';
  function App() {
    const { data } = useQuery({ queryKey: ['read'], queryFn: () => Promise.resolve(stored) });
    const told = (text: string) => document.body.append(text);
    const change = useChange(
      (next: string) => (next === '' ? Promise.reject(new Error('refused')) : Promise.resolve((stored = next))),
      (now) => told(`done ${now}`),
      (error) => told(error.message),
    );
    return (
      <>
        <p>{data}</p>
        <button onClick={() => change.mutate('after')}>good</button>
        <button onClick={() => change.mutate('')}>bad</button>
      </>
    );
  }
  document.body.append(Object.assign(document.createElement('div'), { id: 'root' }));
  openPage(<App />);
  expect(await screen.findByText('before')).toBeDefined();
  fireEvent.click(screen.getByText('good'));
  expect(await screen.findByText('after')).toBeDefined();
  await vi.waitFor(() => expect(document.body.textContent).toContain('done after'));
  fireEvent.click(screen.getByText('bad'));
  await vi.waitFor(() => expect(document.body.textContent).toContain('refused'));
});
