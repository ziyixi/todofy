import { KitIcon } from '@ziyixi/ui-kit';
import { allRoutes, routeHref, routeTitle } from '../routes.ts';

/** The previous and next page in navigation order, at the bottom of every page. */
export function PageNav({ current }: { current: string }) {
  const routes = allRoutes();
  const index = routes.findIndex((route) => routeHref(route) === current);
  const previous = index > 0 ? routes[index - 1] : undefined;
  const next = index >= 0 ? routes[index + 1] : undefined;
  return (
    <nav className="page-nav" aria-label="上一页和下一页">
      {previous === undefined ? (
        <span />
      ) : (
        <a className="page-nav-link" href={routeHref(previous)}>
          <span className="page-nav-hint">
            <KitIcon name="chevronLeft" /> 上一页
          </span>
          <span className="page-nav-title">{routeTitle(previous)}</span>
        </a>
      )}
      {next === undefined ? (
        <span />
      ) : (
        <a className="page-nav-link" data-side="next" href={routeHref(next)}>
          <span className="page-nav-hint">
            下一页 <KitIcon name="chevronRight" />
          </span>
          <span className="page-nav-title">{routeTitle(next)}</span>
        </a>
      )}
    </nav>
  );
}
