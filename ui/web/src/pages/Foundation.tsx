import type { ComponentType } from 'react';
import type { FoundationId } from '../routes.ts';
import { Shape, Space, Type } from './Basics.tsx';
import { Charts, Overviews } from './Charts.tsx';
import { ManyRecords } from './ManyRecords.tsx';
import { Colors } from './Colors.tsx';
import { Icons, Writing } from './Guides.tsx';
import { PageNav } from './PageNav.tsx';
import { Glass, Modes, Motion } from './Surfaces.tsx';

const PAGES: Record<FoundationId, { lead: string; Body: ComponentType }> = {
  colors: {
    lead: '颜色全部是设计令牌（--pc-*），只在令牌包的 tokens.css 里写一次；应用、组件库和 Mac 应用都从这里取。',
    Body: Colors,
  },
  type: { lead: '系统字体，七级字号，一个行高。', Body: Type },
  space: { lead: '4 px 一格的间距，和 Mac 应用同一组控件尺寸。', Body: Space },
  shape: { lead: '圆角随面的大小变化；阴影只给浮起来的东西。', Body: Shape },
  glass: { lead: '浮在页面之上的一切都是毛玻璃，并且由组件库自己画。', Body: Glass },
  motion: { lead: '短、轻、有方向；尊重系统的“减少动态效果”。', Body: Motion },
  modes: { lead: '同一组组件在鼠标和触屏下的样子。', Body: Modes },
  icons: { lead: '一套线条图标，一个意思一个图标。', Body: Icons },
  writing: { lead: '界面上的字和组件一样是设计的一部分。', Body: Writing },
  charts: { lead: '一套图，所有应用共用：同样的坐标、颜色、悬停、点开和键盘操作。', Body: Charts },
  overviews: { lead: '每个应用打开后的第一屏怎么拼。', Body: Overviews },
  records: { lead: '越积越多的记录怎么看，很多个东西怎么换着看。', Body: ManyRecords },
};

/** A foundation page: its lead line and its body. */
export function Foundation({ id, name }: { id: FoundationId; name: string }) {
  const { lead, Body } = PAGES[id];
  return (
    <article className="page">
      <header className="page-head">
        <p className="page-eyebrow">基础</p>
        <h1 className="page-title">{name}</h1>
        <p className="page-lead">{lead}</p>
      </header>
      <Body />
      <PageNav current={`#/foundations/${id}`} />
    </article>
  );
}
