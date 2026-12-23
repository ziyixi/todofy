import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { errorMessage, newRequestId, withRetry } from '@ziyixi/owner-client';
import { useChange } from '@ziyixi/query-kit';
import type { Starter } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { Button, Card, DateField, EmptyState, Select, TextField } from '@ziyixi/ui-kit';
import { api, startersQuery } from './api.ts';
import { Chip, Glyph } from './Graph.tsx';
import { fromShare, runPath, safeLink } from './model.ts';
import { Pending } from './parts.tsx';

interface FormProps {
  starter: Starter;
  sharedLink: string;
  open: (path: string) => void;
}

export function StartForm({ starter, sharedLink, open }: FormProps) {
  const link = starter.inputs.find((input) => input.kind === 'link')?.input;
  const [values, setValues] = useState<Record<string, string>>(() =>
    link && sharedLink ? { [link]: sharedLink } : {},
  );
  const id = useRef('');
  const [problem, setProblem] = useState('');
  const change = useChange(
    async () => {
      const inputs = Object.fromEntries(
        Object.entries(values)
          .map(([name, v]) => [name, v.trim()] as const)
          .filter(([, v]) => v),
      );
      const requestId = id.current || newRequestId();
      id.current = requestId;
      const request = { parent: starter.flow, inputs, requestId, shared: Boolean(sharedLink && link) };
      return withRetry(() => api.startRun(request));
    },
    (run) => open(runPath(run.name)),
    (error) => setProblem(errorMessage(error)),
  );
  const update = (key: string, value: string) => {
    id.current = '';
    change.reset();
    setProblem('');
    setValues((old) => ({ ...old, [key]: value }));
  };
  const ready = starter.inputs.every(({ input, kind, optional }) => {
    const value = values[input]?.trim();
    return value ? value.length <= 2000 && (kind !== 'link' || safeLink(value)) : optional;
  });
  return (
    <form
      className="start-fields"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !change.isPending) change.mutate();
      }}
    >
      {starter.inputs.map(({ input, title, kind, optional }) => {
        const value = values[input] ?? '';
        const label = title + (optional ? '（可选）' : '');
        const edit = (next: string) => update(input, next);
        if (kind === 'day') return <DateField key={input} label={label} value={value} onChange={edit} />;
        const isLink = kind === 'link';
        return (
          <TextField
            key={input}
            label={label}
            value={value}
            onChange={edit}
            maxLength={2000}
            disabled={change.isPending}
            {...(isLink
              ? {
                  inputMode: 'url',
                  autoComplete: 'off',
                  placeholder: '粘贴论文或 PDF 的公开链接',
                  icon: <Glyph name="link" />,
                }
              : {})}
            {...(value.length > 2000
              ? { error: '请将输入缩短至 2,000 个字符以内。' }
              : isLink && value && !safeLink(value.trim())
                ? { error: '请填写公开的 HTTPS 链接。' }
                : {})}
          />
        );
      })}
      {problem && (
        <p role="alert" className="pc-error">
          {problem}
        </p>
      )}
      <Button type="submit" kind="primary" wide disabled={!ready || change.isPending}>
        {change.isPending ? '正在开始…' : '开始'}
      </Button>
    </form>
  );
}

export function NewRun({ hash }: { hash: string }) {
  const query = useQuery(startersQuery);
  const [choice, setChoice] = useState(() => new URLSearchParams(window.location.search).get('flow'));
  if (!query.data) return <Pending error={query.error} />;
  const value = choice
    ? query.data.find((s) => s.flow === 'flows/' + choice)
    : fromShare(hash)
      ? query.data.find((s) => s.inputs.some((input) => input.kind === 'link'))
      : query.data[0];
  if (!value)
    return (
      <EmptyState title="当前暂无可用流程">
        <a href="/">查看流程</a>
      </EmptyState>
    );
  return (
    <div className="new-page">
      <a href="/" className="back">
        ‹ 返回流程
      </a>
      <Card stack>
        <h1>
          <Chip />
          {value.title}
        </h1>
        {value.hint && <p className="hint">{value.hint}</p>}
        {query.data.length > 1 && (
          <Select
            label="流程"
            value={value.flow.slice(6)}
            onChange={setChoice}
            options={query.data.map((s) => ({ value: s.flow.slice(6), label: s.title }))}
          />
        )}
        <StartForm
          key={value.flow + hash}
          starter={value}
          sharedLink={fromShare(hash)}
          open={(path) => window.location.replace(path)}
        />
      </Card>
    </div>
  );
}
