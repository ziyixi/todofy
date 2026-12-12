/** The foundations of layers and modes: frosted glass, motion, night and touch. */
import { Button, Segmented, Switch, Tag } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { CodeBlock } from '../Example.tsx';
import { token } from '../tokens.ts';

const GLASS_TOKENS = [
  ['--pc-glass', '玻璃的底色（白天 80% 白，夜间 78% 深灰）'],
  ['--pc-glass-blur', '背后内容的模糊和饱和度'],
  ['--pc-glass-edge', '玻璃边缘的一圈亮线'],
  ['--pc-shadow-pop', '浮层的阴影'],
  ['--pc-radius-pop', '浮层的圆角'],
  ['--pc-scrim', '对话框后面的遮罩'],
];

export function Glass() {
  return (
    <>
      <section className="section" aria-label="毛玻璃">
        <h2 className="section-title">什么是玻璃</h2>
        <p className="section-lead">
          浮在页面之上的东西（菜单、选择列表、日期面板、确认框、提示）是毛玻璃：半透明的纸色，背后内容模糊，
          一圈亮边和一层柔和的阴影。页面本身是纸，从不透明。
        </p>
        <div className="glass-stage" role="img" aria-label="一张毛玻璃菜单浮在彩色内容上">
          <div className="glass-stripes" />
          <div className="pc-glass glass-panel">
            <div className="pc-menu-caption">移到项目</div>
            <div className="pc-menu-row">收件箱</div>
            <div className="pc-menu-row" data-active="">
              工作
            </div>
            <div className="pc-menu-row">阅读</div>
            <div className="pc-menu-sep" />
            <div className="pc-menu-row" data-danger="">
              删除
            </div>
          </div>
        </div>
      </section>
      <section className="section" aria-label="玻璃的令牌">
        <h2 className="section-title">令牌</h2>
        <ul className="notes">
          {GLASS_TOKENS.map(([name, use]) => (
            <li key={name}>
              <code>{name}</code>：{use}
            </li>
          ))}
        </ul>
      </section>
      <section className="section" aria-label="浮层的规则">
        <h2 className="section-title">规则</h2>
        <ul className="notes">
          <li>浮层贴着触发它的按钮出现，放不下就翻到上方，离窗口边缘至少 8 px。</li>
          <li>同时只开一个浮层；从浮层里打开的选择列表叠在它上面，关掉时回到上一层。</li>
          <li>Escape、点外面、焦点离开都会关上；关上后焦点回到触发它的按钮。</li>
          <li>不用浏览器自带的下拉框、日期选择、右键菜单和 alert / confirm。</li>
        </ul>
      </section>
    </>
  );
}

export function Motion() {
  const [on, setOn] = useState(false);
  return (
    <>
      <section className="section" aria-label="动效">
        <h2 className="section-title">时长</h2>
        <p className="section-lead">
          两个时长：<code>--pc-motion-fast</code>（{token('motion-fast')}）给悬停、按下、浮层出现；
          <code>--pc-motion</code>（{token('motion')}）给面板展开、位置变化。曲线一律 ease-out。
        </p>
        <div className="motion-demo">
          <div className="motion-track">
            <span className="motion-dot" data-on={on ? '' : undefined} />
          </div>
          <Button size="s" onClick={() => setOn((current) => !current)}>
            {on ? '移回去' : '移过去'}
          </Button>
        </div>
      </section>
      <section className="section" aria-label="动效的规则">
        <h2 className="section-title">规则</h2>
        <ul className="notes">
          <li>动效只说明“从哪来、到哪去”，不做装饰；不弹跳、不闪烁。</li>
          <li>系统设置“减少动态效果”时两个时长都变成 0，加载的三个点也停下。</li>
          <li>拖动时卡片抬起（--pc-shadow-lift），原位置留一个虚线框，放下的目标高亮。</li>
        </ul>
      </section>
    </>
  );
}

function Sample() {
  const [view, setView] = useState<'list' | 'board'>('list');
  const [on, setOn] = useState(true);
  return (
    <div className="mode-sample">
      <div className="mode-row">
        <Button kind="primary" size="s">
          保存
        </Button>
        <Button size="s">取消</Button>
        <Tag tone="warn">明天到期</Tag>
      </div>
      <Segmented
        label="视图"
        size="s"
        options={[
          { value: 'list', label: '列表' },
          { value: 'board', label: '看板' },
        ]}
        value={view}
        onChange={setView}
      />
      <Switch checked={on} onChange={setOn}>
        每天早上发摘要
      </Switch>
    </div>
  );
}

const MODES_CODE = `<!-- 跟随系统的夜间设置：只需在 <html> 上声明 -->
<html lang="zh-CN" data-color-scheme="auto">

<!-- 表格、请求列表这类密集页面：小一号的字和控件 -->
<main data-density="compact">…</main>`;

export function Modes() {
  return (
    <>
      <section className="section" aria-label="三种样子">
        <h2 className="section-title">同一组组件的几种样子</h2>
        <p className="section-lead">
          应用在 &lt;html&gt; 上声明 data-color-scheme=&quot;auto&quot; 才跟随系统切到夜间；颜色全部换成夜间纸的值，
          对比度要求不变。手指点的屏幕自动换成大一号的控件。右上角的开关可以让整个网站切换来对比。
        </p>
        <div className="modes">
          <figure className="mode" data-scheme="day" data-pointer="mouse">
            <Sample />
            <figcaption>白天 · 鼠标</figcaption>
          </figure>
          <figure className="mode" data-scheme="night" data-pointer="mouse">
            <Sample />
            <figcaption>夜间 · 鼠标</figcaption>
          </figure>
          <figure className="mode" data-scheme="day" data-pointer="touch">
            <Sample />
            <figcaption>白天 · 触屏</figcaption>
          </figure>
        </div>
      </section>
      <section className="section" aria-label="怎么声明">
        <h2 className="section-title">怎么声明</h2>
        <CodeBlock code={MODES_CODE} label="声明夜间和紧凑的代码" />
      </section>
    </>
  );
}
