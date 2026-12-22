import { useQueryClient } from '@tanstack/react-query';
import { useMutation } from '@ziyixi/query-kit';
import { Select } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { todofy } from '../api/client';
import { keys } from '../api/queries';
import { ReportKind } from '../api/types';
import { useRequestId } from '../api/useAction';
import { Modal } from '../components/Modal';
import { Button, ErrorPanel } from '../components/ui';

/** Which report is made again. */
export type ReportChoice = 'summary' | 'recommendation';

/** The newsletter always asks for ?top=10 (api/recommendation-v1.schema.json). */
const NEWSLETTER_TOP = 10;
// '' is REPORT_DEFAULT_TOP; otherwise the top 1 to 10.
const TOP_CHOICES = [
  { value: '', label: '默认（REPORT_DEFAULT_TOP）' },
  ...Array.from({ length: 10 }, (_, index) => ({ value: String(index + 1), label: `前 ${index + 1} 项` })),
];

/** What a recompute changes for the newsletter, which reads only the `top` it asks for. */
function newsletterEffect(kind: ReportChoice, top: string): string {
  if (kind === 'summary') return '成功后，newsletter 下次读取的就是新结果。';
  if (!top)
    return '成功后，newsletter 下次读取的就是新结果（前提是 REPORT_DEFAULT_TOP 等于 newsletter 请求的数量 10）。';
  const read = top === String(NEWSLETTER_TOP) ? '就是这一份' : '不会读到这一份';
  return `只重新生成并保存「前 ${top} 项」的结果；newsletter 只读取它请求的 ?top=${NEWSLETTER_TOP} 对应的结果，${read}。`;
}

export function RecomputeDialog({ kind, onClose }: { kind: ReportChoice; onClose: () => void }) {
  const client = useQueryClient();
  const { idFor } = useRequestId();
  const [top, setTop] = useState('');
  const mutation = useMutation({
    mutationFn: (request: { topN: number; requestId: string }) =>
      todofy.recomputeReport({
        name: 'latestReports',
        kind: kind === 'summary' ? ReportKind.SUMMARY : ReportKind.RECOMMENDATION,
        ...request,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.reports });
      onClose();
    },
  });

  function submit() {
    // 0 is REPORT_DEFAULT_TOP (RecomputeReportRequest.top_n).
    const request = { topN: kind === 'recommendation' && top ? Number(top) : 0 };
    mutation.mutate({ ...request, requestId: idFor({ kind, ...request }) });
  }

  return (
    <Modal
      title={kind === 'summary' ? '重新生成每日摘要' : '重新生成推荐任务'}
      onClose={onClose}
      busy={mutation.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} disabled={mutation.isPending}>
            {mutation.isPending ? '正在生成…' : '重新生成'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="consequence">
          用最近 24 小时的邮件摘要重新计算，会调用模型（窗口为空时除外）并计入每小时的报告计算上限。
          {newsletterEffect(kind, top)}可能需要几十秒。
        </p>
        {kind === 'recommendation' ? (
          <Select label="推荐数量" showLabel firstFocus value={top} options={TOP_CHOICES} onChange={setTop} />
        ) : null}
        {mutation.isError ? <ErrorPanel error={mutation.error} /> : null}
      </div>
    </Modal>
  );
}
