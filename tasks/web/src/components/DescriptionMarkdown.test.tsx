import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import DescriptionMarkdown from './DescriptionMarkdown';

afterEach(cleanup);

it('renders a link the description writes', () => {
  const { container } = render(<DescriptionMarkdown>{'[Open](https://tasks.example.test/x)'}</DescriptionMarkdown>);
  expect(container.querySelectorAll('a')).toHaveLength(1);
});

it("makes no link of a mail summary's escaped and bracketed text (tasks/worker/src/mail.ts inertMarkdown)", () => {
  const inert =
    'https\\[:\\]//login.example.test/x www\\[.\\]example.test \\[here\\](https\\[:\\]//a.example.test) ' +
    '\\<https\\[:\\]//b.example.test\\> !\\[i\\](https\\[:\\]//c.example.test/i.png) ' +
    'mailto\\[:\\]someone\\[@\\]example.test\n\n- kept list';
  const { container } = render(<DescriptionMarkdown>{inert}</DescriptionMarkdown>);
  expect(container.querySelectorAll('a, img')).toHaveLength(0);
  expect(container.textContent).toContain('https[:]//login.example.test/x');
  expect(container.querySelectorAll('li')).toHaveLength(1);
});
