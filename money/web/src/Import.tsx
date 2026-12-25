/** Fills historical transactions from a CSV export file or daily account balances from a UTF-8 JSON file. */
import { useQueryClient } from '@tanstack/react-query';
import type { Ledger } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { Button, Dialog, ProgressBar, Segmented, Tabs, useKit } from '@ziyixi/ui-kit';
import { useEffect, useId, useRef, useState } from 'react';
import { errorMessage, importPart } from './api.ts';
import { BalanceImportBody, BalanceImportFooter, useBalanceImport } from './BalanceImport.tsx';
import { longDay } from './format.ts';
import { ExportFileError, openDays, partsOf, readExport, type FileEntry, type Part } from './model/export-file.ts';
import type { DayRange } from './model/months.ts';

type ImportTab = 'transactions' | 'balances';
type Mode = 'open' | 'all';

interface ReadFile {
  readonly entries: readonly FileEntry[];
  readonly days: DayRange;
}

async function readFile(file: File): Promise<ReadFile> {
  const entries = readExport(await file.text());
  const [first, last] = [entries[0], entries.at(-1)];
  if (first === undefined || last === undefined) throw new ExportFileError('这个文件里一笔都没有');
  return { entries, days: { start: first.day, end: last.day } };
}

function plan({ entries, days }: ReadFile, ledger: Ledger, mode: Mode): Part[] {
  const held = {
    start: ledger.startDay,
    end: ledger.endDay,
    missing: ledger.missingRanges.map(({ startDay, endDay }) => ({ start: startDay, end: endDay })),
  };
  return (mode === 'all' ? [days] : openDays(days, held)).flatMap((open) => partsOf(entries, open));
}

const countOf = (parts: readonly Part[]) => parts.reduce((sum, part) => sum + part.entries.length, 0);

function Choice({
  file,
  ledger,
  mode,
  setMode,
}: {
  file: ReadFile;
  ledger: Ledger;
  mode: Mode;
  setMode: (mode: Mode) => void;
}) {
  const count = countOf(plan(file, ledger, mode)).toLocaleString('en-US');
  return (
    <>
      <p>
        文件里有 {file.entries.length.toLocaleString('en-US')} 笔，从 {longDay(file.days.start)} 到{' '}
        {longDay(file.days.end)}。
      </p>
      {ledger.startDay === '' ? null : (
        <Segmented
          label="导入哪些日子"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'open', label: '只补账里没有的日子' },
            { value: 'all', label: '整段换成文件里的' },
          ]}
        />
      )}
      <p className="quiet">
        {mode === 'open'
          ? `会写进 ${count} 笔，每天收来的账不动。`
          : `会写进 ${count} 笔，这段日子里已有的账都会被换掉。`}
      </p>
    </>
  );
}

export function ImportDialog({ ledger, onClose }: { ledger: Ledger; onClose: () => void }) {
  const input = useId();
  const tabId = useId();
  const client = useQueryClient();
  const { toast } = useKit();
  const [tab, setTab] = useState<ImportTab>('transactions');
  const [file, setFile] = useState<ReadFile | null>(null);
  const [mode, setMode] = useState<Mode>('open');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const balance = useBalanceImport(onClose);
  /** An import goes on when its window is closed; what came of it is said on the page then. */
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => void (closed.current = true);
  }, []);

  const choose = async (chosen: File | undefined) => {
    if (chosen === undefined) return;
    setProblem(null);
    setFile(null);
    try {
      setFile(await readFile(chosen));
    } catch (error) {
      setProblem(error instanceof ExportFileError ? error.message : '这个文件打不开');
    }
  };

  const send = async (read: ReadFile) => {
    setProblem(null);
    try {
      const parts = plan(read, ledger, mode);
      setDone(0);
      for (const [index, part] of parts.entries()) {
        await importPart(part);
        setDone((index + 1) / parts.length);
      }
      toast({ message: `导入了 ${countOf(parts).toLocaleString('en-US')} 笔`, tone: 'ok' });
      if (!closed.current) onClose();
    } catch (error) {
      const stopped = `停在一半：${errorMessage(error)}`;
      if (closed.current) toast({ message: `导入${stopped}。再导入一次会接着来`, tone: 'danger' });
      else setProblem(error instanceof ExportFileError ? error.message : `${stopped}。再点一次会接着导入`);
      setDone(null);
    } finally {
      await client.invalidateQueries();
    }
  };

  const nothing = file !== null && countOf(plan(file, ledger, mode)) === 0;
  const busy = done !== null || balance.phase === 'staging' || balance.phase === 'committing';
  const switchTab = (next: ImportTab) => {
    if (!busy) setTab(next);
  };
  return (
    <Dialog
      open
      size={tab === 'balances' && balance.preview !== null ? 'l' : 'm'}
      title="导入历史"
      onClose={onClose}
      footer={
        tab === 'transactions' ? (
          <Button
            kind="primary"
            disabled={file === null || nothing || done !== null}
            onClick={() => file !== null && void send(file)}
          >
            {done === null ? '开始导入' : '正在导入'}
          </Button>
        ) : (
          <BalanceImportFooter state={balance} />
        )
      }
    >
      <div className="import-tabs">
        <Tabs
          id={tabId}
          label="导入数据类型"
          value={tab}
          onChange={switchTab}
          options={[
            { value: 'transactions', label: '交易流水（CSV）' },
            { value: 'balances', label: '每日账户余额（JSON）' },
          ]}
        />
      </div>
      {tab === 'transactions' ? (
        <div
          className="import"
          role="tabpanel"
          id={`${tabId}-transactions-panel`}
          aria-labelledby={`${tabId}-transactions`}
        >
          <p>
            在 Copilot 的设置里点「Export your transactions」，得到一个 CSV
            文件，在这里选它。文件在浏览器里读，备注不会上传；账户只取名字和末几位，用来分开同名的账户。
          </p>
          <label className="pc-btn" htmlFor={input}>
            选文件
          </label>
          <input
            id={input}
            className="pc-visually-hidden"
            type="file"
            accept=".csv,text/csv"
            onChange={(event) => void choose(event.currentTarget.files?.[0])}
          />
          {file === null ? null : <Choice file={file} ledger={ledger} mode={mode} setMode={setMode} />}
          {done === null ? null : <ProgressBar label="导入进度" value={done} />}
          {problem === null ? null : (
            <p className="problem" role="alert">
              {problem}
            </p>
          )}
        </div>
      ) : (
        <div role="tabpanel" id={`${tabId}-balances-panel`} aria-labelledby={`${tabId}-balances`}>
          <BalanceImportBody state={balance} />
        </div>
      )}
    </Dialog>
  );
}
