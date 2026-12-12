import { Stat } from '@ziyixi/ui-kit';
import { CodeBlock } from '../Example.tsx';
import { COMPONENTS, GROUPS } from '../registry.ts';
import { FOUNDATIONS } from '../routes.ts';
import { PageNav } from './PageNav.tsx';

const PRINCIPLES = [
  { title: '暖纸墨蓝', body: '暖色纸面做底，白色卡片，墨色文字。颜色只来自设计令牌，应用里不写颜色值。' },
  { title: '一个强调色', body: '墨蓝只表示“可以点”和“主要动作”。一屏最多一个实心主按钮。' },
  { title: '状态是形状加文字', body: '成功、警告、出错都写成字，颜色和形状只是加强，不靠颜色单独表达。' },
  { title: '浮起来的才是玻璃', body: '菜单、选择列表、对话框、提示是毛玻璃；页面本身是纸，不加阴影，不套盒子。' },
  { title: '不用浏览器自带控件', body: '下拉框、日期、确认框、右键菜单都由组件库自己画，网页和 Mac 看起来一样。' },
  { title: '同一套数字', body: '按钮 30 px、输入框 32 px、圆角 8 px……网页和 Mac 应用用同一组数字，触屏自动放大。' },
];

const QUICK_START = `// 应用入口
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-kit/kit.css';
import { KitProvider } from '@ziyixi/ui-kit';

createRoot(root).render(
  <KitProvider>
    <App />
  </KitProvider>,
);

// 任何组件
import { Button, Select, useKit } from '@ziyixi/ui-kit';`;

/** The front page: what the design language is, how to start, and every component at a glance. */
export function Overview() {
  const withMac = COMPONENTS.filter((entry) => entry.mac.length > 0).length;
  return (
    <article className="page">
      <header className="page-head">
        <p className="page-eyebrow">Personal Cloud 设计语言</p>
        <h1 className="page-title">组件库</h1>
        <p className="page-lead">
          所有界面共用的一套设计令牌和组件：网页、手机上的网页和 Mac 应用画同一个按钮、同一个菜单、同一个对话框。
          每个组件在这里有一页：现场可点的示例、React 和 HTML 代码、什么时候用、键盘怎么操作。
        </p>
        <div className="overview-stats">
          <Stat label="组件" value={COMPONENTS.length} sub={`${GROUPS.length} 组`} />
          <Stat label="Mac 已有对应" value={withMac} sub={`共 ${COMPONENTS.length} 个`} />
          <Stat label="基础" value={FOUNDATIONS.length} sub="颜色、文字、间距……" />
        </div>
      </header>

      <section className="section" aria-labelledby="principles-title">
        <h2 className="section-title" id="principles-title">
          原则
        </h2>
        <ul className="principles">
          {PRINCIPLES.map((item) => (
            <li className="principle" key={item.title}>
              <h3 className="principle-title">{item.title}</h3>
              <p>{item.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="section" aria-labelledby="start-title">
        <h2 className="section-title" id="start-title">
          开始用
        </h2>
        <p className="section-lead">
          在应用的 package.json 里加 <code>&quot;@ziyixi/ui-kit&quot;: &quot;workspace:*&quot;</code>
          ，入口引入两份样式， 根部包一层 <code>KitProvider</code>（确认框和提示用它）。没有 React
          的页面直接写同样的样式类。
        </p>
        <CodeBlock code={QUICK_START} label="开始用的代码" />
      </section>

      {GROUPS.map((group) => (
        <section className="section" key={group} aria-labelledby={`group-${group}`}>
          <h2 className="section-title" id={`group-${group}`}>
            {group}
          </h2>
          <ul className="tiles">
            {COMPONENTS.filter((entry) => entry.group === group).map((entry) => (
              <li key={entry.id}>
                <a className="tile" href={`#/components/${entry.id}`}>
                  <span className="tile-name">{entry.name}</span>
                  <span className="tile-summary">{entry.summary}</span>
                  <span className="tile-meta">
                    <code>{entry.react[0] ?? entry.css[0]}</code>
                    {entry.mac.length > 0 ? <span className="tile-mac">Mac</span> : null}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <PageNav current="#/" />
    </article>
  );
}
