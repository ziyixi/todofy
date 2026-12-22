import { Detail } from '@ziyixi/ui-charts/react';
import { time } from '../format.ts';
import type { MetricKind, Opened } from '../links.ts';
import { appTitle, partTitle } from '../names.ts';
import { partsOf } from '../server.ts';
import { AppDetail, ServicesDetail } from './AppDetail.tsx';
import { JobDetail } from './JobDetail.tsx';
import { MetricDetail, MomentDetail } from './LoadDetails.tsx';
import type { ServerData } from './shared.tsx';
import { HostDetail, JobsDetail, ReleasesDetail, TunnelDetail } from './SystemDetails.tsx';

const METRICS: Readonly<Record<MetricKind, string>> = { cpu: 'CPU', memory: '内存', network: '网络', disk: '磁盘' };

function titleOf(data: ServerData, opened: Opened): string {
  switch (opened.kind) {
    case 'host':
      return '主机';
    case 'services':
      return 'k3s 和服务';
    case 'tunnel':
      return '隧道';
    case 'jobs':
      return '定时任务';
    case 'backups':
      return '备份和恢复演练';
    case 'releases':
      return '发布';
    case 'app':
      return appTitle(opened.key);
    case 'job': {
      const app = data.apps.find((each) => partsOf(each).includes(opened.key));
      return app === undefined ? opened.key : `${app.name} · ${partTitle(opened.key, app.id)}`;
    }
    case 'metric':
      return METRICS[opened.metric];
    case 'moment':
      return time(new Date(opened.at).toISOString());
  }
}

function Content({ data, opened }: { data: ServerData; opened: Opened }) {
  switch (opened.kind) {
    case 'host':
      return <HostDetail data={data} />;
    case 'services':
      return <ServicesDetail data={data} />;
    case 'tunnel':
      return <TunnelDetail data={data} />;
    case 'jobs':
      return <JobsDetail data={data} only="all" />;
    case 'backups':
      return <JobsDetail data={data} only="copies" />;
    case 'releases':
      return <ReleasesDetail data={data} />;
    case 'app':
      return <AppDetail data={data} id={opened.key} />;
    case 'job':
      return <JobDetail key={opened.key} data={data} job={opened.key} />;
    case 'metric':
      return <MetricDetail data={data} metric={opened.metric} />;
    case 'moment':
      return <MomentDetail data={data} at={opened.at} />;
  }
}

/** The one window over the page: a pick inside it changes what it shows, and never opens a second. */
export function DetailWindow({ data, opened, close }: { data: ServerData; opened: Opened; close: () => void }) {
  return (
    <Detail title={titleOf(data, opened)} onClose={close}>
      <Content data={data} opened={opened} />
    </Detail>
  );
}
