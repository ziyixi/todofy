import { useInfiniteQuery } from '@tanstack/react-query';
import type { Call, Directory, Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Button, Select, Tag } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { errorMessage, listCalls } from './api.ts';
import { resultOf, when } from './format.ts';
import { shortName, titleOf } from './grants.ts';

const EVERYONE = '';

interface RowProps {
  call: Call;
  who: string;
  directory: Directory;
  now: Date;
}

/** The result stands beside the time: a phone shows the first columns. */
function CallRow({ call, who, directory, now }: RowProps) {
  const { text, tone } = resultOf(call);
  return (
    <tr>
      <td>{when(call.createTime, now)}</td>
      <td>
        <Tag tone={tone}>{text}</Tag>
      </td>
      <td>{who}</td>
      <td title={call.method}>
        {titleOf(directory, call.method.split('/', 1)[0] ?? '')} · {shortName(call.method)}
      </td>
      <td className="number">{call.durationMs === 0 ? '' : `${String(call.durationMs)} ms`}</td>
    </tr>
  );
}

/** What programs did lately: never what they sent or got. */
export function Calls({ programs, directory }: { programs: readonly Program[]; directory: Directory }) {
  const [program, setProgram] = useState(EVERYONE);
  const calls = useInfiniteQuery({
    queryKey: ['calls', program],
    queryFn: ({ pageParam }) => listCalls(program, pageParam),
    initialPageParam: '',
    getNextPageParam: ({ nextPageToken }) => (nextPageToken === '' ? undefined : nextPageToken),
  });
  const rows = calls.data?.pages.flatMap((page) => page.calls) ?? [];
  const titles = new Map(programs.map(({ name, title }) => [name, title]));
  const now = new Date();
  return (
    <section className="calls" aria-labelledby="calls-title">
      <div className="section-head">
        <h2 id="calls-title">最近的调用</h2>
        {programs.length < 2 ? null : (
          <Select
            label="哪个程序"
            size="s"
            value={program}
            options={[
              { value: EVERYONE, label: '所有程序' },
              ...programs.map(({ name, title }) => ({ value: name, label: title })),
            ]}
            onChange={setProgram}
          />
        )}
      </div>
      {calls.error === null ? null : <p className="quiet">读不到记录：{errorMessage(calls.error)}</p>}
      {calls.isSuccess && rows.length === 0 ? <p className="quiet">还没有调用。</p> : null}
      {rows.length === 0 ? null : (
        <div className="scroll" tabIndex={0} role="region" aria-label="调用记录">
          <table className="pc-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>结果</th>
                <th>程序</th>
                <th>做了什么</th>
                <th className="number">用时</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((call) => (
                <CallRow
                  key={call.name}
                  call={call}
                  who={titles.get(call.program) ?? '已删除'}
                  directory={directory}
                  now={now}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {calls.hasNextPage ? (
        <Button kind="quiet" disabled={calls.isFetchingNextPage} onClick={() => void calls.fetchNextPage()}>
          更早的
        </Button>
      ) : null}
    </section>
  );
}
