import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Paperclip } from 'lucide-react';
import { Link, useLocation } from 'react-router';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Message_DeliveryState, type MessageNote } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { enumName, idOf, loadMessage, timeOf, type MessageView } from '../api/client';
import { LetterBrief } from '../components/LetterBrief';
import { messageParseNotice, messageSender, messageSubject } from '../components/messageDisplay';
import { ErrorState, formatDate, Loading, Status } from '../components/UI';
import { useMarkRead } from '../components/useMarkRead';

function LetterText({ view }: { view: MessageView }) {
  const notice = messageParseNotice(view.message);
  if (view.message.contentDeleteTime) return <p className="muted">内容已删除。</p>;
  if (view.content.text) return <pre>{view.content.text}</pre>;
  return <p className="muted">{notice?.detail ?? '暂无可显示的纯文本正文。请打开完整详情查看原件或安全 HTML。'}</p>;
}

/** How the letter's latest delivery stands: the delivery's effective state says when it waits paused. */
function deliveryState(view: MessageView): string {
  const [latest] = view.deliveries;
  return latest === undefined
    ? enumName(Message_DeliveryState, view.message.deliveryState)
    : enumName(Delivery_State, latest.effectiveState);
}

function Letter({ view, note }: { view: MessageView; note: MessageNote | undefined }) {
  const { message, content } = view;
  const { search } = useLocation();
  const attached = content.attachments.length;
  return (
    <>
      <h2>{messageSubject(message)}</h2>
      <p className="letter-by">
        {messageSender(message)}，{formatDate(timeOf(message.receiveTime))}
      </p>
      <LetterBrief note={note} />
      <div className="letter-text">
        <LetterText view={view} />
      </div>
      <footer>
        <Status state={deliveryState(view)} />
        {attached > 0 && (
          <span>
            <Paperclip size={14} /> {attached} 个附件
          </span>
        )}
        <Link className="letter-more" to={`/messages/${encodeURIComponent(idOf(message.name))}${search}`}>
          原文、附件和投递记录 <ArrowRight size={14} />
        </Link>
      </footer>
    </>
  );
}

/** The open letter beside the list; one the owner picked is read there, the first one only stands open. */
export function LetterReader({
  id,
  picked,
  note,
}: {
  id: string | null;
  picked: boolean;
  note: MessageNote | undefined;
}) {
  const view = useQuery({
    queryKey: ['message', id, 'preview'],
    queryFn: () => loadMessage(id ?? '', 1),
    enabled: id !== null,
  });
  useMarkRead(picked ? view.data?.message : undefined);
  return (
    <article className="pc-card letter-reader" aria-label="打开的信">
      {id === null ? (
        <p className="muted">选一封信，在这里读。</p>
      ) : view.isPending ? (
        <Loading label="正在读取邮件…" />
      ) : view.isError ? (
        <ErrorState error={view.error} retry={() => void view.refetch()} />
      ) : (
        <Letter view={view.data} note={note} />
      )}
    </article>
  );
}
