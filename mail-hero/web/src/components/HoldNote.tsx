import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { Link } from 'react-router';
import type { Delivery } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type { Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { timeOf } from '../api/client';
import { endpointsQuery, settingsQuery } from '../api/queries';
import { blockWords } from './blocks';
import { formatDate } from './UI';

function targetHold(endpoint: Endpoint | undefined): string {
  if (endpoint?.blockedReason) {
    const until = timeOf(endpoint.blockExpireTime);
    return `${blockWords(endpoint.blockedReason)}，投递停着${until === null ? '' : `，${formatDate(until)} 再试`}。`;
  }
  // A blocked older version of the target, or a target that is gone, holds it too.
  return endpoint?.paused ? '目标已暂停，投递停着。' : '目标现在不收这次投递，投递停着。';
}

/** Why a delivery whose effective state is PAUSED is held, and the page where that is changed. */
export function HoldNote({ delivery }: { delivery: Delivery }) {
  const settings = useQuery(settingsQuery);
  const endpoints = useQuery(endpointsQuery);
  if (settings.data === undefined || endpoints.data === undefined) return null;
  const all = settings.data.effectiveSendPaused;
  return (
    <p className="hold-note">
      {all ? '全部投递都暂停了。' : targetHold(endpoints.data.find(({ name }) => name === delivery.endpoint))}
      <Link className="text-link" to={all ? '/settings' : '/endpoints'}>
        {all ? '看收件设置' : '看 Webhook 目标'} <ArrowRight size={14} />
      </Link>
    </p>
  );
}
