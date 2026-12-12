/** The foundations of content: icons and wording. */
import { KitIcon, type KitIconName } from '@ziyixi/ui-kit';
import { CodeBlock } from '../Example.tsx';

const KIT_ICONS: KitIconName[] = [
  'check',
  'done',
  'close',
  'chevronDown',
  'chevronLeft',
  'chevronRight',
  'search',
  'alert',
  'info',
];

const ICON_CODE = `import { Plus } from 'lucide-react';

<Button icon={<Plus />}>新任务</Button>            // 控件里 14 px，由组件库定尺寸
<IconButton label="刷新" icon={<RefreshCw />} />   // 只有图标时必须有名字`;

export function Icons() {
  return (
    <>
      <section className="section" aria-label="图标">
        <h2 className="section-title">图标</h2>
        <p className="section-lead">
          图标一律用 lucide（线条 2 px，和 Mac 的 SF Symbols 粗细相近），打包进应用，不从网络加载，不用图标字体和
          emoji。组件里的图标由组件库定成 14 px，颜色跟着文字走。
        </p>
        <CodeBlock code={ICON_CODE} label="图标的用法" />
      </section>
      <section className="section" aria-label="组件库自带的图标">
        <h2 className="section-title">组件库自带的图标</h2>
        <p className="section-lead">组件自己要用的几个（勾、关闭、箭头、搜索、提示），不需要应用另外引入。</p>
        <ul className="icons">
          {KIT_ICONS.map((name) => (
            <li key={name} className="icon">
              <KitIcon name={name} />
              <code>{name}</code>
            </li>
          ))}
        </ul>
      </section>
      <section className="section" aria-label="图标的规则">
        <h2 className="section-title">规则</h2>
        <ul className="notes">
          <li>一个意思一个图标，全站一致：删除永远是垃圾桶，更多永远是 ⋯。</li>
          <li>状态不只靠图标：图标旁边写字。</li>
          <li>只有图标的按钮必须有名字（IconButton 的 label），读屏和悬停提示都用它。</li>
        </ul>
      </section>
    </>
  );
}

const RULES = [
  {
    title: '按钮写动作',
    good: '删除 3 个任务',
    bad: '确定',
    why: '看按钮就知道会发生什么。',
  },
  {
    title: '状态写成字',
    good: '已逾期 2 天',
    bad: '一个红点',
    why: '颜色只是加强，色弱和读屏都要能懂。',
  },
  {
    title: '错误说怎么办',
    good: '请输入整数分钟',
    bad: '输入无效',
    why: '说哪里不对、怎么改。',
  },
  {
    title: '数字带单位',
    good: '11.5 小时',
    bad: '11.5',
    why: '数字和单位之间空一格。',
  },
  {
    title: '时间说人话',
    good: '3 分钟前',
    bad: '2026-12-11T09:30:00Z',
    why: '近的时间用相对说法，远的写日期；不给用户看时区代码。',
  },
  {
    title: '平静地说',
    good: '同步失败，稍后会自动重试',
    bad: '出错了！！！',
    why: '不用感叹号，不吓人，说清接下来会怎样。',
  },
];

export function Writing() {
  return (
    <section className="section" aria-label="文案的规则">
      <h2 className="section-title">规则</h2>
      <p className="section-lead">界面用简体中文，短句，主语是用户要做的事。</p>
      <ul className="writing">
        {RULES.map((rule) => (
          <li key={rule.title} className="writing-rule">
            <h3 className="writing-title">{rule.title}</h3>
            <p className="writing-pair">
              <span className="writing-good">
                <KitIcon name="check" /> {rule.good}
              </span>
              <span className="writing-bad">
                <KitIcon name="close" /> {rule.bad}
              </span>
            </p>
            <p className="writing-why">{rule.why}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
