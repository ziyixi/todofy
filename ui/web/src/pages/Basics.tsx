/** The foundations of size: type, space and control sizes, corners and shadows. */
import type { CSSProperties, ReactNode } from 'react';
import { namesWithPrefix, token, tokenValue } from '../tokens.ts';

function Table({ label, head, children }: { label: string; head: string[]; children: ReactNode }) {
  return (
    <div className="scroll-x" role="region" aria-label={label} tabIndex={0}>
      <table className="pc-table tokens">
        <thead>
          <tr>
            {head.map((cell) => (
              <th scope="col" key={cell}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const FONTS = [
  { name: 'font-sans', use: '界面的一切', sample: '今天完成 7 个任务，本周专注 11.5 小时。' },
  { name: 'font-mono', use: '代码、ID、对齐的数字', sample: 'request_id 7f3a · 2026-12-11 09:30' },
  { name: 'font-read', use: '长文阅读（简报、笔记正文）', sample: '风从海上来，带着一点咸味。' },
];

const SIZE_USE: Record<string, string> = {
  'text-2xs': '标签、菜单里的说明',
  'text-xs': '表头、辅助说明、时间',
  'text-s': '控件、列表、正文（应用的默认）',
  'text-m': '页面里的大段正文',
  'text-l': '卡片和区块标题',
  'text-xl': '页面标题',
  'text-num': '关键数字',
};

export function Type() {
  return (
    <>
      <section className="section" aria-label="字体">
        <h2 className="section-title">字体</h2>
        <p className="section-lead">只用系统字体，不加载网络字体。中文先用苹方，再退到思源黑体和雅黑。</p>
        <ul className="fonts">
          {FONTS.map((font) => (
            <li key={font.name} className="font">
              <span className="font-sample" style={{ fontFamily: `var(--pc-${font.name})` }}>
                {font.sample}
              </span>
              <span className="font-meta">
                <code>--pc-{font.name}</code> · {font.use}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="section" aria-label="字号">
        <h2 className="section-title">字号</h2>
        <p className="section-lead">
          七级字号，行高 {token('leading')}。紧凑页面（data-density=&quot;compact&quot;）把 s、m、l 各缩一点。
        </p>
        <Table label="字号令牌" head={['示例', '令牌', '大小', '用在']}>
          {namesWithPrefix('text-').map((name) => (
            <tr key={name}>
              <td>
                <span className="type-sample" style={{ fontSize: `var(--pc-${name})` }}>
                  任务 Aa 123
                </span>
              </td>
              <td>
                <code>--pc-{name}</code>
              </td>
              <td className="mono">{token(name)}</td>
              <td>{SIZE_USE[name] ?? ''}</td>
            </tr>
          ))}
        </Table>
      </section>
    </>
  );
}

const CONTROLS = [
  { name: 'button-h', use: '按钮、分段、图标按钮' },
  { name: 'button-h-s', use: '小号按钮' },
  { name: 'field-h', use: '输入框、选择框' },
  { name: 'row-h', use: '菜单和选择列表的行' },
  { name: 'tag-h', use: '标签' },
  { name: 'control-h', use: '旧控件（迁移中）' },
  { name: 'touch', use: '触屏最小点击区' },
];

export function Space() {
  return (
    <>
      <section className="section" aria-label="间距">
        <h2 className="section-title">间距</h2>
        <p className="section-lead">4 px 为一格。组件内部用 4–12，组件之间 12–24，区块之间 32–48。</p>
        <ul className="spaces">
          {namesWithPrefix('space-').map((name) => (
            <li key={name} className="space">
              <span className="space-bar" style={{ width: `var(--pc-${name})` }} />
              <code>--pc-{name}</code>
              <span className="mono">{token(name)}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="section" aria-label="控件尺寸">
        <h2 className="section-title">控件尺寸</h2>
        <p className="section-lead">
          和 Mac 应用同一组数字。手指点的屏幕（pointer:
          coarse）自动换成触屏的尺寸，颜色不变；分段、圆钮、勾选框这些更小的看起来不变，周围一圈也能点。
        </p>
        <Table label="控件尺寸令牌" head={['令牌', '鼠标', '触屏', '用在']}>
          {CONTROLS.map((control) => (
            <tr key={control.name}>
              <td>
                <code>--pc-{control.name}</code>
              </td>
              <td className="mono">{token(control.name) ?? '—'}</td>
              <td className="mono">{token(control.name, 'touch') ?? token(control.name) ?? '—'}</td>
              <td>{control.use}</td>
            </tr>
          ))}
        </Table>
      </section>
      <section className="section" aria-label="页面宽度">
        <h2 className="section-title">页面宽度</h2>
        <p className="section-lead">
          阅读类页面最宽 <code>--pc-content-narrow</code>（{token('content-narrow')}），工作台类最宽{' '}
          <code>--pc-content</code>（{token('content')}）。手机上两侧各留 16 px。
        </p>
      </section>
    </>
  );
}

const RADII = [
  { name: 'radius-xs', use: '标签里的小元素、色点框' },
  { name: 'radius-s', use: '小号控件' },
  { name: 'radius-m', use: '按钮、输入框' },
  { name: 'radius-l', use: '卡片' },
  { name: 'radius-pop', use: '浮层（菜单、对话框）' },
];

const SHADOWS = [
  { name: 'shadow-raised', use: '分段里浮起的药丸、开关圆钮' },
  { name: 'shadow-lift', use: '拖动中的卡片' },
  { name: 'shadow-pop', use: '毛玻璃浮层' },
  { name: 'shadow-overlay', use: '旧浮层（迁移中）' },
];

function box(property: 'borderRadius' | 'boxShadow', name: string): CSSProperties {
  return { [property]: `var(--pc-${name})` };
}

export function Shape() {
  return (
    <>
      <section className="section" aria-label="圆角">
        <h2 className="section-title">圆角</h2>
        <p className="section-lead">越大的面圆角越大；同一层的东西用同一个圆角。</p>
        <ul className="shapes">
          {RADII.map((radius) => (
            <li key={radius.name} className="shape">
              <span className="shape-box" style={box('borderRadius', radius.name)} />
              <code>--pc-{radius.name}</code>
              <span className="mono">{tokenValue(radius.name)}</span>
              <span className="shape-use">{radius.use}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="section" aria-label="阴影">
        <h2 className="section-title">阴影</h2>
        <p className="section-lead">页面上的东西用线分隔，不加阴影。只有浮在页面之上或被拿起来的东西才有阴影。</p>
        <ul className="shapes">
          {SHADOWS.map((shadow) => (
            <li key={shadow.name} className="shape">
              <span className="shape-box" data-shadow="" style={box('boxShadow', shadow.name)} />
              <code>--pc-{shadow.name}</code>
              <span className="shape-use">{shadow.use}</span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
