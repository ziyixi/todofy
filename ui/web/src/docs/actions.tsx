/** 操作: buttons, icon buttons and text buttons. */
import { Button, IconButton, LinkButton, useKit } from '@ziyixi/ui-kit';
import { Ellipsis, Plus, RefreshCw, Star, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { ComponentDoc } from './types.ts';

function Kinds() {
  return (
    <>
      <Button kind="primary">保存</Button>
      <Button>取消</Button>
      <Button kind="tint">加到今天</Button>
      <Button kind="quiet">稍后</Button>
      <Button kind="danger">删除</Button>
      <Button kind="danger-quiet">放弃修改</Button>
    </>
  );
}

function Sizes() {
  return (
    <>
      <Button kind="primary" icon={<Plus />}>
        新任务
      </Button>
      <Button icon={<RefreshCw />}>刷新</Button>
      <Button size="s" icon={<Plus />}>
        添加步骤
      </Button>
      <Button size="s" kind="quiet">
        全部展开
      </Button>
    </>
  );
}

function States() {
  return (
    <>
      <Button kind="primary" disabled>
        保存
      </Button>
      <Button disabled>导出</Button>
      <div className="demo-narrow">
        <Button kind="primary" wide>
          登录
        </Button>
      </div>
    </>
  );
}

function Footer() {
  return (
    <div className="demo-footer">
      <Button kind="quiet">取消</Button>
      <Button kind="primary">保存</Button>
    </div>
  );
}

function IconButtons() {
  return (
    <>
      <IconButton label="刷新" icon={<RefreshCw />} />
      <IconButton label="更多操作" icon={<Ellipsis />} />
      <IconButton label="删除" icon={<Trash2 />} />
      <IconButton label="更多操作" icon={<Ellipsis />} size="s" />
    </>
  );
}

function Pressed() {
  const [starred, setStarred] = useState(true);
  return (
    <>
      <IconButton label="星标" icon={<Star />} pressed={starred} onClick={() => setStarred((current) => !current)} />
      <span className="demo-caption">{starred ? '已加星标' : '没有星标'}</span>
    </>
  );
}

function Links() {
  const { toast } = useKit();
  return (
    <p className="demo-line">
      任务已移到收件箱。
      <LinkButton onClick={() => toast({ message: '已撤销', tone: 'ok' })}>撤销</LinkButton>
    </p>
  );
}

const BUTTON_PROPS = [
  {
    name: 'kind',
    type: "'primary' | 'secondary' | 'tint' | 'quiet' | 'danger' | 'danger-quiet'",
    default: "'secondary'",
    note: 'primary 是这一屏唯一的主动作；tint 是柔和的强调；quiet 平时无底；danger 类用于删除。',
  },
  { name: 'size', type: "'m' | 's'", default: "'m'", note: 'm 高 30 px，s 高 26 px（触屏 40 / 34 px）。' },
  { name: 'icon', type: 'ReactNode', note: '文字前的图标（lucide 图标，14 px）。' },
  { name: 'wide', type: 'boolean', note: '撑满容器宽度（手机上对话框里唯一的按钮）。' },
  { name: '其余', type: 'button 的属性', note: 'onClick、disabled、type="submit" 等照常传；默认 type="button"。' },
];

export const button: ComponentDoc = {
  examples: [
    {
      title: '六种按钮',
      note: '一屏最多一个实心主按钮；同一行的其他动作用次按钮或无边按钮。',
      Demo: Kinds,
      code: `<Button kind="primary">保存</Button>
<Button>取消</Button>
<Button kind="tint">加到今天</Button>
<Button kind="quiet">稍后</Button>
<Button kind="danger">删除</Button>
<Button kind="danger-quiet">放弃修改</Button>`,
    },
    {
      title: '图标与小号',
      note: '小号用在卡片标题行、列表行里；图标在文字前，不单独换色。',
      Demo: Sizes,
      code: `import { Plus, RefreshCw } from 'lucide-react';

<Button kind="primary" icon={<Plus />}>新任务</Button>
<Button icon={<RefreshCw />}>刷新</Button>
<Button size="s" icon={<Plus />}>添加步骤</Button>
<Button size="s" kind="quiet">全部展开</Button>`,
    },
    {
      title: '不可用与整宽',
      Demo: States,
      code: `<Button kind="primary" disabled>保存</Button>
<Button disabled>导出</Button>
<Button kind="primary" wide>登录</Button>`,
    },
    {
      title: '对话框底部',
      note: '取消在左、确认在右，确认是这一处唯一的主按钮。',
      Demo: Footer,
      code: `<div className="actions">
  <Button kind="quiet">取消</Button>
  <Button kind="primary">保存</Button>
</div>`,
    },
  ],
  props: [{ component: 'Button', rows: BUTTON_PROPS }],
  use: [
    '一个会立刻发生的动作：保存、添加、刷新、删除。',
    '主按钮给这一屏最常做、最重要的那一个动作。',
    '删除、放弃这类不可逆动作用 danger；放在确认框里时由确认框负责再问一次。',
  ],
  avoid: [
    '同一屏放两个主按钮：用户分不清该点哪个。',
    '用按钮跳转页面：跳转用链接或标签页。',
    '在按钮上写“确定”“提交”这类空词：写动作本身（保存、删除 3 个任务）。',
    '自己写 <button className="btn-primary">：新样式加进组件库，再在应用里用。',
  ],
  access: [
    '是真正的 <button>，Tab 可达，Enter 和空格触发；默认 type="button"，不会误提交表单。',
    '焦点有 2 px 强调色外框（:focus-visible），鼠标点击不出现。',
    '只有图标时用 IconButton，它强制写名字。',
  ],
};

export const iconButton: ComponentDoc = {
  examples: [
    {
      title: '只有图标',
      note: '平时是灰色图标，悬停才有底。名字同时是读屏的名字和悬停提示。',
      Demo: IconButtons,
      code: `import { Ellipsis, RefreshCw, Trash2 } from 'lucide-react';

<IconButton label="刷新" icon={<RefreshCw />} />
<IconButton label="更多操作" icon={<Ellipsis />} />
<IconButton label="删除" icon={<Trash2 />} />
<IconButton label="更多操作" icon={<Ellipsis />} size="s" />`,
    },
    {
      title: '开关型',
      note: '星标、置顶、静音这类开关：按下时填上柔和的强调色。',
      Demo: Pressed,
      code: `const [starred, setStarred] = useState(true);

<IconButton
  label="星标"
  icon={<Star />}
  pressed={starred}
  onClick={() => setStarred((current) => !current)}
/>`,
    },
  ],
  props: [
    {
      component: 'IconButton',
      rows: [
        { name: 'label', type: 'string', note: '必填：读屏名字和悬停提示。' },
        { name: 'icon', type: 'ReactNode', note: '图标，14 px。' },
        { name: 'size', type: "'m' | 's'", default: "'m'", note: 'm 30 px 见方，s 26 px。' },
        { name: 'pressed', type: 'boolean', note: '开关型按钮的当前状态（aria-pressed）。' },
      ],
    },
  ],
  use: ['工具栏和标题行里常见、一看就懂的动作：关闭、更多、刷新、删除。', '开关一个状态：星标、置顶。'],
  avoid: ['不常见的动作只放图标：用户猜不出意思时，用带文字的按钮。', '不写 label：只有图标的按钮必须有名字。'],
  access: ['label 同时写进 aria-label 和 title。', '开关型用 aria-pressed，读屏会念出“已按下”。'],
};

export const linkButton: ComponentDoc = {
  examples: [
    {
      title: '行内的轻动作',
      note: '撤销、重试、添加步骤：跟着一句话出现，强调色文字，悬停加下划线。',
      Demo: Links,
      code: `<p>
  任务已移到收件箱。
  <LinkButton onClick={undo}>撤销</LinkButton>
</p>`,
    },
  ],
  props: [{ component: 'LinkButton', rows: [{ name: '其余', type: 'button 的属性', note: '和普通 button 一样。' }] }],
  use: ['句子里或列表末尾的轻动作。'],
  avoid: ['跳到另一页：那是链接 <a>。', '主要动作：用 Button。'],
  access: ['是 <button>，不是 <a>：读屏念“按钮”，Enter 和空格都能触发。'],
};
