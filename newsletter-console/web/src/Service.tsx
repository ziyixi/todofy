import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Dependency } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import {
  EDITION_DELIVERY,
  UNKNOWN_CATEGORIES,
  deliveryState,
  dependency,
  dependencyState,
  drainState,
  issueDate,
  short,
  time,
  type Word,
} from './format.ts';
import { Mark } from './Mark.tsx';

/** The worker's health in a word: healthy, failing, or unknown when the service has not said. */
function workerWord(healthy: boolean | undefined): Word {
  if (healthy === true) return { label: '健康', tone: 'ok' };
  if (healthy === false) return { label: '异常', tone: 'bad' };
  return { label: '未知', tone: 'unknown' };
}

/** The engine itself, on the run pages: its worker, the release gate, the last delivery and what waits. */
export function ServiceCard({ overview }: { overview: Overview }) {
  const { service, latest_delivery: delivery } = overview;
  const unknown = Object.entries(service?.unknown_category_counts ?? {}).filter(([, n]) => n > 0);
  const worker = workerWord(service?.worker_healthy);
  return (
    <section className="card service" aria-labelledby="service-title">
      <h2 id="service-title">服务状态</h2>
      <ul className="rows">
        <li>
          <span>后台进程</span>
          <Mark word={worker} />
        </li>
        <li>
          <span>发布入口</span>
          <Mark word={drainState(service?.drain_state)} />
        </li>
        {/* Fleet's and Home's latest delivery: the newest settled real one, whichever issue it belongs to. */}
        <li>
          <span>最近投递记录</span>
          <Mark
            word={
              delivery ? deliveryState(delivery.delivery?.state, EDITION_DELIVERY) : { label: '尚无投递', tone: 'none' }
            }
          />
          {delivery ? (
            <span className="row-note">
              {issueDate(delivery.issue_date)}一期 · 更新于 {time(delivery.delivery?.update_time, true)}
            </span>
          ) : null}
        </li>
        <li>
          <span>引擎版本</span>
          <code>{short(overview.engine_revision)}</code>
        </li>
        <li>
          <span>内容配置</span>
          <code>{short(overview.config?.active_revision)}</code>
        </li>
      </ul>
      <dl className="counts">
        <div>
          <dt>排队</dt>
          <dd>{service?.queued_count ?? 0}</dd>
        </div>
        <div>
          <dt>进行中</dt>
          <dd>{service?.inflight_count ?? 0}</dd>
        </div>
        <div>
          <dt>未确认完成记录</dt>
          <dd className={service?.unknown_count ? 'has-unknown' : undefined}>{service?.unknown_count ?? 0}</dd>
        </div>
      </dl>
      {unknown.length > 0 ? (
        <p className="muted small">
          {unknown.map(([kind, n]) => `${UNKNOWN_CATEGORIES[kind] ?? kind} ${String(n)}`).join(' · ')}；先核对，再处理。
        </p>
      ) : null}
      <p className="muted small">与服务器读取同一份记录；发布冻结时只读查询照常可用。</p>
    </section>
  );
}

/** The external interfaces and how their calls went. */
export function Dependencies({
  dependencies,
  title,
  note,
  wide = false,
}: {
  dependencies: readonly Dependency[];
  title: string;
  note: string;
  wide?: boolean;
}) {
  return (
    <section className={`card deps${wide ? ' wide' : ''}`} aria-labelledby="deps-title">
      <header className="card-head">
        <h2 id="deps-title">{title}</h2>
        <p className="muted">{note}</p>
      </header>
      <ul className="dep-rows">
        {dependencies.map((item) => {
          const named = dependency(item.kind);
          const facts = [
            item.call_count ? `${String(item.call_count)} 次` : null,
            item.failed_count ? `失败 ${String(item.failed_count)}` : null,
            item.last_call_time ? `最近 ${time(item.last_call_time)}` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <li key={item.kind}>
              <div className="dep-name">
                <strong>{named.name}</strong>
                <span className="muted small">{named.note}</span>
              </div>
              <div className="dep-state">
                <Mark word={dependencyState(item.state, item.call_count)} />
                <span className="muted small">
                  {facts}
                  {item.error_code ? (
                    <>
                      {' '}
                      · <code>{item.error_code}</code>
                    </>
                  ) : null}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
