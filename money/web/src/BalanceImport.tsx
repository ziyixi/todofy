/**
 * Daily account balances UTF-8 JSON file import: validates the entire file upfront in the browser, stages bounded
 * chunks into a temporary server session without touching live balances, shows the server-computed diff & per-account
 * preview, and atomically replaces [start_day, end_day] only after explicit owner confirmation.
 */
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, newRequestId } from '@ziyixi/owner-client';
import type { PreviewBalanceImportResponse } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { Facts } from '@ziyixi/ui-charts/react';
import { Button, ProgressBar, Tag, useKit } from '@ziyixi/ui-kit';
import { useEffect, useId, useRef, useState } from 'react';
import { commitBalanceImport, previewBalanceImport, stageBalanceChunk } from './api.ts';
import { longDay } from './format.ts';
import {
  accountKindLabel,
  balanceImportErrorMessage,
  chunkBalanceEntries,
  isLiabilityKind,
  parseBalanceImportJson,
} from './model/balance-import.ts';

export interface BalanceImportState {
  readonly phase: 'idle' | 'staging' | 'preview' | 'stale' | 'committing';
  readonly progress: number;
  readonly stagedRows: number;
  readonly totalRows: number;
  readonly preview: PreviewBalanceImportResponse | null;
  readonly problem: string | null;
  readonly choose: (file: File | undefined) => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly reset: () => void;
}

export function useBalanceImport(onClose: () => void): BalanceImportState {
  const client = useQueryClient();
  const { toast } = useKit();
  const [phase, setPhase] = useState<BalanceImportState['phase']>('idle');
  const [progress, setProgress] = useState(0);
  const [stagedRows, setStagedRows] = useState(0);
  const [totalRows, setTotalRows] = useState(0);
  const [preview, setPreview] = useState<PreviewBalanceImportResponse | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const closed = useRef(false);
  /** Incremented whenever a new file is picked or reset so a stale async staging run cannot overwrite newer state. */
  const runToken = useRef(0);

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const reset = () => {
    runToken.current += 1;
    setPhase('idle');
    setProgress(0);
    setStagedRows(0);
    setTotalRows(0);
    setPreview(null);
    setProblem(null);
  };

  const readPreview = async (sessionId: string, token: number) => {
    const next = await previewBalanceImport(sessionId);
    if (closed.current || runToken.current !== token) return;
    setProgress(1);
    setPreview(next);
    setPhase('preview');
  };

  const refresh = async () => {
    if (preview === null || phase !== 'stale') return;
    const token = ++runToken.current;
    setProblem(null);
    setPhase('staging');
    try {
      await readPreview(preview.sessionId, token);
    } catch (error) {
      if (closed.current || runToken.current !== token) return;
      setProblem(balanceImportErrorMessage(error));
      setPhase('stale');
    }
  };

  const choose = async (file: File | undefined) => {
    if (file === undefined) return;
    const token = ++runToken.current;
    setProblem(null);
    setPreview(null);
    try {
      const parsed = parseBalanceImportJson(await file.text());
      if (runToken.current !== token) return;
      const chunks = chunkBalanceEntries(parsed.entries);
      const sessionId = newRequestId();
      setPhase('staging');
      setProgress(0);
      setStagedRows(0);
      setTotalRows(parsed.entries.length);
      let uploaded = 0;
      for (const [index, chunk] of chunks.entries()) {
        await stageBalanceChunk(sessionId, { start: parsed.startDay, end: parsed.endDay }, chunk);
        if (runToken.current !== token) return;
        uploaded += chunk.entries.length;
        setStagedRows(uploaded);
        setProgress((index + 1) / (chunks.length + 1));
      }
      await readPreview(sessionId, token);
    } catch (error) {
      if (runToken.current !== token) return;
      setPhase('idle');
      setProblem(balanceImportErrorMessage(error));
    }
  };

  const commit = async () => {
    if (preview === null || phase !== 'preview') return;
    setProblem(null);
    setPhase('committing');
    try {
      const result = await commitBalanceImport(preview);
      await client.invalidateQueries();
      const summary = `已导入 ${result.rowCount.toLocaleString('en-US')} 条余额（新增 ${result.addedCount.toLocaleString('en-US')}，变更 ${result.changedCount.toLocaleString('en-US')}，删除 ${result.deletedCount.toLocaleString('en-US')}）`;
      toast({ message: summary, tone: 'ok' });
      if (!closed.current) onClose();
    } catch (error) {
      const stale = error instanceof ApiError && error.reason === 'BALANCE_IMPORT_STALE';
      const detail = stale
        ? '预览后线上余额已更新，未写入。请刷新预览后再确认。'
        : `写入未完成（现有余额未改动）：${balanceImportErrorMessage(error)}`;
      if (closed.current) toast({ message: detail, tone: 'danger' });
      else {
        setProblem(detail);
        setPhase(stale ? 'stale' : 'preview');
      }
    }
  };

  return { phase, progress, stagedRows, totalRows, preview, problem, choose, refresh, commit, reset };
}

function BalancePreview({ preview }: { preview: PreviewBalanceImportResponse }) {
  const unchanged = preview.addedCount === 0 && preview.changedCount === 0 && preview.deletedCount === 0;
  return (
    <div className="balance-preview">
      <Facts
        items={[
          { name: '日期范围', value: `${longDay(preview.startDay)} ~ ${longDay(preview.endDay)}` },
          { name: '总行数', value: `${preview.rowCount.toLocaleString('en-US')} 条` },
          { name: '账户数', value: `${preview.accountCount.toLocaleString('en-US')} 个` },
        ]}
      />
      <div className="balance-diff" aria-label="与现有数据的差异">
        <Tag tone={preview.addedCount > 0 ? 'ok' : 'neutral'}>新增 {preview.addedCount.toLocaleString('en-US')}</Tag>
        <Tag tone={preview.changedCount > 0 ? 'warn' : 'neutral'}>
          变更 {preview.changedCount.toLocaleString('en-US')}
        </Tag>
        <Tag tone={preview.deletedCount > 0 ? 'danger' : 'neutral'}>
          删除 {preview.deletedCount.toLocaleString('en-US')}
        </Tag>
      </div>
      {unchanged ? (
        <p className="quiet">与现有余额完全一致（0 项变更），确认导入后不会改动现有记录。</p>
      ) : (
        <p className="quiet">
          确认后会在单个事务中替换 {preview.startDay} 到 {preview.endDay}{' '}
          的每日账户余额；范围外日期、交易流水与净资产均不受影响。
        </p>
      )}
      <div className="balance-table-wrap">
        <table className="balance-table">
          <thead>
            <tr>
              <th scope="col">账户</th>
              <th scope="col">尾号</th>
              <th scope="col">类型</th>
              <th scope="col">首日</th>
              <th scope="col">末日</th>
              <th scope="col" className="balance-num">
                行数
              </th>
            </tr>
          </thead>
          <tbody>
            {preview.accounts.map((row) => {
              const key = `${row.account}\0${row.accountEnding}\0${String(row.kind)}`;
              return (
                <tr key={key}>
                  <td>{row.account === '' ? <span className="balance-unnamed">（无名称）</span> : row.account}</td>
                  <td className="balance-mono">{row.accountEnding === '' ? '—' : row.accountEnding}</td>
                  <td>
                    <Tag tone={isLiabilityKind(row.kind) ? 'warn' : 'neutral'}>{accountKindLabel(row.kind)}</Tag>
                  </td>
                  <td className="balance-mono">{row.firstDay}</td>
                  <td className="balance-mono">{row.lastDay}</td>
                  <td className="balance-num">{row.rowCount.toLocaleString('en-US')}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function BalanceImportBody({ state }: { state: BalanceImportState }) {
  const input = useId();
  const busy = state.phase === 'staging' || state.phase === 'committing';
  return (
    <div className="import">
      <p>
        选择 <code>ledger-balances</code>（v1）UTF-8 JSON
        文件。选定后会先在浏览器全量校验并分块上传预览，确认前不会改动线上余额，也绝不碰交易流水或净资产。
      </p>
      <div className="balance-picker-row">
        <label className="pc-btn" htmlFor={input} aria-disabled={busy ? 'true' : undefined}>
          选余额 JSON 文件
        </label>
        <input
          id={input}
          className="pc-visually-hidden"
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(event) => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void state.choose(chosen);
          }}
        />
        {state.preview === null ? null : (
          <Button kind="quiet" disabled={busy} onClick={state.reset}>
            清空预览
          </Button>
        )}
      </div>
      {state.phase === 'staging' && state.preview === null ? (
        <div className="balance-progress">
          <ProgressBar label="上传预览进度" value={state.progress} />
          <p className="quiet">
            正在校验并上传预览（{state.stagedRows.toLocaleString('en-US')} / {state.totalRows.toLocaleString('en-US')}{' '}
            条）… 现有余额尚未改动。
          </p>
        </div>
      ) : null}
      {state.preview === null ? null : <BalancePreview preview={state.preview} />}
      {state.problem === null ? null : (
        <p className="problem" role="alert">
          {state.problem}
        </p>
      )}
    </div>
  );
}

export function BalanceImportFooter({ state }: { state: BalanceImportState }) {
  const refreshing = state.phase === 'staging' && state.preview !== null;
  if (state.phase === 'stale' || refreshing)
    return (
      <Button kind="primary" disabled={refreshing} onClick={() => void state.refresh()}>
        {refreshing ? '正在刷新预览' : '刷新预览'}
      </Button>
    );
  return (
    <Button
      kind="primary"
      disabled={state.phase !== 'preview' || state.preview === null}
      onClick={() => void state.commit()}
    >
      {state.phase === 'committing' ? '正在写入余额' : '确认写入余额'}
    </Button>
  );
}
