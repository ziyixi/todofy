import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { Link } from 'react-router';
import { Delivery_State, type Delivery, type DeliveryAttempt } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { bars, tookWords } from '@ziyixi/ui-charts';
import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { idOf, loadDelivery, timeOf, type DeliveryView } from '../api/client';
import { HoldNote } from '../components/HoldNote';
import { deliveryTarget, deliveryTook, deliveryWords, nextAttempt } from '../components/deliveryRows';
import { CopyButton, ErrorState, formatDate, InfoRow, Loading } from '../components/UI';

/** The attempts drawn at most: a delivery that gives up after a week has 48. */
const DRAWN = 12;

const answered = ({ httpStatus }: DeliveryAttempt) => httpStatus >= 200 && httpStatus < 300;

function attemptWords(attempt: DeliveryAttempt): string {
  const said = attempt.httpStatus > 0 ? `HTTP ${attempt.httpStatus}` : '没有等到回应';
  return `${said}，${tookWords(attempt.durationMs)}`;
}

/** What the delivery came to, in a sentence. */
function lead(delivery: Delivery): string {
  const took = deliveryTook(delivery);
  const tries = delivery.attemptCount === 0 ? '还没有试' : `试了 ${delivery.attemptCount} 次`;
  if (delivery.state === Delivery_State.DELIVERED)
    return `目标已经接手，${tries}${took === null ? '' : `，从建立到送到用了 ${tookWords(took)}`}。`;
  const next = nextAttempt(delivery);
  return `${deliveryWords(delivery)}，${tries}${next === null ? '' : `，下一次在 ${formatDate(next)}`}。`;
}

function DeliveryBody({ view: { delivery, attempts } }: { view: DeliveryView }) {
  const drawing = useMemo(
    () =>
      bars({
        label: '每次尝试用了多久',
        parts: attempts
          .slice(0, DRAWN)
          .toReversed()
          .map((attempt) => ({
            name: `第 ${idOf(attempt.name)} 次，${formatDate(timeOf(attempt.startTime))}`,
            value: attempt.durationMs,
            text: attemptWords(attempt),
            colour: answered(attempt) ? 1 : 'danger',
          })),
      }),
    [attempts],
  );
  const last = attempts.find((attempt) => !answered(attempt) && attempt.responsePreview !== '');
  return (
    <>
      <p className="pc-detail-lead">{lead(delivery)}</p>
      {delivery.effectiveState === Delivery_State.PAUSED && <HoldNote delivery={delivery} />}
      {attempts.length > 0 && (
        <>
          <h3>{attempts.length > DRAWN ? `最近 ${DRAWN} 次尝试` : '每次尝试'}</h3>
          <Chart drawing={drawing} />
        </>
      )}
      {last !== undefined && delivery.state !== Delivery_State.DELIVERED && (
        <pre className="response-preview">{last.responsePreview}</pre>
      )}
      <dl className="info-grid">
        <InfoRow label="信">{delivery.subject || (delivery.canary ? '检查用的合成信' : '内容已删除')}</InfoRow>
        {delivery.sender && <InfoRow label="发件人">{delivery.sender}</InfoRow>}
        <InfoRow label="建立">{formatDate(timeOf(delivery.createTime))}</InfoRow>
        <InfoRow label="送到">{formatDate(timeOf(delivery.deliverTime))}</InfoRow>
        <InfoRow label="编号">
          <code>{idOf(delivery.name)}</code>
          <CopyButton value={idOf(delivery.name)} />
        </InfoRow>
      </dl>
    </>
  );
}

/** One delivery: how its attempts went, and the way to its own page, where it can be tried again. */
export function DeliveryDetail({ id, search, onClose }: { id: string; search: string; onClose: () => void }) {
  const view = useQuery({ queryKey: ['delivery', id], queryFn: () => loadDelivery(id) });
  return (
    <Detail
      title={view.data === undefined ? '一次投递' : `投到${deliveryTarget(view.data.delivery)}`}
      onClose={onClose}
    >
      {view.isPending ? (
        <Loading label="正在读取投递详情…" />
      ) : view.isError ? (
        <ErrorState error={view.error} retry={() => void view.refetch()} />
      ) : (
        <DeliveryBody view={view.data} />
      )}
      <Link className="text-link delivery-page-link" to={`/deliveries/${encodeURIComponent(id)}${search}`}>
        发出的内容、重试和取消 <ArrowRight size={14} />
      </Link>
    </Detail>
  );
}
