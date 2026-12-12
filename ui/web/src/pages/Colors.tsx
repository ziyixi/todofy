import { TONES } from '@ziyixi/ui-tokens';
import type { CSSProperties } from 'react';
import { dayValue, nightValue, ratio } from '../tokens.ts';

interface ColorGroup {
  title: string;
  note: string;
  names: string[];
  /** The group holds word or mark colours: a contrast column. */
  text?: boolean;
}

const HUE_NAMES = ['blue', 'green', 'teal', 'rose', 'violet', 'slate', 'amber'];

/** Colours that write words (4.5 : 1 on the ground) or draw a status mark (3 : 1): their contrast is shown. */
function measured(name: string): boolean {
  return ['fg', 'fg-2', 'muted', 'subtle', 'accent', 'accent-fg', ...TONES].includes(name) || name.endsWith('-mark');
}

const GROUPS: ColorGroup[] = [
  {
    title: '底色',
    note: '页面是暖纸（bg），卡片是白纸（surface），表头、选中行这类次一级的面用 surface-2。',
    names: ['bg', 'surface', 'surface-2', 'hover'],
  },
  {
    title: '文字',
    note: '每种文字色在三种底色上都至少 4.5 : 1（令牌包的测试会量）。subtle 是最浅的文字，tick 只给图形用。',
    names: ['fg', 'fg-2', 'muted', 'subtle'],
    text: true,
  },
  {
    title: '线',
    note: '用线分隔，不用阴影。line 最浅（行之间），border 是控件和卡片的边，separator 是毛玻璃上的分隔。',
    names: ['line', 'border', 'border-strong', 'track', 'tick', 'separator'],
  },
  {
    title: '强调色',
    note: '只有一个强调色：可以点的东西、主要动作、焦点。',
    names: ['accent', 'accent-fg', 'accent-bg', 'accent-soft', 'on-accent', 'focus'],
    text: true,
  },
  ...TONES.map((tone): ColorGroup => ({
    title: { ok: '状态 · 成功', warn: '状态 · 警告', danger: '状态 · 出错', info: '状态 · 提示' }[tone],
    note: '文字色、图形色（形状旁）、进度条、浅底和边框各一个。',
    names: [tone, `${tone}-mark`, `${tone}-bar`, `${tone}-bg`, `${tone}-border`],
    text: true,
  })),
  {
    title: '浮层',
    note: '毛玻璃、玻璃的亮边、对话框后面的遮罩、开关的圆钮。',
    names: ['glass', 'glass-edge', 'scrim', 'backdrop', 'knob'],
  },
  {
    title: '图表',
    note: '系列色按顺序用；涨跌只用 gain / loss，不和状态色混。',
    names: [
      'series-1',
      'series-2',
      'series-3',
      'series-4',
      'series-5',
      'series-6',
      'series-7',
      'series-8',
      'gain',
      'loss',
    ],
  },
];

function swatch(name: string): CSSProperties {
  return { background: `var(--pc-${name})` };
}

function Contrast({ name }: { name: string }) {
  const day = ratio(dayValue(name), dayValue('bg'));
  const night = ratio(nightValue(name), nightValue('bg'));
  if (day === null && night === null) return <>—</>;
  const show = (value: number | null) => (value === null ? '—' : `${value.toFixed(1)} : 1`);
  return (
    <>
      {show(day)} / {show(night)}
    </>
  );
}

function Group({ group }: { group: ColorGroup }) {
  return (
    <section className="section" aria-label={group.title}>
      <h2 className="section-title">{group.title}</h2>
      <p className="section-lead">{group.note}</p>
      <div className="scroll-x" role="region" aria-label={`${group.title}的令牌`} tabIndex={0}>
        <table className="pc-table tokens">
          <thead>
            <tr>
              <th scope="col">颜色</th>
              <th scope="col">令牌</th>
              <th scope="col">白天</th>
              <th scope="col">夜间</th>
              {group.text === true ? <th scope="col">对比（白天 / 夜间）</th> : null}
            </tr>
          </thead>
          <tbody>
            {group.names.map((name) => (
              <tr key={name}>
                <td>
                  <span className="swatch" style={swatch(name)} />
                </td>
                <td>
                  <code>--pc-{name}</code>
                </td>
                <td className="mono">{dayValue(name) ?? '—'}</td>
                <td className="mono">{nightValue(name) ?? '—'}</td>
                {group.text === true ? (
                  <td className="mono">{measured(name) ? <Contrast name={name} /> : '—'}</td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Hues() {
  return (
    <section className="section" aria-label="应用色">
      <h2 className="section-title">应用色</h2>
      <p className="section-lead">
        每个应用一个识别色，只用在应用图标的小方块上（app.toml 的 accent）。界面里别的地方不用。
      </p>
      <ul className="hues">
        {HUE_NAMES.map((hue) => (
          <li key={hue} className="hue">
            <span
              className="hue-chip"
              style={{ background: `var(--pc-hue-${hue}-bg)`, color: `var(--pc-hue-${hue}-fg)` }}
            >
              Aa
            </span>
            <code>{hue}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Every colour token with its day and night value, and the contrast of the word colours. */
export function Colors() {
  return (
    <>
      {GROUPS.map((group) => (
        <Group key={group.title} group={group} />
      ))}
      <Hues />
    </>
  );
}
