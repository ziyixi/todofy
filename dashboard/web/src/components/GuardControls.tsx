import { useState } from 'react';
import type { GuardLevel, GuardView } from '../../../worker/src/api-types.ts';
import { useSetGuard } from '../api/queries';
import { ApiError } from '../api/client';
import { nameOf, type Reg } from '../lib/registry';
import { appErrorLabel, deferredJobLabel, guardReasonLabel } from '../lib/labels';
import { formatClock } from '../lib/format';
import { Button, More, Notice, Time } from './ui';
import { Modal } from './Modal';

function effectiveLevel(state: { level: GuardLevel } | null): string {
  if (!state) return '尚未取得回执';
  return state.level === 'shed' ? '非关键工作已延后' : '正常执行';
}

const EFFECTS: Readonly<Record<string, string>> = {
  'mail-hero': '延后原件对账、保留期清理和金丝雀清理；每项最多推迟 48 小时。收件、解析、投递与重试继续运行。',
  todofy:
    '延后新一轮每日备份、过期数据清理和趋势统计；清理与统计最多推迟 72 小时，备份过旧时仍会执行。真实邮件处理与进行中的备份继续运行。',
  watch: '将定时网页检查间隔延长到至少一天，并延后每日维护扫描。手动检查、变化确认与通知不受影响。',
  'personal-mcp':
    '将事件来源（任务变化、必须开始、邮件就绪、Home 提醒）和 Work 的 Watch 动态的检查间隔延长到 15 分钟，有积压时照常续读到追上；事件晚到，不会丢。工具调用、订阅、回调投递与重试和备份不受影响。',
};

/** When the Worker sheds by itself, by the plan's measure (口径). */
export function GuardRule({ guard }: { guard: GuardView }) {
  return (
    <p className="small muted">
      按 Workers Free 口径时，每日配额或本月 R2 操作达到 {guard.thresholds.shed_percent}% 自动延后、降到{' '}
      {guard.thresholds.clear_percent}% 以下解除；按 Workers Paid
      口径时，账期含量只提醒，不自动延后（口径在「用量」页切换）。
    </p>
  );
}

/** One app's guard state: actual and target level, deferred jobs, the owner's override and the last delivery error. */
function GuardStatus({
  view,
  desired,
  now,
}: {
  view: NonNullable<GuardView['apps'][string]>;
  desired: GuardView['desired'];
  now: Date;
}) {
  const state = view.state;
  return (
    <>
      <p className="small">
        实际：{effectiveLevel(state)} · 目标：{desired.level === 'shed' ? '延后' : '正常'}（
        {guardReasonLabel(desired.reason ?? 'quota_normal')}）
        {state?.level === 'shed' && state.until ? (
          <>
            {' '}
            · 直到 <Time iso={state.until} now={now} />
          </>
        ) : null}
      </p>
      {state?.level === 'shed' && state.deferred.length > 0 ? (
        <p className="small muted">推迟的任务：{state.deferred.map(deferredJobLabel).join('、')}</p>
      ) : null}
      {view.override ? (
        <p className="small muted">
          手动设置有效至 <Time iso={view.override.until} now={now} />
        </p>
      ) : null}
      {view.last_error ? (
        <Notice tone="warn">上次下发失败：{appErrorLabel(view.last_error)}，下次巡检会重试。</Notice>
      ) : null}
    </>
  );
}

/**
 * One app's guard on its page (the catalog's `shed`): its effective state, the owner's force-shed for 24 hours and
 * restore (OverrideGuard, confirmed first; the confirmation texts as before), and when the Worker's automatic shed
 * applies. Null for an app the guard does not cover.
 */
export function GuardControl({
  reg,
  guard,
  app,
  now,
  rule = true,
}: {
  reg: Reg;
  guard: GuardView;
  app: string;
  now: Date;
  /** The automatic rule folded under its own line; false where the page folds it with the operation's other notes. */
  rule?: boolean;
}) {
  const mutation = useSetGuard();
  const [action, setAction] = useState<GuardLevel | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const view = guard.apps[app];
  if (!view) return null;
  const name = nameOf(reg, app);
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  // A view from before 2026-10-04 has no per-app target (guard.proto): show the automatic one.
  const desired = view.desired ?? guard.desired;

  function apply() {
    if (action === null) return;
    const level = action;
    mutation.mutate(
      { app, level },
      {
        onSuccess: ({ guard: updated }) => {
          const error = updated.apps[app]?.last_error;
          setResult({
            ok: !error,
            text: error
              ? `${name}下发失败：${appErrorLabel(error)}。下次巡检会重试；实际状态见上方。`
              : `${name}：${level === 'shed' ? '已要求延后非关键工作 24 小时' : '已要求恢复，本 UTC 日内不再自动延后'}。`,
          });
        },
        onError: (error) =>
          setResult({ ok: false, text: error instanceof ApiError ? error.message : '操作失败，请稍后重试' }),
        onSettled: () => setAction(null),
      },
    );
  }

  return (
    <div className="stack">
      <GuardStatus view={view} desired={desired} now={now} />
      <div className="cluster">
        <Button disabled={mutation.isPending} onClick={() => setAction('shed')} aria-label={`${name}：延后 24 小时`}>
          延后 24 小时
        </Button>
        <Button disabled={mutation.isPending} onClick={() => setAction('normal')} aria-label={`${name}：恢复`}>
          恢复
        </Button>
      </div>
      {rule ? (
        <More summary="自动延后">
          <GuardRule guard={guard} />
        </More>
      ) : null}
      {result ? (
        <div role={result.ok ? 'status' : 'alert'}>
          <Notice tone={result.ok ? 'ok' : 'warn'}>{result.text}</Notice>
        </div>
      ) : null}
      {action !== null ? (
        <Modal
          title={`${name}：${action === 'shed' ? '延后非关键工作？' : '恢复正常执行？'}`}
          busy={mutation.isPending}
          onClose={() => !mutation.isPending && setAction(null)}
          footer={
            <>
              <Button disabled={mutation.isPending} onClick={() => setAction(null)} data-autofocus>
                取消
              </Button>
              <Button disabled={mutation.isPending} onClick={apply}>
                {action === 'normal' ? '用通行密钥确认' : '确认'}
              </Button>
            </>
          }
        >
          <p>
            {action === 'shed'
              ? `只对${name}生效，24 小时后自动结束。${EFFECTS[app] ?? ''}`
              : `只恢复${name}，并暂停它的自动延后至下一个 00:00 UTC（本地 ${formatClock(midnight)}）。其他服务保持原状态。`}
          </p>
        </Modal>
      ) : null}
    </div>
  );
}
