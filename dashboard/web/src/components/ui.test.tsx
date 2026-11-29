import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LevelMark } from './status'
import { Button, Card, CardLink, Empty, Filters, Row, Rows, Section, Stats, Table } from './ui'

/** The base components (styles/base.css): what each renders and how it is named for assistive technology. */
describe('base components', () => {
  it('Card: a region named by its title, a severity as its edge class, actions beside the title', () => {
    render(
      <Card id="demo" title="合成卡片" tone="warning" actions={<Button>操作</Button>}>
        <p>内容</p>
      </Card>,
    )
    const card = screen.getByRole('region', { name: '合成卡片' })
    expect(card).toHaveClass('card', 'card-tone-warning')
    expect(within(card).getByRole('heading', { level: 3, name: '合成卡片' })).toHaveAttribute('id', 'demo-title')
    expect(within(card).getByRole('button', { name: '操作' })).toBeInTheDocument()
  })

  it('CardLink: the whole card is one link with its own name; the chevron is decoration', () => {
    render(
      <CardLink href="#/apps/mail-hero" label="Mail Hero：正常，查看应用页">
        <span>Mail Hero</span>
      </CardLink>,
    )
    const link = screen.getByRole('link', { name: 'Mail Hero：正常，查看应用页' })
    expect(link).toHaveAttribute('href', '#/apps/mail-hero')
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('Stats: each number with its word as a term and its value, in one labelled band', () => {
    render(<Stats label="合成数字" items={[{ label: '今日收件', value: '37' }, { label: '未关闭事项', value: '2', hint: '只数最近 20 条' }]} />)
    const band = screen.getByLabelText('合成数字')
    expect(within(band).getAllByRole('term').map((term) => term.textContent)).toEqual(['今日收件', '未关闭事项'])
    expect(within(band).getAllByRole('definition').map((value) => value.textContent)).toEqual(['37', '2', '只数最近 20 条'])
  })

  it('renders nothing for no numbers', () => {
    const { container } = render(<Stats label="空" items={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('Table: a caption, its first column naming each row, every cell carrying its column for the phone', () => {
    render(
      <Table
        caption="合成表格"
        columns={[{ label: 'Worker' }, { label: '请求', num: true }]}
        rows={[{ key: 'a', cells: ['home', '1,200'] }]}
      />,
    )
    const table = screen.getByRole('table', { name: '合成表格' })
    expect(within(table).getByRole('rowheader', { name: 'home' })).toBeInTheDocument()
    const cell = within(table).getByRole('cell', { name: '1,200' })
    expect(cell).toHaveAttribute('data-label', '请求')
    expect(cell).toHaveClass('num')
    expect(within(table).getByRole('columnheader', { name: '请求' })).toHaveClass('num')
  })

  it('Rows: a timeline is an ordered list whose rows lead with their time', () => {
    render(
      <Rows timeline label="合成记录">
        <Row at="14:02">已处理</Row>
      </Rows>,
    )
    const list = screen.getByRole('list', { name: '合成记录' })
    expect(list.tagName).toBe('OL')
    expect(within(list).getByRole('listitem').firstElementChild).toHaveTextContent('14:02')
  })

  it('Section: a heading of its level, an aside and a note', () => {
    render(
      <Section id="demo" title="合成段落" aside={<a href="#/">全部 →</a>} note="一句说明。">
        <Empty>没有内容。</Empty>
      </Section>,
    )
    const section = screen.getByRole('region', { name: '合成段落' })
    expect(within(section).getByRole('heading', { level: 2 })).toHaveAttribute('id', 'demo-title')
    expect(within(section).getByText('一句说明。')).toHaveClass('section-note')
    expect(within(section).getByText('没有内容。')).toHaveClass('empty')
  })

  it('Filters: the current choice is marked, each with its count', () => {
    render(<Filters label="合成筛选" items={[{ href: '#/items', label: '未关闭', current: true }, { href: '#/items/state/new', label: '新发现', count: 2, current: false }]} />)
    const filters = screen.getByRole('navigation', { name: '合成筛选' })
    expect(within(filters).getByRole('link', { name: '未关闭' })).toHaveAttribute('aria-current', 'page')
    expect(within(filters).getByRole('link', { name: /^新发现\s*2$/ })).not.toHaveAttribute('aria-current')
  })

  it('LevelMark: a shape and a word, never colour alone', () => {
    render(<LevelMark level="warning" />)
    const word = screen.getByText('需关注')
    expect(word).toHaveClass('level-word')
    expect(word.parentElement?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })
})
