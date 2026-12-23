import { DateField, Select, TextField, TimeField, dayOf, shiftDay } from '@ziyixi/ui-kit';
import { useState, type FormEvent } from 'react';
import {
  FIRST_LINE,
  HISTORY_LINES,
  WINDOW_MAX_DAYS,
  WINDOWS_OPEN_MAX,
  type QuotaResource,
  type UsageWindow,
} from '../../../worker/src/api-types.ts';
import { ApiError, api, newRequestId, type UsageWindowAsk } from '../api/client';
import { useOpsWrite } from '../api/queries';
import { formatQuantity, formatTime } from '../lib/format';
import { QUOTA, QUOTA_UNIT, WINDOW_VIA } from '../lib/labels';
import { Modal } from './Modal';
import { Button, More, Notice, Pill } from './ui';

/** The lines a window can be about, or every line at once. */
const LINE_OPTIONS: { value: QuotaResource | 'all'; label: string }[] = [
  ...HISTORY_LINES.map((id) => ({ value: id, label: QUOTA[id] })),
  { value: 'all', label: '全部额度' },
];
const HOUR_MS = 3_600_000;

function amount(line: QuotaResource, value: number): string {
  return formatQuantity(value, QUOTA_UNIT[line]);
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message;
  return '操作失败，请稍后重试';
}

/** A window's state: informational at every stage (an expected window is not a problem), never a warning. */
function windowState(window: UsageWindow, now: Date): { tone: 'info' | 'neutral'; label: string } {
  if (!window.open) return { tone: 'neutral', label: '已结束' };
  return new Date(window.starts_at) > now ? { tone: 'neutral', label: '未开始' } : { tone: 'info', label: '进行中' };
}

/** What ending an open window does: one that has not begun is deleted. The card and its dialog say the same word. */
const endWord = (window: UsageWindow, now: Date): '删除' | '现在结束' =>
  windowState(window, now).label === '未开始' ? '删除' : '现在结束';

/**
 * 预期用量窗口 (docs/design.md §20): the stretches of usage expected to be high, and the form that adds one. Its form
 * keeps what was typed while the page reads again and while another part of 明细 is shown.
 */
export function UsageWindows({ windows, now }: { windows: readonly UsageWindow[]; now: Date }) {
  const end = useOpsWrite((name: string) => api.endUsageWindow(name, newRequestId()));
  const [ending, setEnding] = useState<UsageWindow | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  function confirm() {
    if (ending === null) return;
    end.mutate(ending.name, {
      onSuccess: (answer) =>
        setMessage({ ok: true, text: answer.window === null ? '已删除这个还没开始的窗口。' : '窗口已结束。' }),
      onError: (error) => setMessage({ ok: false, text: `操作失败：${errorText(error)}` }),
      onSettled: () => setEnding(null),
    });
  }
  return (
    <section className="cf-section" aria-labelledby="windows-title">
      <h3 id="windows-title">预期用量窗口</h3>
      <p className="small muted">预期的高用量（例如一次 backfill）：窗口内不按异常生成事项。</p>
      <More>
        <p className="small muted">
          登记一段预期的高用量（例如一次 backfill）：窗口覆盖的日子不再按异常生成事项，耗尽预测扣除它的预计增量；Home
          不会因此启停或取消任何工作。最多 {WINDOWS_OPEN_MAX} 个未结束的窗口，每个最长 {WINDOW_MAX_DAYS} 天；运维 agent
          和助理登记的窗口针对一项或全部额度，不填预计增量。
        </p>
      </More>
      {windows.length === 0 ? (
        <p className="empty">还没有窗口。</p>
      ) : (
        <ul className="grid">
          {windows.map((window) => {
            const state = windowState(window, now);
            return (
              <li key={window.name} className="card card-compact">
                <div className="card-head">
                  <span className="card-title">{window.quota === null ? '全部额度' : QUOTA[window.quota]}</span>
                  <Pill tone={state.tone}>{state.label}</Pill>
                </div>
                <p className="small">
                  <span className="nowrap">{formatTime(window.starts_at, now)}</span> –{' '}
                  <span className="nowrap">{formatTime(window.ends_at, now)}</span>
                </p>
                <p className="small muted">
                  {window.quota !== null && window.expected_extra !== null
                    ? `预计多用 ${amount(window.quota, window.expected_extra)}`
                    : '未填预计增量'}{' '}
                  · {WINDOW_VIA[window.via]}
                </p>
                {window.open ? (
                  <Button onClick={() => setEnding(window)} disabled={end.isPending}>
                    {endWord(window, now)}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {message ? (
        <div role={message.ok ? 'status' : 'alert'}>
          <Notice tone={message.ok ? 'ok' : 'warn'}>{message.text}</Notice>
        </div>
      ) : null}
      <details className="more usage-form-wrap">
        <summary>登记窗口</summary>
        <WindowForm now={now} />
      </details>
      {ending ? (
        <Modal
          title={`${endWord(ending, now)}这个窗口？`}
          busy={end.isPending}
          onClose={() => !end.isPending && setEnding(null)}
          footer={
            <>
              <Button disabled={end.isPending} onClick={() => setEnding(null)} data-autofocus>
                留着
              </Button>
              <Button disabled={end.isPending} onClick={confirm}>
                {endWord(ending, now)}
              </Button>
            </>
          }
        >
          <p>
            {endWord(ending, now) === '删除'
              ? '它还没开始，删掉以后不留记录。'
              : '窗口从现在起结束，预计增量按已经过去的部分缩小；之后这项额度的异常照常生成事项。'}
          </p>
        </Modal>
      ) : null}
    </section>
  );
}

/** The browser-local day (YYYY-MM-DD) and time (HH:MM) of an instant, to the minute. */
function localMoment(at: Date): { day: string; time: string } {
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  return { day: dayOf(at), time };
}

/** The instant of a local day and time, or null while either is missing. */
function instantOf(moment: { day: string; time: string }): Date | null {
  return moment.day === '' || moment.time === '' ? null : new Date(`${moment.day}T${moment.time}:00`);
}

function WindowForm({ now }: { now: Date }) {
  const add = useOpsWrite((ask: UsageWindowAsk) => api.addUsageWindow(ask, newRequestId()));
  const [quota, setQuota] = useState<QuotaResource | 'all'>(FIRST_LINE);
  const [start, setStart] = useState(() => localMoment(now));
  const [end, setEnd] = useState(() => localMoment(new Date(now.getTime() + 24 * HOUR_MS)));
  const today = dayOf(now);
  const [extra, setExtra] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  function submit(event: FormEvent) {
    event.preventDefault();
    const startsAt = instantOf(start);
    const endsAt = instantOf(end);
    const expected = quota === 'all' || extra.trim() === '' ? null : Number(extra);
    if (startsAt === null || endsAt === null) {
      setMessage({ ok: false, text: '开始和结束都要有日期和时间。' });
      return;
    }
    if (endsAt <= startsAt) {
      setMessage({ ok: false, text: '结束时间要晚于开始时间。' });
      return;
    }
    if (endsAt.getTime() - startsAt.getTime() > WINDOW_MAX_DAYS * 24 * HOUR_MS) {
      setMessage({ ok: false, text: `一个窗口最长 ${String(WINDOW_MAX_DAYS)} 天。` });
      return;
    }
    if (expected !== null && (!Number.isFinite(expected) || expected < 0)) {
      setMessage({ ok: false, text: '预计增量要是不小于 0 的数字。' });
      return;
    }
    add.mutate(
      {
        quota: quota === 'all' ? null : quota,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        expected_extra: expected,
      },
      {
        onSuccess: () => {
          setMessage({ ok: true, text: '已登记。' });
          setExtra('');
        },
        onError: (error) => setMessage({ ok: false, text: `登记失败：${errorText(error)}` }),
      },
    );
  }
  return (
    <form className="panel usage-form" onSubmit={submit} aria-label="登记窗口">
      <div className="usage-form-fields">
        <Select<QuotaResource | 'all'>
          label="额度"
          showLabel
          value={quota}
          options={LINE_OPTIONS}
          onChange={setQuota}
        />
        <DateField
          label="开始日期"
          showLabel
          value={start.day}
          min={shiftDay(today, -7)}
          max={shiftDay(today, 30)}
          onChange={(day) => setStart({ ...start, day })}
        />
        <TimeField label="开始时间" value={start.time} onChange={(time) => setStart({ ...start, time })} />
        <DateField
          label="结束日期"
          showLabel
          value={end.day}
          min={start.day}
          max={shiftDay(start.day, WINDOW_MAX_DAYS)}
          onChange={(day) => setEnd({ ...end, day })}
        />
        <TimeField label="结束时间" value={end.time} onChange={(time) => setEnd({ ...end, time })} />
        <TextField
          label={`预计多用（${
            quota === 'all'
              ? '全部额度不填'
              : `单位：${formatQuantity(0, QUOTA_UNIT[quota]).replace(/^0\s*/, '')}，可不填`
          }）`}
          inputMode="decimal"
          value={extra}
          disabled={quota === 'all'}
          onChange={setExtra}
        />
      </div>
      <p className="small muted">
        时间都是本地时间。开始最早可以是 7 天前（解释已经发生的用量），最晚 30
        天后；不填预计增量的窗口只用于解释异常，不影响预测。
      </p>
      <div className="cluster">
        <Button type="submit" variant="primary" disabled={add.isPending}>
          {add.isPending ? '正在登记…' : '登记'}
        </Button>
      </div>
      {message ? (
        <p className="small refresh-message" role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
    </form>
  );
}
