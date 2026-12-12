/** 展示 and 反馈: tags, cards, numbers, bars, loading, empty states, tables and rendered Markdown. */
import { Button, Card, EmptyState, Loading, ProgressBar, Stat, Tag } from '@ziyixi/ui-kit';
import { CalendarDays, Inbox } from 'lucide-react';
import { useState } from 'react';
import type { ComponentDoc } from './types.ts';

function Tags() {
  const [labels, setLabels] = useState(['写作', '每周']);
  return (
    <>
      <Tag>草稿</Tag>
      <Tag tone="accent" icon={<CalendarDays />}>
        今天
      </Tag>
      <Tag tone="ok">已完成</Tag>
      <Tag tone="warn">明天到期</Tag>
      <Tag tone="danger">已逾期</Tag>
      <Tag tone="info">等待回复</Tag>
      <Tag tone="outline">可选</Tag>
      <Tag color="var(--pc-series-5)">阅读</Tag>
      {labels.map((label) => (
        <Tag
          key={label}
          onRemove={() => setLabels((current) => current.filter((item) => item !== label))}
          removeLabel={`移除标签“${label}”`}
        >
          {label}
        </Tag>
      ))}
    </>
  );
}

function Cards() {
  return (
    <div className="demo-cards">
      <Card title="本周计划" meta="更新于 3 分钟前">
        <p className="demo-caption">周一到周五，每天三件事。</p>
      </Card>
      <Card padded={false} as="article">
        <p className="demo-bleed">不留内边距的卡片：里面直接放表格或列表。</p>
      </Card>
    </div>
  );
}

function Stats() {
  return (
    <div className="demo-stats">
      <Stat label="今天完成" value="7" sub="比昨天多 2 个" />
      <Stat label="本周专注" value="11.5 小时" />
      <Stat label="收件箱" value="0" sub="清空了" />
    </div>
  );
}

function Bars() {
  return (
    <div className="demo-bars">
      <span className="demo-caption">本周完成 18 / 24</span>
      <ProgressBar label="本周完成" value={18} max={24} />
      <span className="demo-caption">本月额度 62%</span>
      <ProgressBar label="本月额度" value={0.62} tone="ok" />
      <span className="demo-caption">存储 86%</span>
      <ProgressBar label="存储" value={0.86} tone="warn" />
      <span className="demo-caption">接口 101%</span>
      <ProgressBar label="接口额度" value={1.01} tone="danger" valueText="已超出 1%" />
    </div>
  );
}

function Loadings() {
  return (
    <>
      <Loading />
      <Loading text="正在读取任务…" />
    </>
  );
}

function Empty() {
  return (
    <EmptyState title="收件箱是空的" hint="新邮件和快速记下的想法会出现在这里。" icon={<Inbox />}>
      <Button kind="primary" size="s">
        记一条
      </Button>
    </EmptyState>
  );
}

const ROWS = [
  { name: '写周报', project: '工作', due: '今天', minutes: 45 },
  { name: '整理收件箱', project: '收件箱', due: '明天', minutes: 20 },
  { name: '读完第 3 章', project: '阅读', due: '周六', minutes: 60 },
];

function Table() {
  return (
    <div className="demo-table" role="region" aria-label="任务表" tabIndex={0}>
      <table className="pc-table">
        <thead>
          <tr>
            <th scope="col">任务</th>
            <th scope="col">项目</th>
            <th scope="col">到期</th>
            <th scope="col" data-num="">
              预计（分钟）
            </th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <tr key={row.name}>
              <td>{row.name}</td>
              <td>{row.project}</td>
              <td>{row.due}</td>
              <td data-num="">{row.minutes}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Markdown() {
  return (
    <div className="pc-md">
      <h3>会议记录</h3>
      <p>
        下周发布 <strong>1.2 版</strong>，先在 <code>staging</code> 上跑一天。
      </p>
      <ul>
        <li>修好登录跳转</li>
        <li>周报加上专注时长</li>
      </ul>
      <blockquote>只发一封邮件，别刷屏。</blockquote>
      <pre>
        <code>bazel test //ui:check</code>
      </pre>
    </div>
  );
}

export const tag: ComponentDoc = {
  examples: [
    {
      title: '语气、颜色与可移除',
      note: '状态永远同时写在文字里，颜色只是加强。项目和标签用自己的颜色时只出现一个色点和浅底。',
      Demo: Tags,
      code: `<Tag>草稿</Tag>
<Tag tone="accent" icon={<CalendarDays />}>今天</Tag>
<Tag tone="ok">已完成</Tag>
<Tag tone="warn">明天到期</Tag>
<Tag tone="danger">已逾期</Tag>
<Tag tone="info">等待回复</Tag>
<Tag tone="outline">可选</Tag>
<Tag color="var(--pc-series-5)">阅读</Tag>
<Tag onRemove={() => remove('写作')} removeLabel="移除标签“写作”">写作</Tag>`,
    },
  ],
  props: [
    {
      component: 'Tag',
      rows: [
        { name: 'tone', type: "'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info' | 'outline'", note: '' },
        { name: 'color', type: 'string', note: '自己的颜色（CSS 值）：色点加浅底，替代 tone。' },
        { name: 'icon', type: 'ReactNode', note: '' },
        { name: 'onRemove / removeLabel', type: '() => void / string', default: "'移除'", note: '显示小 ✕。' },
      ],
    },
  ],
  use: ['日期、优先级、项目、标签、状态这类短信息。'],
  avoid: ['只靠颜色表达状态：红色的“3”不如“逾期 3 天”。', '把动作做成标签：动作用按钮。'],
  access: ['移除按钮有自己的名字（默认“移除”，最好写出移除的是什么）。'],
};

export const card: ComponentDoc = {
  examples: [
    {
      title: '一页里的一块',
      note: '白色纸面、一条细线、12 px 圆角。卡片不嵌套：卡片里分块用分隔线或标题。',
      Demo: Cards,
      layout: 'column',
      code: `<Card title="本周计划" meta="更新于 3 分钟前">
  …
</Card>
<Card padded={false} as="article">
  <table className="pc-table">…</table>
</Card>`,
    },
  ],
  props: [
    {
      component: 'Card',
      rows: [
        { name: 'title / meta', type: 'ReactNode', note: '标题（h2）和右侧灰字。' },
        { name: 'padded', type: 'boolean', default: 'true', note: '关掉内边距，放满宽的表格或列表。' },
        {
          name: 'stack',
          type: 'boolean',
          default: 'false',
          note: '里面的段落、行、进度条之间统一留 12 px（纯 DOM 页面的 card() 都开着）。',
        },
        { name: 'as', type: "'section' | 'article' | 'div'", default: "'section'", note: '' },
      ],
    },
  ],
  use: ['把一页分成几块内容。'],
  avoid: ['卡片里套卡片（“盒子套盒子”）。', '给卡片加阴影：只有浮在上面的东西才有阴影。'],
  access: ['有标题时是带 h2 的 section；页面标题用 h1，卡片标题依次往下。'],
};

export const stat: ComponentDoc = {
  examples: [
    {
      title: '一个数字',
      Demo: Stats,
      code: `<Stat label="今天完成" value="7" sub="比昨天多 2 个" />
<Stat label="本周专注" value="11.5 小时" />`,
    },
  ],
  props: [
    {
      component: 'Stat',
      rows: [
        { name: 'label', type: 'ReactNode', note: '数字上方的名字。' },
        { name: 'value', type: 'ReactNode', note: '数字本身，等宽数字。' },
        { name: 'sub', type: 'ReactNode', note: '下方的一行说明（对比、单位）。' },
      ],
    },
  ],
  use: ['页面顶部的几个关键数字。'],
  avoid: ['一排放六个以上：挑最重要的。', '只有数字没有单位或对比。'],
  access: ['名字在数字之前，读屏按“今天完成 7”的顺序念。'],
};

export const progress: ComponentDoc = {
  examples: [
    {
      title: '进度与用量',
      note: '朝目标的进度保持强调色；额度、容量这类用量按状态变色，同时在文字里写出数字。',
      Demo: Bars,
      layout: 'column',
      code: `<ProgressBar label="本周完成" value={18} max={24} />
<ProgressBar label="本月额度" value={0.62} tone="ok" />
<ProgressBar label="存储" value={0.86} tone="warn" />
<ProgressBar label="接口额度" value={1.01} tone="danger" valueText="已超出 1%" />`,
    },
  ],
  props: [
    {
      component: 'ProgressBar',
      rows: [
        { name: 'value / max', type: 'number', default: 'max = 1', note: '超出范围时画满或画空。' },
        { name: 'label', type: 'string', note: '必填：读屏名字。' },
        { name: 'tone', type: "'ok' | 'warn' | 'danger'", note: '用量的状态色。' },
        { name: 'valueText', type: 'string', note: '读屏念的值，默认百分比。' },
      ],
    },
  ],
  use: ['完成度、额度、容量。'],
  avoid: ['不知道还要多久的等待：用 Loading。'],
  access: ['role="progressbar"，带 aria-valuenow、aria-valuemax 和 aria-valuetext。'],
};

export const loading: ComponentDoc = {
  examples: [
    {
      title: '三个点',
      note: '短暂的等待。系统设置“减少动态效果”时不动。',
      Demo: Loadings,
      code: `<Loading />
<Loading text="正在读取任务…" />`,
    },
  ],
  props: [
    { component: 'Loading', rows: [{ name: 'text', type: 'string', note: '旁边的文字；不写时只给读屏念“加载中”。' }] },
  ],
  use: ['等待一次读取或保存。'],
  avoid: ['整页转圈：先画出页面框架，只在等数据的地方放 Loading。'],
  access: ['role="status"，读屏会念出文字或“加载中”。'],
};

export const emptyState: ComponentDoc = {
  examples: [
    {
      title: '列表里什么都没有',
      note: '一句话、一句提示、最多一个下一步。',
      Demo: Empty,
      layout: 'center',
      code: `<EmptyState title="收件箱是空的" hint="新邮件和快速记下的想法会出现在这里。" icon={<Inbox />}>
  <Button kind="primary" size="s">记一条</Button>
</EmptyState>`,
    },
  ],
  props: [
    {
      component: 'EmptyState',
      rows: [
        { name: 'title', type: 'ReactNode', note: '一句话。' },
        { name: 'hint', type: 'ReactNode', note: '为什么空、东西会从哪来。' },
        { name: 'icon', type: 'ReactNode', note: '' },
        { name: 'children', type: 'ReactNode', note: '下一步（最多一个主按钮）。' },
      ],
    },
  ],
  use: ['列表、搜索结果、筛选结果为空。'],
  avoid: ['空白一片什么也不说。', '出错时也说“空的”：出错要说出错了，并给重试。'],
  access: ['普通文字，没有特别的角色。'],
};

export const table: ComponentDoc = {
  examples: [
    {
      title: '数据表',
      note: '表头小字灰色，行之间一条细线，数字列右对齐、等宽数字。表格比屏幕宽时，外面包一层可横向滚动的区域。',
      Demo: Table,
      layout: 'column',
      code: `<div role="region" aria-label="任务表" tabIndex={0} style={{ overflowX: 'auto' }}>
  <table className="pc-table">
    <thead>
      <tr>
        <th scope="col">任务</th>
        <th scope="col" data-num="">预计（分钟）</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>写周报</td>
        <td data-num="">45</td>
      </tr>
    </tbody>
  </table>
</div>`,
    },
  ],
  props: [],
  use: ['按列比较的数据：请求记录、账单、运行记录。'],
  avoid: ['用表格排版。', '一行塞进太多列：手机上先藏次要的列。'],
  access: ['表头用 <th scope="col">；可滚动的外框带名字和 tabIndex，键盘能滚动。'],
  markup: '只有样式类，没有 React 组件：<table class="pc-table">，数字格子加 data-num（右对齐）。',
};

export const markdown: ComponentDoc = {
  examples: [
    {
      title: '渲染好的 Markdown',
      note: '任务描述、笔记、周报：标题、列表、引用、行内代码和代码块的排版。',
      Demo: Markdown,
      layout: 'column',
      code: `<div className="pc-md">
  {/* 由 Markdown 渲染器生成的 h3 / p / ul / blockquote / pre */}
</div>`,
    },
  ],
  props: [],
  use: ['显示用户或模型写的 Markdown。'],
  avoid: ['把原始 Markdown 文本直接显示出来（满屏 # 和 *）。', '用 innerHTML 塞入不可信的 HTML：先转成安全的元素。'],
  access: ['标题层级要接着页面的层级往下。'],
  markup: '只有样式类：<div class="pc-md"> 包住渲染出来的元素。',
};
