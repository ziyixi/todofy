/** 输入 and 浮层: fields, menus, popovers, dialogs, confirmations and toasts. */
import {
  Button,
  Dialog,
  MenuButton,
  Popover,
  TextArea,
  TextField,
  useContextMenu,
  useKit,
  type MenuItem,
} from '@ziyixi/ui-kit';
import { Archive, Copy, Ellipsis, Pencil, Search, Star, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ComponentDoc } from './types.ts';

function Fields() {
  const [title, setTitle] = useState('写周报');
  const [query, setQuery] = useState('');
  const [minutes, setMinutes] = useState('25');
  const [note, setNote] = useState('');
  return (
    <div className="demo-form">
      <TextField label="标题" value={title} onChange={setTitle} />
      <TextField aria-label="搜索任务" placeholder="搜索任务" icon={<Search />} value={query} onChange={setQuery} />
      <TextField
        label="专注时长"
        inputMode="numeric"
        suffix="分钟"
        value={minutes}
        onChange={setMinutes}
        error={/^\d+$/.test(minutes) ? undefined : '请输入整数分钟'}
        hint="每轮之间休息 5 分钟"
      />
      <TextArea label="备注" rows={3} value={note} onChange={setNote} placeholder="可以写 Markdown" />
    </div>
  );
}

const TASK_ACTIONS: MenuItem[] = [
  { label: '编辑', icon: <Pencil />, onSelect: () => undefined },
  { label: '复制链接', icon: <Copy />, onSelect: () => undefined },
  { label: '加星标', icon: <Star />, detail: '已有 3 个', onSelect: () => undefined },
  { separator: true },
  { caption: '移到项目' },
  { label: '工作', dot: 'var(--pc-series-1)', checked: true, onSelect: () => undefined },
  { label: '家里', dot: 'var(--pc-series-2)', onSelect: () => undefined },
  { separator: true },
  { label: '归档', icon: <Archive />, disabled: true, onSelect: () => undefined },
  { label: '删除', icon: <Trash2 />, danger: true, onSelect: () => undefined },
];

function Menus() {
  return (
    <>
      <MenuButton label="更多操作" icon={<Ellipsis />} items={TASK_ACTIONS} />
      <MenuButton
        label="显示"
        items={[
          { label: '按日期', checked: true, onSelect: () => undefined },
          { label: '按优先级', onSelect: () => undefined },
          { label: '按项目', onSelect: () => undefined },
        ]}
      />
    </>
  );
}

function ContextMenu() {
  const { toast } = useKit();
  const { onContextMenu, menu } = useContextMenu('任务操作', () => [
    { label: '编辑', icon: <Pencil />, onSelect: () => toast({ message: '打开编辑' }) },
    { label: '加星标', icon: <Star />, onSelect: () => toast({ message: '已加星标', tone: 'ok' }) },
    { separator: true },
    { label: '删除', icon: <Trash2 />, danger: true, onSelect: () => toast({ message: '已删除', tone: 'danger' }) },
  ]);
  return (
    <>
      <div className="demo-target" onContextMenu={onContextMenu}>
        在这里点右键
      </div>
      {menu}
    </>
  );
}

function Popovers() {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={trigger} aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        本周进度
      </Button>
      <Popover open={open} anchor={trigger} onClose={() => setOpen(false)} aria-label="本周进度">
        <div className="demo-pop">
          <strong>本周完成 18 / 24</strong>
          <span>比上周多 4 个。周日晚上会生成周报。</span>
        </div>
      </Popover>
    </>
  );
}

function Dialogs() {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('整理收件箱');
  return (
    <>
      <Button onClick={() => setOpen(true)}>编辑任务</Button>
      <Dialog
        open={open}
        title="编辑任务"
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button kind="quiet" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button kind="primary" onClick={() => setOpen(false)}>
              保存
            </Button>
          </>
        }
      >
        <TextField label="标题" value={title} onChange={setTitle} data-autofocus />
      </Dialog>
    </>
  );
}

function Confirms() {
  const { confirm, toast } = useKit();
  const ask = async () => {
    const yes = await confirm({
      title: '删除 3 个任务？',
      body: '删除后 30 天内可以在回收站找回。',
      confirmLabel: '删除',
      danger: true,
    });
    toast(yes ? { message: '已删除 3 个任务', tone: 'ok' } : { message: '没有删除' });
  };
  return (
    <Button kind="danger" onClick={() => void ask()}>
      删除选中的任务
    </Button>
  );
}

function Toasts() {
  const { toast } = useKit();
  return (
    <>
      <Button
        onClick={() => toast({ message: '已完成“写周报”', action: { label: '撤销', onAction: () => undefined } })}
      >
        完成任务
      </Button>
      <Button onClick={() => toast({ message: '设置已保存', tone: 'ok' })}>保存设置</Button>
      <Button onClick={() => toast({ message: '同步失败，稍后会自动重试', tone: 'danger' })}>同步失败</Button>
    </>
  );
}

export const textField: ComponentDoc = {
  examples: [
    {
      title: '标签、图标、单位、提示与错误',
      note: '标签在上；错误写清楚哪里不对、怎么改，出现在框下面并把框标红。',
      Demo: Fields,
      layout: 'column',
      code: `<TextField label="标题" value={title} onChange={setTitle} />
<TextField aria-label="搜索任务" placeholder="搜索任务" icon={<Search />} value={query} onChange={setQuery} />
<TextField
  label="专注时长"
  inputMode="numeric"
  suffix="分钟"
  value={minutes}
  onChange={setMinutes}
  error={valid ? undefined : '请输入整数分钟'}
  hint="每轮之间休息 5 分钟"
/>
<TextArea label="备注" rows={3} value={note} onChange={setNote} />`,
    },
  ],
  props: [
    {
      component: 'TextField / TextArea',
      rows: [
        { name: 'value / onChange', type: 'string / (value: string) => void', note: 'onChange 直接给字符串。' },
        { name: 'label', type: 'ReactNode', note: '框上方的标签，也是名字；不写时给 aria-label。' },
        { name: 'hint', type: 'ReactNode', note: '框下方的灰字。' },
        { name: 'error', type: 'ReactNode', note: '错误：框变红，aria-invalid。' },
        { name: 'icon / suffix', type: 'ReactNode', note: '框内开头的图标、结尾的单位（TextField）。' },
        { name: '其余', type: 'input / textarea 的属性', note: 'placeholder、inputMode、rows 等。' },
      ],
    },
  ],
  use: ['输入一段文字、一个数字、一条搜索。'],
  avoid: [
    '用 placeholder 代替标签：一输入就看不见了。',
    '日期和时间用 <input type="date">：用 DateField 和 TimeField。',
  ],
  access: ['标签用 <label for> 连到框；提示和错误用 aria-describedby 连上，错误时 aria-invalid="true"。'],
};

export const menu: ComponentDoc = {
  examples: [
    {
      title: '菜单按钮',
      note: '图标、色点、右侧说明、分组标题、分隔线、打勾、不可用和红色的危险项。',
      Demo: Menus,
      code: `<MenuButton
  label="更多操作"
  icon={<Ellipsis />}
  items={[
    { label: '编辑', icon: <Pencil />, onSelect: edit },
    { label: '复制链接', icon: <Copy />, onSelect: copyLink },
    { separator: true },
    { caption: '移到项目' },
    { label: '工作', dot: 'var(--pc-series-1)', checked: true, onSelect: () => move('work') },
    { separator: true },
    { label: '删除', icon: <Trash2 />, danger: true, onSelect: remove },
  ]}
/>
<MenuButton label="显示" items={sortOptions} />`,
    },
    {
      title: '右键菜单',
      note: '在行上点右键（或按菜单键），菜单出现在指针处。',
      Demo: ContextMenu,
      code: `// 菜单项在打开时才生成，所以总是当前的状态
const { onContextMenu, menu } = useContextMenu('任务操作', () => [
  { label: '编辑', icon: <Pencil />, onSelect: edit },
  { label: '加星标', icon: <Star />, onSelect: star },
  { separator: true },
  { label: '删除', icon: <Trash2 />, danger: true, onSelect: remove },
]);

<div onContextMenu={onContextMenu}>…</div>
{menu}`,
    },
  ],
  props: [
    {
      component: 'MenuButton',
      rows: [
        { name: 'label', type: 'string', note: '按钮的名字；没有 icon 时显示为文字按钮。' },
        { name: 'icon', type: 'ReactNode', note: '只有图标的按钮（⋯）。' },
        { name: 'items', type: 'MenuItem[]', note: '动作、{ separator: true } 或 { caption }。' },
        { name: 'align / size', type: "'start' | 'end' / 'm' | 's'", note: '菜单对齐按钮的哪一边。' },
      ],
    },
    {
      component: 'MenuItem（动作）',
      rows: [
        { name: 'label / onSelect', type: 'string / () => void', note: '' },
        { name: 'icon / dot', type: 'ReactNode / string', note: '左侧图标，或颜色点（CSS 颜色值）。' },
        { name: 'detail', type: 'string', note: '右侧灰字（数量、快捷说明）。' },
        { name: 'checked / danger / disabled', type: 'boolean', note: '' },
      ],
    },
  ],
  use: ['一个对象的一组动作：⋯ 更多、右键菜单、排序方式。'],
  avoid: ['选一个值并显示出来：用 Select。', '浏览器自带的右键菜单或 <select>：一律用组件库的菜单。'],
  access: [
    'role="menu"，每行 role="menuitem"（打勾的是 menuitemradio）。',
    '键盘打开时第一项获得焦点；上下键、Home、End、输入首字母移动，Enter 执行，Escape 关闭并回到按钮，Tab 关闭并到按钮的下一项。',
  ],
  markup: '浮层由 React 管理位置和焦点，没有 React 的页面暂时只用 HTML 里的样式类画静态菜单。',
};

export const popover: ComponentDoc = {
  examples: [
    {
      title: '挂在按钮下的毛玻璃面板',
      note: '空间不够时翻到上方，始终离窗口边缘 8 px。Escape、点外面、焦点离开都会关上。',
      Demo: Popovers,
      code: `const trigger = useRef<HTMLButtonElement>(null);
const [open, setOpen] = useState(false);

<Button ref={trigger} aria-expanded={open} onClick={() => setOpen(!open)}>本周进度</Button>
<Popover open={open} anchor={trigger} onClose={() => setOpen(false)} aria-label="本周进度">
  …
</Popover>`,
    },
  ],
  props: [
    {
      component: 'Popover',
      rows: [
        { name: 'open', type: 'boolean', note: '' },
        { name: 'anchor', type: 'RefObject<HTMLElement> | Rect', note: '挂在哪个元素下，或一个点（右键位置）。' },
        { name: 'onClose', type: "(reason: 'escape' | 'outside' | 'blur') => void", note: '' },
        { name: 'align', type: "'start' | 'end'", default: "'start'", note: '' },
      ],
    },
  ],
  use: ['菜单、选择列表、日期面板这类自定义浮层的外框。', '点一下看到的小块说明。'],
  avoid: ['要用户完成一件事（填表、确认）：用 Dialog。', '悬停才出现的提示：触屏上看不到。'],
  access: ['渲染在 <body> 末尾（在对话框里时渲染进对话框），在所有内容之上；关闭后焦点交还调用方。'],
};

export const dialog: ComponentDoc = {
  examples: [
    {
      title: '编辑对话框',
      note: '浏览器自带的 <dialog>：焦点留在里面，背后的页面不可操作。底部是取消和一个主按钮。',
      Demo: Dialogs,
      code: `<Dialog
  open={open}
  title="编辑任务"
  onClose={() => setOpen(false)}
  footer={
    <>
      <Button kind="quiet" onClick={() => setOpen(false)}>取消</Button>
      <Button kind="primary" onClick={save}>保存</Button>
    </>
  }
>
  <TextField label="标题" value={title} onChange={setTitle} data-autofocus />
</Dialog>`,
    },
  ],
  props: [
    {
      component: 'Dialog',
      rows: [
        {
          name: 'open / onClose',
          type: 'boolean / () => void',
          note: 'Escape、✕、点遮罩和浏览器的返回都调用 onClose。',
        },
        { name: 'title', type: 'ReactNode', note: '标题，也是对话框的名字。' },
        { name: 'footer', type: 'ReactNode', note: '右下角的按钮行。' },
        { name: 'size', type: "'m' | 'l'", default: "'m'", note: 'm 宽 560 px，l 宽 820 px。' },
        {
          name: 'buttonsOnly',
          type: 'boolean',
          default: 'false',
          note: '只有底部的按钮能关：没有 ✕，Escape 和点遮罩都不关。里面的东西只显示这一次时用。',
        },
        { name: 'hideClose / variant / role', type: '', note: '确认框用：不显示 ✕、毛玻璃小卡片、alertdialog。' },
      ],
    },
  ],
  use: ['需要用户专心完成的一件事：编辑、新建、设置一组选项。'],
  avoid: ['只问是或否：用 useKit().confirm。', '对话框里再开对话框。', '用 window.alert / confirm / prompt。'],
  access: [
    '打开时焦点到带 data-autofocus 的元素（否则第一个可聚焦元素）；关闭后回到打开它的按钮。',
    'aria-labelledby 指向标题。',
  ],
};

export const confirm: ComponentDoc = {
  examples: [
    {
      title: '确认一个不可撤销的动作',
      note: '一个毛玻璃小卡片：问题写成标题，按钮写动作本身。危险动作的确认按钮是红色。',
      Demo: Confirms,
      code: `const { confirm, toast } = useKit();

const yes = await confirm({
  title: '删除 3 个任务？',
  body: '删除后 30 天内可以在回收站找回。',
  confirmLabel: '删除',
  danger: true,
});
if (yes) remove();`,
    },
  ],
  props: [
    {
      component: 'useKit().confirm(options)',
      rows: [
        { name: 'title', type: 'string', note: '问题本身。' },
        { name: 'body', type: 'ReactNode', note: '后果说明。' },
        { name: 'confirmLabel / cancelLabel', type: 'string', default: "'确定' / '取消'", note: '写动作。' },
        { name: 'danger', type: 'boolean', note: '确认按钮变红。' },
        { name: '返回', type: 'Promise<boolean>', note: '确认为 true，取消、Escape、浏览器的返回为 false。' },
      ],
    },
  ],
  use: ['不能撤销的动作之前问一次。'],
  avoid: ['能撤销的动作：直接做，再给一个带“撤销”的提示。', 'window.confirm：样式和焦点都不受控。'],
  access: ['role="alertdialog"；打开时焦点在确认按钮上，Escape 等于取消。', '需要应用根部包一层 <KitProvider>。'],
};

export const toast: ComponentDoc = {
  examples: [
    {
      title: '结果与撤销',
      note: '屏幕下方居中，5 秒后消失，带动作时 7 秒；最多同时 3 条。',
      Demo: Toasts,
      code: `const { toast } = useKit();

toast({ message: '已完成“写周报”', action: { label: '撤销', onAction: undo } });
toast({ message: '设置已保存', tone: 'ok' });
toast({ message: '同步失败，稍后会自动重试', tone: 'danger' });`,
    },
  ],
  props: [
    {
      component: 'useKit().toast(options)',
      rows: [
        { name: 'message', type: 'string', note: '一句话说清发生了什么。' },
        { name: 'action', type: '{ label, onAction }', note: '一个动作（撤销、重试），点了就关。' },
        { name: 'tone', type: "'ok' | 'info' | 'danger'", note: '左侧色条。' },
        { name: 'duration', type: 'number', default: '5000 / 7000', note: '毫秒；0 表示不自动消失。' },
      ],
    },
  ],
  use: ['动作完成后的回执，尤其是可以撤销的动作。'],
  avoid: ['需要用户处理的错误：写在页面里，提示会消失。', '一次弹好几条：合成一条（“已删除 3 个任务”）。'],
  access: ['提示区 role="status"、aria-live="polite"：读屏会念，但不打断。'],
};
