import { useEffect, useMemo, useRef } from 'react';
import { systemMap } from '@ziyixi/ui-charts';
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import type { ServerData } from './details/shared.tsx';
import { MAP_HASH } from './links.ts';
import { serverMap } from './map.ts';

/** The inside of the server under the first screen; 总览's 服务器 comes here (`#/map`). */
export function ServerMap({ data }: { data: ServerData }) {
  const { view, report, apps, values, grid, runs, now, open } = data;
  const here = useRef<HTMLDivElement>(null);
  const arrived = useRef(window.location.hash !== MAP_HASH);
  const drawing = useMemo(
    () =>
      systemMap(
        serverMap({
          report,
          apps,
          values,
          grid,
          runs,
          releases: view.releases,
          fresh: view.freshness === 'fresh',
          now,
          open,
        }),
      ),
    [view, report, apps, values, grid, runs, now, open],
  );
  // Once the charts above have their height, or the map would slide away under them.
  useEffect(() => {
    if (arrived.current || grid === null) return;
    arrived.current = true;
    here.current?.scrollIntoView({ block: 'center' });
  }, [grid]);
  return (
    <Panel title="服务器里面现在怎么转" note="最近 24 小时。线越粗、点越密，经过的越多；没人计数的线不动；断了的变红">
      <div ref={here}>
        <Chart drawing={drawing} />
      </div>
    </Panel>
  );
}
