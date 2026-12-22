/** The site's pages and their addresses (`#/components/button`): the hash, so the Worker serves one static page. */
import { COMPONENTS, componentById, type ComponentEntry } from './registry.ts';

export const FOUNDATIONS = [
  { id: 'colors', name: '颜色' },
  { id: 'type', name: '文字' },
  { id: 'space', name: '间距与尺寸' },
  { id: 'shape', name: '圆角与阴影' },
  { id: 'glass', name: '毛玻璃与浮层' },
  { id: 'motion', name: '动效' },
  { id: 'modes', name: '鼠标与触屏' },
  { id: 'icons', name: '图标' },
  { id: 'writing', name: '文案' },
  { id: 'charts', name: '图表' },
  { id: 'overviews', name: '总览页' },
  { id: 'records', name: '很多条记录' },
] as const;

export type FoundationId = (typeof FOUNDATIONS)[number]['id'];

export type Route =
  | { page: 'overview' }
  | { page: 'foundation'; id: FoundationId; name: string }
  | { page: 'component'; entry: ComponentEntry }
  | { page: 'missing' };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#\/?/, '');
  if (path === '') return { page: 'overview' };
  const [section, id = ''] = path.split('/');
  if (section === 'foundations') {
    const foundation = FOUNDATIONS.find((item) => item.id === id);
    if (foundation) return { page: 'foundation', id: foundation.id, name: foundation.name };
  }
  if (section === 'components') {
    const entry = componentById(id);
    if (entry) return { page: 'component', entry };
  }
  return { page: 'missing' };
}

export function routeHref(route: Route): string {
  if (route.page === 'foundation') return `#/foundations/${route.id}`;
  if (route.page === 'component') return `#/components/${route.entry.id}`;
  return '#/';
}

export function routeTitle(route: Route): string {
  if (route.page === 'foundation') return route.name;
  if (route.page === 'component') return route.entry.name;
  if (route.page === 'missing') return '找不到这一页';
  return '概览';
}

/** Every page in navigation order: the overview, the foundations, then the components by the registry. */
export function allRoutes(): Route[] {
  return [
    { page: 'overview' },
    ...FOUNDATIONS.map((item): Route => ({ page: 'foundation', id: item.id, name: item.name })),
    ...COMPONENTS.map((entry): Route => ({ page: 'component', entry })),
  ];
}
