/** 证据: what an item's error is about, in numbers, times and names; what has no Chinese name is folded away. */
import type { OpsItem } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { canaryCodeLabel, counterInfo, counterValue, isKnownCounter } from '../lib/labels';
import { failedJobs, namedMetrics } from '../lib/ops-labels';
import { nameOf, type Reg } from '../lib/registry';
import { signalName } from '../lib/signals';
import { Card, Fact, Facts, More, RawCounts, Time } from './ui';

/** The evidence times with a Chinese name (items/project.ts: a condition's `since`, `joined`, `last_failure`, `recovered`). */
const TIME_LABELS: Readonly<Record<string, string>> = {
  since: '开始于',
  joined: '新任务失败于',
  last_failure: '最近一次失败开始于',
  recovered: '恢复于',
};

export function ItemEvidence({ item, reg, now }: { item: OpsItem; reg: Reg; now: Date }) {
  const { codes, metrics, times, ids } = item.evidence;
  // canary_skipped's reason is its metric's key (contracts/ops-v1 README "Daily canary": {"no_endpoint": 1}).
  const skipped = item.code === 'canary_skipped' ? Object.keys(metrics) : [];
  // A reason the same as the signal itself says nothing more.
  const reasons = [
    ...codes.filter((code) => code !== item.code).map((code) => signalName(reg, item.app, code)),
    ...skipped.map(canaryCodeLabel),
  ];
  // A metric, time or id without a Chinese name is never a row of its own: its key and value go under 原始计数.
  const jobs = failedJobs(item.code, metrics);
  const spoken = namedMetrics(item.code, metrics, (app) => nameOf(reg, app));
  const named = new Set([...skipped, ...[...jobs, ...spoken].map((row) => row.metric)]);
  const metricRows = Object.entries(metrics).filter(([name]) => !named.has(name));
  const raw = metricRows.filter(([name]) => !isKnownCounter(name));
  const rawTimes = Object.entries(times).filter(([name]) => !Object.hasOwn(TIME_LABELS, name));
  const rawIds = Object.entries(ids).filter(([name]) => !isKnownCounter(name));
  return (
    <Card id="evidence" title="证据" level={2}>
      <Facts>
        {item.object !== '' ? (
          <Fact label="对象">
            <code>{item.object}</code>
          </Fact>
        ) : null}
        <Fact label="最早出现">
          <Time iso={item.first_seen} now={now} />
        </Fact>
        <Fact label="最近看到">
          <Time iso={item.last_seen} now={now} />
        </Fact>
        {reasons.length > 0 ? <Fact label="观察到的原因">{reasons.join('、')}</Fact> : null}
        {jobs.map((job) => (
          <Fact key={`j-${job.metric}`} label="失败的任务">
            <code>{job.name}</code>
            {job.why === null ? null : `：${job.why}`}
          </Fact>
        ))}
        {spoken.map((row) => (
          <Fact key={`n-${row.metric}`} label={row.label}>
            {row.value}
          </Fact>
        ))}
        {metricRows
          .filter(([name]) => isKnownCounter(name))
          .map(([name, value]) => (
            <Fact key={`m-${name}`} label={counterInfo(name).label}>
              {counterValue(name, value)}
            </Fact>
          ))}
        {Object.entries(times)
          .filter(([name]) => Object.hasOwn(TIME_LABELS, name))
          .map(([name, value]) => (
            <Fact key={`t-${name}`} label={TIME_LABELS[name]}>
              <Time iso={value} now={now} relative={false} />
            </Fact>
          ))}
        {Object.entries(ids)
          .filter(([name]) => isKnownCounter(name))
          .map(([name, value]) => (
            <Fact key={`i-${name}`} label={counterInfo(name).label}>
              <code>{value}</code>
            </Fact>
          ))}
        {item.shelved_until !== null ? (
          <Fact label="放到">
            <Time iso={item.shelved_until} now={now} />
          </Fact>
        ) : null}
        {item.harmless_until !== null ? (
          <Fact label="这天之前不再提">
            <Time iso={item.harmless_until} now={now} />
          </Fact>
        ) : null}
      </Facts>
      <RawCounts entries={raw} />
      {rawTimes.length + rawIds.length > 0 ? (
        <More summary={`其他原始记录（${String(rawTimes.length + rawIds.length)} 项）`}>
          <Facts>
            {rawTimes.map(([name, value]) => (
              <Fact key={`rt-${name}`} label={<code>{name}</code>}>
                <Time iso={value} now={now} relative={false} />
              </Fact>
            ))}
            {rawIds.map(([name, value]) => (
              <Fact key={`ri-${name}`} label={<code>{name}</code>}>
                <code>{value}</code>
              </Fact>
            ))}
          </Facts>
        </More>
      ) : null}
    </Card>
  );
}
