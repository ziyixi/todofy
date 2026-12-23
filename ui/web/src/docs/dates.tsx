/** 日期与时间: the kit's own calendar panel and time field. */
import { Calendar, DateField, TimeField, dayOf, shiftDay } from '@ziyixi/ui-kit';
import { useState } from 'react';
import type { ComponentDoc } from './types.ts';

function Days() {
  const today = dayOf(new Date());
  const [due, setDue] = useState(today);
  const [snooze, setSnooze] = useState('');
  return (
    <div className="demo-form">
      <DateField label="截止日期" showLabel value={due} onChange={setDue} />
      <DateField
        label="搁置到"
        showLabel
        clearable
        placeholder="不搁置"
        min={shiftDay(today, 1)}
        max={shiftDay(today, 30)}
        value={snooze}
        onChange={setSnooze}
      />
    </div>
  );
}

function Month() {
  const [day, setDay] = useState(dayOf(new Date()));
  return <Calendar label="计划日期" value={day} onChange={setDay} />;
}

function Times() {
  const [start, setStart] = useState('09:30');
  const [end, setEnd] = useState('');
  return (
    <div className="demo-form">
      <TimeField label="开始" value={start} onChange={setStart} />
      <TimeField label="结束" value={end} onChange={setEnd} />
    </div>
  );
}

export const dateField: ComponentDoc = {
  examples: [
    {
      title: '日期框',
      note: '按钮像输入框，写出“12月12日 周六”；点开是毛玻璃的月历面板，底部有“今天”，可清空时还有“清除”。',
      Demo: Days,
      layout: 'column',
      code: `<DateField label="截止日期" showLabel value={due} onChange={setDue} />
<DateField
  label="搁置到"
  showLabel
  clearable
  placeholder="不搁置"
  min={shiftDay(today, 1)}
  max={shiftDay(today, 30)}
  value={snooze}
  onChange={setSnooze}
/>`,
    },
    {
      title: '直接放在页面里的月历',
      note: '周日开头；选中的一天实心，今天带圈，范围外的日子变淡、不能选。',
      Demo: Month,
      layout: 'center',
      code: `<Calendar label="计划日期" value={day} onChange={setDay} />`,
    },
  ],
  props: [
    {
      component: 'DateField',
      rows: [
        { name: 'label', type: 'string', note: '这个日期是什么：按钮的名字；showLabel 时也显示在上方。' },
        { name: 'value / onChange', type: 'string / (day: string) => void', note: "YYYY-MM-DD；'' 表示没有日期。" },
        { name: 'min / max', type: 'string', note: '可选的第一天和最后一天（YYYY-MM-DD）。' },
        { name: 'clearable', type: 'boolean', note: "面板里给“清除”，值可以变回 ''。" },
        { name: 'placeholder', type: 'string', default: "'选择日期'", note: '没有日期时显示。' },
        { name: 'showLabel / disabled / firstFocus', type: 'boolean', note: '' },
      ],
    },
    {
      component: 'Calendar',
      rows: [
        { name: 'value / onChange', type: 'string / (day: string) => void', note: '同上。' },
        { name: 'min / max / today', type: 'string', note: 'today 默认是浏览器的今天。' },
        { name: 'label', type: 'string', default: "'选择日期'", note: '月历的名字。' },
      ],
    },
    {
      component: 'dayOf / shiftDay / dayLabel',
      rows: [
        { name: 'dayOf(date)', type: '(Date) => string', note: '浏览器时区里的 YYYY-MM-DD。' },
        { name: 'shiftDay(day, n)', type: '(string, number) => string', note: '前后移 n 天，不受夏令时影响。' },
        { name: 'dayLabel(day)', type: '(string) => string', note: '“12月12日 周六”，不是今年时带年份。' },
      ],
    },
  ],
  use: ['截止日期、计划日期、搁置到哪天、报表的起止日。'],
  avoid: [
    '<input type="date"> 或 "datetime-local"：浏览器的日历和设计语言不一致（规则 UI-KIT 会计数）。',
    '“今天 / 明天 / 本周末”这类几个固定选择：用 Select 或 Segmented，更快。',
    '日期加时间：一个 DateField 加一个 TimeField，不要拼进一个框。',
  ],
  access: [
    '按钮的读屏名字是“标签：日期”；按下或 ↓ 打开面板，焦点落在选中的一天（没有则今天）。',
    '月历是 role="grid"：方向键移一天或一周，Home、End 到本周两端，PageUp、PageDown 换月；Enter 选择，Escape 关闭并回到按钮，Tab 走出面板时到按钮的下一项。',
  ],
};

export const timeField: ComponentDoc = {
  examples: [
    {
      title: '24 小时制的时和分',
      note: '两个小格子，点一下直接输数字：输 1430 就是 14:30；↑ ↓ 加减一格。两格都填好才算一个时间，两格都清空就是没有时间。',
      Demo: Times,
      layout: 'column',
      code: `<TimeField label="开始" value={start} onChange={setStart} />
<TimeField label="结束" value={end} onChange={setEnd} />`,
    },
  ],
  props: [
    {
      component: 'TimeField',
      rows: [
        { name: 'label', type: 'string', note: '框上方的标签，也是名字。' },
        { name: 'value / onChange', type: 'string / (time: string) => void', note: "HH:MM；'' 表示没有时间。" },
        { name: 'disabled', type: 'boolean', note: '' },
      ],
    },
  ],
  use: ['提醒时间、专注开始时间、报表的起止时刻。'],
  avoid: ['<input type="time">：浏览器的时间选择器各不相同（规则 UI-KIT 会计数）。', '时长：用带单位的 TextField。'],
  access: [
    '一组（role="group"）两个文本框，读屏名字是“标签：时”“标签：分”；数字键盘输入，时满两位自动到分，↑ ↓ 调整。',
  ],
};
