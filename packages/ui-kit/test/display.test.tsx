import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Card, EmptyState, Loading, ProgressBar, Stat, Tag, share } from '../src/index.ts';

describe('display components', () => {
  it('give a tag its tone, a named colour or a remove button', async () => {
    const onRemove = vi.fn();
    render(
      <>
        <Tag tone="ok">已收进</Tag>
        <Tag color="var(--pc-series-1)">工作</Tag>
        <Tag onRemove={onRemove} removeLabel="移除 深度工作">
          深度工作
        </Tag>
      </>,
    );
    expect(screen.getByText('已收进')).toHaveAttribute('data-tone', 'ok');
    expect(screen.getByText('工作')).toHaveAttribute('data-tone', 'color');
    await userEvent.click(screen.getByRole('button', { name: '移除 深度工作' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it('title a card and keep a stat in order', () => {
    render(
      <Card title="本周" meta="3 分钟前">
        <Stat label="完成" value={12} sub="比上周多 3" />
      </Card>,
    );
    expect(screen.getByRole('heading', { name: '本周' })).toBeInTheDocument();
    expect(screen.getByText('12')).toHaveClass('pc-stat-value');
  });

  it('announce a bar as a percentage within its bounds', () => {
    render(<ProgressBar label="本周完成" value={3} max={4} tone="ok" />);
    const bar = screen.getByRole('progressbar', { name: '本周完成' });
    expect(bar).toHaveAttribute('aria-valuetext', '75%');
    expect(share(5, 4)).toBe(1);
    expect(share(-1, 4)).toBe(0);
    expect(share(1, 0)).toBe(0);
  });

  it('say what is loading and what is empty', () => {
    render(
      <>
        <Loading />
        <EmptyState title="没有任务" hint="今天的事都做完了" />
      </>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('加载中');
    expect(screen.getByText('没有任务')).toHaveClass('pc-empty-title');
  });
});
