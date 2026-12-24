import { useQueryClient } from '@tanstack/react-query';
import { useMutation } from '@ziyixi/query-kit';
import { todofy } from '../api/client';
import { keys } from '../api/queries';
import { ReportKind } from '../api/types';
import { useRequestId } from '../api/useAction';
import { Modal } from '../components/Modal';
import { Button, ErrorPanel } from '../components/ui';
import { BRIEF_PICKS } from '../lib/digest';

/** Which report is made again. */
export type ReportChoice = 'summary' | 'recommendation';

const WORDS = {
  summary: { title: '生成今天的日报', from: '用最近 24 小时的邮件摘要写一份。' },
  recommendation: {
    title: '生成推荐',
    from: `从最近 24 小时的邮件和前几天仍待处理的邮件里，挑出最该先做的，最多 ${BRIEF_PICKS} 件。`,
  },
} as const;

interface RecomputeDialogProps {
  kind: ReportChoice;
  /** Whether there is one already, which this one replaces. */
  made: boolean;
  onClose: () => void;
}

export function RecomputeDialog({ kind, made, onClose }: RecomputeDialogProps) {
  const client = useQueryClient();
  const { idFor } = useRequestId();
  const again = made ? '重新' : '';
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
    const request = { topN: kind === 'recommendation' ? BRIEF_PICKS : 0 };
    mutation.mutate({ ...request, requestId: idFor({ kind, ...request }) });
  }

  return (
    <Modal
      title={`${again}${WORDS[kind].title}`}
      onClose={onClose}
      busy={mutation.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} disabled={mutation.isPending}>
            {mutation.isPending ? '正在生成…' : `${again}生成`}
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="consequence">
          {WORDS[kind].from}每日简报下次读的就是这一份。会调用模型，每小时的次数有限，可能要几十秒。
        </p>
        {mutation.isError ? <ErrorPanel error={mutation.error} /> : null}
      </div>
    </Modal>
  );
}
