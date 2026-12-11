import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LevelMark } from './status';
import {
  Button,
  Card,
  CardLink,
  Empty,
  Fact,
  Facts,
  Filters,
  Grid,
  Metrics,
  More,
  Parts,
  Pill,
  RawCounts,
  Row,
  Rows,
  Section,
  Stats,
  Table,
} from './ui';

/** The base components (styles/base.css): what each renders and how it is named for assistive technology. */
describe('base components', () => {
  it('Card: a region named by its title, a severity as its edge class, actions beside the title', () => {
    render(
      <Card id="demo" title="合成卡片" tone="warning" actions={<Button>操作</Button>}>
        <p>内容</p>
      </Card>,
    );
    const card = screen.getByRole('region', { name: '合成卡片' });
    expect(card).toHaveClass('card', 'card-tone-warning');
    expect(within(card).getByRole('heading', { level: 3, name: '合成卡片' })).toHaveAttribute('id', 'demo-title');
    expect(within(card).getByRole('button', { name: '操作' })).toBeInTheDocument();
  });

  it('CardLink: the whole card is one link with its own name; the chevron is decoration', () => {
    render(
      <CardLink href="#/apps/mail-hero" label="Mail Hero：正常，查看应用页">
        <span>Mail Hero</span>
      </CardLink>,
    );
    const link = screen.getByRole('link', { name: 'Mail Hero：正常，查看应用页' });
    expect(link).toHaveAttribute('href', '#/apps/mail-hero');
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('Stats: each number with its word as a term and its value, in one labelled band', () => {
    render(
      <Stats
        label="合成数字"
        items={[
          { label: '今日收件', value: '37' },
          { label: '未关闭事项', value: '2', hint: '只数最近 20 条' },
        ]}
      />,
    );
    const band = screen.getByLabelText('合成数字');
    expect(
      within(band)
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toEqual(['今日收件', '未关闭事项']);
    expect(
      within(band)
        .getAllByRole('definition')
        .map((value) => value.textContent),
    ).toEqual(['37', '2', '只数最近 20 条']);
  });

  it('renders nothing for no numbers', () => {
    const { container } = render(<Stats label="空" items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('Table: a caption, its first column naming each row, every cell carrying its column for the phone', () => {
    render(
      <Table
        caption="合成表格"
        columns={[{ label: 'Worker' }, { label: '请求', num: true }]}
        rows={[{ key: 'a', cells: ['home', '1,200'] }]}
      />,
    );
    const table = screen.getByRole('table', { name: '合成表格' });
    expect(within(table).getByRole('rowheader', { name: 'home' })).toBeInTheDocument();
    const cell = within(table).getByRole('cell', { name: '1,200' });
    expect(cell).toHaveAttribute('data-label', '请求');
    expect(cell).toHaveClass('num');
    expect(within(table).getByRole('columnheader', { name: '请求' })).toHaveClass('num');
  });

  it('Rows: a timeline is an ordered list whose rows lead with their time', () => {
    render(
      <Rows timeline label="合成记录">
        <Row at="14:02">已处理</Row>
      </Rows>,
    );
    const list = screen.getByRole('list', { name: '合成记录' });
    expect(list.tagName).toBe('OL');
    expect(within(list).getByRole('listitem').firstElementChild).toHaveTextContent('14:02');
  });

  it('Section: a heading of its level, an aside and a note', () => {
    render(
      <Section id="demo" title="合成段落" aside={<a href="#/">全部 →</a>} note="一句说明。">
        <Empty>没有内容。</Empty>
      </Section>,
    );
    const section = screen.getByRole('region', { name: '合成段落' });
    expect(within(section).getByRole('heading', { level: 2 })).toHaveAttribute('id', 'demo-title');
    expect(within(section).getByText('一句说明。')).toHaveClass('section-note');
    expect(within(section).getByText('没有内容。')).toHaveClass('empty');
  });

  it('Filters: the current choice is marked, each with its count', () => {
    render(
      <Filters
        label="合成筛选"
        items={[
          { href: '#/items', label: '未关闭', current: true },
          { href: '#/items/state/new', label: '新发现', count: 2, current: false },
        ]}
      />,
    );
    const filters = screen.getByRole('navigation', { name: '合成筛选' });
    expect(within(filters).getByRole('link', { name: '未关闭' })).toHaveAttribute('aria-current', 'page');
    expect(within(filters).getByRole('link', { name: /^新发现\s*2$/ })).not.toHaveAttribute('aria-current');
  });

  it('Metrics: each by its Chinese name in its unit; a key without a name only under a folded 原始计数', () => {
    render(<Metrics metrics={{ waiting_deliveries: 3, percent: 82.4, synthetic_new_metric: 1.25 }} />);
    expect(screen.getByRole('list', { name: '指标' })).toHaveTextContent(/^等待投递 3比例 82.4%$/);
    const raw = screen.getByText('原始计数（1 项）').closest('details') as HTMLElement;
    expect(raw).not.toHaveAttribute('open');
    expect(within(raw).getByText('synthetic_new_metric').tagName).toBe('CODE');
    expect(raw).toHaveTextContent('1.25');
  });

  it('RawCounts, More, stacked Facts and a fitted Grid', () => {
    const { container, rerender } = render(<RawCounts entries={[]} />);
    expect(container).toBeEmptyDOMElement();
    rerender(
      <>
        <More>
          <p>合成说明</p>
        </More>
        <Facts stacked>
          <Fact label="上次完整备份">11月28日 16:44</Fact>
        </Facts>
        <Grid list fit label="合成卡片">
          <li>一</li>
        </Grid>
      </>,
    );
    expect(screen.getByText('说明').closest('details')).toHaveClass('more');
    expect(screen.getByText('上次完整备份').closest('dl')).toHaveClass('facts', 'facts-stacked');
    expect(screen.getByRole('list', { name: '合成卡片' })).toHaveClass('grid', 'grid-fit');
  });

  it('Parts: each part whole, the "·" between them drawn by the stylesheet and kept unseen for a screen reader', () => {
    const { container } = render(<p>{<Parts>{['M-4', null, '浏览记录', false]}</Parts>}</p>);
    const parts = container.querySelectorAll('.parts > .parts-row > .part');
    expect(Array.from(parts, (part) => part.textContent)).toEqual(['M-4', ' · 浏览记录']);
    // The only separator in the text is the unseen one; the visible "·" is the part's ::before.
    expect(parts[0]?.querySelector('.visually-hidden')).toBeNull();
    expect(parts[1]?.querySelector('.visually-hidden')).toHaveTextContent('·');
    expect(container).toHaveTextContent('M-4 · 浏览记录');
  });

  it('Pill: an info word (处理中, 新发现) has the ⓘ mark; the pause bars are only 已暂停', () => {
    const { container, rerender } = render(<Pill tone="info">处理中</Pill>);
    expect(container.querySelector('svg circle[fill="none"]')).not.toBeNull();
    expect(container.querySelectorAll('svg rect')).toHaveLength(1);
    rerender(<LevelMark level="held" />);
    expect(container.querySelectorAll('svg rect')).toHaveLength(2);
  });

  it('LevelMark: a shape and a word, never colour alone', () => {
    render(<LevelMark level="warning" />);
    const word = screen.getByText('需关注');
    expect(word).toHaveClass('level-word');
    expect(word.parentElement?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
