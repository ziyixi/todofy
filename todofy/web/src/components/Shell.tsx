import { Gauge, HeartPulse, Settings, TriangleAlert } from 'lucide-react';
import { SuiteBar } from '@ziyixi/ui-shell/react';
import type { ComponentType } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useOverview } from '../api/queries';
import { StatusBanner } from './StatusBanner';

interface NavItem {
  to: string;
  label: string;
  Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  description?: string;
}

/** The pages 更多 lists. */
export const MORE_ITEMS: NavItem[] = [
  { to: '/budget', label: '预算', Icon: Gauge, description: '模型 token 与外部请求' },
  { to: '/status', label: '健康', Icon: HeartPulse, description: '部署版本、运行开关与进行中的事件' },
  { to: '/setup', label: '设置', Icon: Settings, description: 'Mail Hero 接入、密钥状态与 Access' },
];

function OverviewFailure({ error }: { error: unknown }) {
  const failure = error instanceof ApiError ? error : null;
  return (
    <div className="status-banner" role="status">
      <p className="notice tone-warn">
        <TriangleAlert size={18} aria-hidden="true" />
        <span>
          <strong>无法取得运行状态</strong>
          {failure ? (
            <>
              错误码 <code>{failure.reason}</code>
              {failure.requestId ? (
                <>
                  ，请求 ID <code>{failure.requestId}</code>
                </>
              ) : null}
            </>
          ) : null}
        </span>
      </p>
    </div>
  );
}

export function Shell() {
  const overview = useOverview();
  const { pathname } = useLocation();
  const navigate = useNavigate();

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>
      <SuiteBar app="todofy" route={pathname} go={(path) => void navigate(path)} />
      <div className="main-column">
        {overview.isError && !overview.data ? (
          <OverviewFailure error={overview.error} />
        ) : (
          <StatusBanner overview={overview.data} />
        )}
        <main id="main" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
