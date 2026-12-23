/** 选择: segmented controls, tabs, pagers, check boxes, switches and selects. */
import { Checkbox, ChoiceCards, Pager, Pills, Segmented, Select, Switch, Tabs } from '@ziyixi/ui-kit';
import { Archive, CalendarDays, Flag, Send } from 'lucide-react';
import { useState } from 'react';
import type { ComponentDoc } from './types.ts';

function Views() {
  const [view, setView] = useState<'list' | 'board'>('list');
  const [range, setRange] = useState<'week' | 'month' | 'quarter'>('week');
  return (
    <>
      <Segmented
        label="视图"
        options={[
          { value: 'list', label: '列表' },
          { value: 'board', label: '看板' },
        ]}
        value={view}
        onChange={setView}
      />
      <Segmented
        label="范围"
        size="s"
        options={[
          { value: 'week', label: '周' },
          { value: 'month', label: '月' },
          { value: 'quarter', label: '季度' },
        ]}
        value={range}
        onChange={setRange}
      />
    </>
  );
}

const WEEKDAYS = [
  { value: 'MO', short: '一', label: '星期一' },
  { value: 'TU', short: '二', label: '星期二' },
  { value: 'WE', short: '三', label: '星期三' },
  { value: 'TH', short: '四', label: '星期四' },
  { value: 'FR', short: '五', label: '星期五' },
  { value: 'SA', short: '六', label: '星期六' },
  { value: 'SU', short: '日', label: '星期日' },
] as const;

function RepeatDays() {
  const [days, setDays] = useState<string[]>(['MO', 'WE', 'FR']);
  return <Pills label="重复的日子" options={WEEKDAYS} values={days} onChange={setDays} keepOne />;
}

const SECTIONS = [
  { value: 'open', label: '进行中', count: 12 },
  { value: 'done', label: '已完成', count: 48 },
  { value: 'archived', label: '归档' },
] as const;

function Sections() {
  const [tab, setTab] = useState<(typeof SECTIONS)[number]['value']>('open');
  const current = SECTIONS.find((section) => section.value === tab);
  return (
    <div className="demo-tabs">
      <Tabs label="任务分区" id="demo-sections" options={SECTIONS} value={tab} onChange={setTab} />
      <div role="tabpanel" id={`demo-sections-${tab}-panel`} aria-labelledby={`demo-sections-${tab}`}>
        <p className="demo-caption">这里是“{current?.label}”的内容。</p>
      </div>
    </div>
  );
}

const WEEKS = ['12 月 1 – 7 日', '12 月 8 – 14 日', '12 月 15 – 21 日'];

function Weeks() {
  const [index, setIndex] = useState(1);
  return (
    <Pager
      onPrevious={() => setIndex((current) => Math.max(0, current - 1))}
      onNext={() => setIndex((current) => Math.min(WEEKS.length - 1, current + 1))}
      previousLabel="上一周"
      nextLabel="下一周"
    >
      {WEEKS[index]}
    </Pager>
  );
}

function Boxes() {
  const [archive, setArchive] = useState(true);
  const [notify, setNotify] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <>
      <Checkbox checked={archive} onChange={setArchive}>
        完成后归档
      </Checkbox>
      <Checkbox checked={notify} onChange={setNotify}>
        到期时提醒
      </Checkbox>
      <Checkbox checked={done} onChange={setDone} round label="完成“写周报”" />
      <Checkbox checked disabled onChange={() => undefined}>
        已锁定的选项
      </Checkbox>
    </>
  );
}

function Switches() {
  const [paused, setPaused] = useState(false);
  const [digest, setDigest] = useState(true);
  return (
    <div className="demo-settings">
      <Switch checked={paused} onChange={setPaused}>
        外出时暂停提醒
      </Switch>
      <Switch checked={digest} onChange={setDigest} detail="7:30 把昨天的邮件和今天的任务整理成一封邮件。">
        每天早上发摘要
      </Switch>
      <Switch checked={false} disabled onChange={() => undefined}>
        需要先连接邮箱
      </Switch>
    </div>
  );
}

function Modes() {
  const [mode, setMode] = useState<'archive' | 'forward'>('archive');
  return (
    <div className="demo-settings">
      <ChoiceCards
        label="邮件处理"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'archive', icon: <Archive />, title: '仅收件', detail: '邮件保存在收件箱，不自动发往目标。' },
          { value: 'forward', icon: <Send />, title: '自动投递', detail: '新邮件按当前目标创建投递；历史邮件不补发。' },
        ]}
      />
    </div>
  );
}

const PRIORITIES = [
  { value: 1, label: '优先级 1', dot: 'var(--pc-danger-mark)' },
  { value: 2, label: '优先级 2', dot: 'var(--pc-warn-mark)' },
  { value: 3, label: '优先级 3', dot: 'var(--pc-info-mark)' },
  { value: 4, label: '优先级 4' },
];

const PROJECTS = [
  { value: 'inbox', label: '收件箱', detail: '12' },
  { value: 'work', label: '工作', dot: 'var(--pc-series-1)', detail: '8' },
  { value: 'home', label: '家里', dot: 'var(--pc-series-2)', detail: '3' },
  { value: 'reading', label: '阅读', dot: 'var(--pc-series-5)', detail: '21' },
];

function Selects() {
  const [priority, setPriority] = useState<number | null>(2);
  const [project, setProject] = useState<string | null>(null);
  const [due, setDue] = useState<string | null>('today');
  return (
    <>
      <Select label="优先级" icon={<Flag />} value={priority} options={PRIORITIES} onChange={setPriority} />
      <Select label="项目" showLabel value={project} options={PROJECTS} onChange={setProject} placeholder="选择项目" />
      <Select
        label="日期"
        size="s"
        icon={<CalendarDays />}
        value={due}
        options={[
          { value: 'today', label: '今天' },
          { value: 'tomorrow', label: '明天' },
          { value: 'weekend', label: '本周末' },
        ]}
        onChange={setDue}
      />
    </>
  );
}

export const segmented: ComponentDoc = {
  examples: [
    {
      title: '两到四个选项',
      note: '凹下的轨道里一个浮起的白色药丸。选项要短，一两个词；手机上放不下就换行。',
      Demo: Views,
      code: `const [view, setView] = useState<'list' | 'board'>('list');

<Segmented
  label="视图"
  options={[
    { value: 'list', label: '列表' },
    { value: 'board', label: '看板' },
  ]}
  value={view}
  onChange={setView}
/>`,
    },
  ],
  props: [
    {
      component: 'Segmented',
      rows: [
        { name: 'label', type: 'string', note: '在选什么（读屏的组名）。' },
        { name: 'options', type: '{ value, label }[]', note: '两到四个。' },
        { name: 'value / onChange', type: 'T / (value: T) => void', note: '受控。' },
        { name: 'size', type: "'m' | 's'", default: "'m'", note: '' },
      ],
    },
  ],
  use: ['切换同一份内容的看法：列表 / 看板，周 / 月。', '选项少、短、互斥，并且切换立刻生效。'],
  avoid: ['五个以上的选项：用 Select。', '切换不同的页面区块：用 Tabs。', '开/关一个设置：用 Switch。'],
  access: ['一组按钮（role="group"，名字是 label），当前项 aria-pressed="true"；Tab 进入，空格或 Enter 选择。'],
};

export const pills: ComponentDoc = {
  examples: [
    {
      title: '每周重复的日子',
      note: '圆钮里一两个字，选中是强调色实心。keepOne 让最后一个选中的不能取消。',
      Demo: RepeatDays,
      code: `const [days, setDays] = useState<string[]>(['MO', 'WE', 'FR']);

<Pills
  label="重复的日子"
  options={[
    { value: 'MO', short: '一', label: '星期一' },
    { value: 'TU', short: '二', label: '星期二' },
    // …
  ]}
  values={days}
  onChange={setDays}
  keepOne
/>`,
    },
  ],
  props: [
    {
      component: 'Pills',
      rows: [
        { name: 'label', type: 'string', note: '在选什么（读屏的组名）。' },
        { name: 'options', type: '{ value, short, label }[]', note: 'short 画在圆钮里，label 是读出来的全名。' },
        { name: 'values / onChange', type: 'T[] / (values: T[]) => void', note: '受控；按 options 的顺序返回。' },
        { name: 'keepOne', type: 'boolean', default: 'false', note: '至少留一个选中。' },
        { name: 'disabled', type: 'boolean', default: 'false', note: '' },
      ],
    },
  ],
  use: ['同一件事的几个短选项可以同时选：每周的哪几天。'],
  avoid: ['只能选一个：用 Segmented。', '选项是一句话或很多个：用一列 Checkbox。'],
  access: ['一组按钮（role="group"，名字是 label），每个按钮的名字是全名，选中为 aria-pressed="true"。'],
};

export const tabs: ComponentDoc = {
  examples: [
    {
      title: '页面分区',
      note: '下划线标签，数字是该区的条数。面板由页面自己画，用 id 把标签和面板连起来。',
      Demo: Sections,
      layout: 'column',
      code: `const [tab, setTab] = useState('open');

<Tabs
  label="任务分区"
  id="sections"
  options={[
    { value: 'open', label: '进行中', count: 12 },
    { value: 'done', label: '已完成', count: 48 },
    { value: 'archived', label: '归档' },
  ]}
  value={tab}
  onChange={setTab}
/>
<div role="tabpanel" id={\`sections-\${tab}-panel\`} aria-labelledby={\`sections-\${tab}\`}>
  …
</div>`,
    },
  ],
  props: [
    {
      component: 'Tabs',
      rows: [
        { name: 'label', type: 'string', note: '这组标签的名字。' },
        { name: 'options', type: '{ value, label, count? }[]', note: 'count 显示在标签后面。' },
        { name: 'value / onChange', type: 'T / (value: T) => void', note: '受控。' },
        { name: 'id', type: 'string', note: '标签 id 为 <id>-<value>，它控制的面板 id 为 <id>-<value>-panel。' },
      ],
    },
  ],
  use: ['一页里并列的几个区块，一次只看一个。'],
  avoid: ['应用顶部的主导航：那是应用栏的 .pc-tabs（ui-shell）。', '切换同一份数据的看法：用 Segmented。'],
  access: ['role="tablist" / "tab"，只有当前标签可 Tab 到；左右方向键、Home、End 在标签间移动并切换。'],
};

export const pager: ComponentDoc = {
  examples: [
    {
      title: '按周翻页',
      Demo: Weeks,
      code: `<Pager onPrevious={previousWeek} onNext={nextWeek} previousLabel="上一周" nextLabel="下一周">
  12 月 8 – 14 日
</Pager>`,
    },
  ],
  props: [
    {
      component: 'Pager',
      rows: [
        { name: 'children', type: 'ReactNode', note: '当前这一段（日期范围、页码）。' },
        { name: 'onPrevious / onNext', type: '() => void', note: '' },
        { name: 'previousLabel / nextLabel', type: 'string', default: "'上一页' / '下一页'", note: '按钮名字。' },
      ],
    },
  ],
  use: ['按时间段翻看：周计划、日历、周报。'],
  avoid: ['长列表分页：列表应当滚动或“加载更多”。'],
  access: ['两侧是有名字的图标按钮；中间的文字 aria-live="polite"，翻页后读屏会念出新的范围。'],
};

export const checkbox: ComponentDoc = {
  examples: [
    {
      title: '方框、圆框与不可用',
      note: '圆框是任务的完成圈；方框是表单里的选项。',
      Demo: Boxes,
      code: `<Checkbox checked={archive} onChange={setArchive}>完成后归档</Checkbox>
<Checkbox checked={notify} onChange={setNotify}>到期时提醒</Checkbox>
<Checkbox checked={done} onChange={setDone} round label="完成“写周报”" />
<Checkbox checked disabled onChange={() => {}}>已锁定的选项</Checkbox>`,
    },
  ],
  props: [
    {
      component: 'Checkbox',
      rows: [
        { name: 'checked / onChange', type: 'boolean / (checked: boolean) => void', note: '受控。' },
        { name: 'children', type: 'ReactNode', note: '旁边的文字，也是它的名字。' },
        { name: 'label', type: 'string', note: '没有文字时的名字（列表行里的完成圈）。' },
        { name: 'round', type: 'boolean', note: '圆形：任务完成圈。' },
        { name: 'disabled / name', type: 'boolean / string', note: '' },
      ],
    },
  ],
  use: ['多选；提交表单时才生效的选项；任务的完成圈。'],
  avoid: ['立刻生效的开关：用 Switch。', '互斥的几个选项：用 Segmented 或 Select。'],
  access: ['画出来的框下面是真的 <input type="checkbox">：表单、键盘（空格）和读屏都照常工作。'],
};

export const switchDoc: ComponentDoc = {
  examples: [
    {
      title: '设置项',
      note: '名字在左、开关在右；拨动立刻生效，不需要“保存”。',
      Demo: Switches,
      layout: 'column',
      code: `<Switch checked={paused} onChange={setPaused}>外出时暂停提醒</Switch>
<Switch checked={digest} onChange={setDigest} detail="7:30 把昨天的邮件和今天的任务整理成一封邮件。">
  每天早上发摘要
</Switch>`,
    },
  ],
  props: [
    {
      component: 'Switch',
      rows: [
        { name: 'checked / onChange', type: 'boolean / (checked: boolean) => void', note: '受控。' },
        { name: 'children', type: 'ReactNode', note: '设置的名字。' },
        { name: 'detail', type: 'ReactNode', note: '名字下面一行灰字，说明它做什么（读屏念作描述）。' },
        { name: 'disabled', type: 'boolean', note: '' },
      ],
    },
  ],
  use: ['一个立刻生效的开/关设置。'],
  avoid: ['要点“保存”才生效的选项：用 Checkbox。', '开关文字写成问题（“要提醒吗？”）：写成陈述。'],
  access: ['role="switch"，aria-checked 表示开或关；名字是 children，detail 是描述；点文字也能拨动。'],
};

export const select: ComponentDoc = {
  examples: [
    {
      title: '图标、标签、色点和小号',
      note: '按钮像输入框，列表是毛玻璃；选中的一行打勾。从不弹出浏览器自带的下拉框。',
      Demo: Selects,
      code: `<Select
  label="优先级"
  icon={<Flag />}
  value={priority}
  options={[
    { value: 1, label: '优先级 1', dot: 'var(--pc-danger-mark)' },
    { value: 2, label: '优先级 2', dot: 'var(--pc-warn-mark)' },
    { value: 3, label: '优先级 3', dot: 'var(--pc-info-mark)' },
    { value: 4, label: '优先级 4' },
  ]}
  onChange={setPriority}
/>
<Select label="项目" showLabel value={project} options={projects} onChange={setProject} placeholder="选择项目" />`,
    },
  ],
  props: [
    {
      component: 'Select',
      rows: [
        { name: 'label', type: 'string', note: '在选什么：按钮的名字；showLabel 时也显示在上方。' },
        { name: 'value / onChange', type: 'T | null / (value: T) => void', note: 'null 显示 placeholder。' },
        {
          name: 'options',
          type: '{ value, label, icon?, dot?, detail?, disabled? }[]',
          note: 'dot 是颜色（CSS 值），detail 是右侧的灰字。',
        },
        { name: 'placeholder', type: 'string', default: "'未选择'", note: '' },
        { name: 'icon / size / disabled / showLabel', type: '', note: '' },
      ],
    },
  ],
  use: ['从五个以上的选项里选一个：项目、优先级、模型。'],
  avoid: [
    '原生 <select>：样式和弹出层都由浏览器决定，与设计语言不一致（规则 UI-KIT 会计数）。',
    '两到四个短选项：用 Segmented，一眼看全。',
    '选了就执行动作：那是菜单（Menu）。',
  ],
  access: [
    '按钮的读屏名字是“标签：当前值”。',
    '打开后焦点在选中项；上下键、Home、End 和输入首字母移动，Enter 选择，Escape 关闭并回到按钮，Tab 关闭并到按钮的下一项。',
  ],
};

export const choiceCards: ComponentDoc = {
  examples: [
    {
      title: '各带一句说明的几个选项',
      note: '每张卡片一个图标、一个标题、一句说明；选中的一张描上强调色，图标变实心。',
      Demo: Modes,
      layout: 'column',
      code: `<ChoiceCards
  label="邮件处理"
  value={mode}
  onChange={setMode}
  options={[
    { value: 'archive', icon: <Archive />, title: '仅收件', detail: '邮件保存在收件箱，不自动发往目标。' },
    { value: 'forward', icon: <Send />, title: '自动投递', detail: '新邮件按当前目标创建投递；历史邮件不补发。' },
  ]}
/>`,
    },
  ],
  props: [
    {
      component: 'ChoiceCards',
      rows: [
        { name: 'label', type: 'string', note: '在选什么（单选组的名字）。' },
        { name: 'options', type: '{ value, title, detail?, icon?, disabled? }[]', note: '两到四个。' },
        { name: 'value / onChange', type: 'T / (value: T) => void', note: '受控。' },
      ],
    },
  ],
  use: ['少数几个互斥的选项，每个都要一句话说明后果：工作模式、处理方式。'],
  avoid: ['原生 <input type="radio">（规则 UI-KIT 会计数）。', '选项一看就懂：用 Segmented。', '五个以上：用 Select。'],
  access: [
    'role="radiogroup"，每张卡片 role="radio" 并带 aria-checked；整组只占一个 Tab，方向键移动并选择。',
    '卡片的名字是标题，说明是它的描述。',
  ],
};
