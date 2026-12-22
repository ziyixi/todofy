/** openPage (src/page.tsx): what stands in #root, and how often a read that fails is asked. */
import { useQuery } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { openPage } from '../src/index.ts';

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
