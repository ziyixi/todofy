import { bars, tookWords } from '@ziyixi/ui-charts';
import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { useEvent } from '../api/queries';
import { eventStates, idOf, iso, type MailEvent } from '../api/types';
import { eventError } from '../components/eventState';
import { CopyButton, ErrorPanel, Facts, Loading, Time } from '../components/ui';
import { eventSteps, eventTook, eventWords } from '../lib/events';
import { formatTime } from '../lib/format';

/** The steps drawn at most: one that is tried again for a week has many more. */
const DRAWN = 12;

/** What became of the mail, in a sentence. */
function lead(event: MailEvent): string {
  const took = eventTook(event);
  const count = event.transitions.filter(({ state }) => eventStates.name(state) === 'summarizing').length;
  const tries = count === 0 ? '还没有写过' : `写了 ${count} 次`;
  if (took !== null) return `摘要写好了，收到以后用了 ${tookWords(took)}，${tries}。`;
  const next = iso(event.nextAttemptTime);
  return `${eventWords(event)}，${tries}${next === null ? '' : `，下一次在 ${formatTime(next)}`}。`;
}

function EventBody({ event }: { event: MailEvent }) {
  const steps = useMemo(() => eventSteps(event), [event]);
  const drawing = useMemo(() => bars({ label: '每一步用了多久', parts: steps.slice(-DRAWN) }), [steps]);
  const error = eventError(event.errorCode);
  const id = idOf(event.name);
  return (
    <div className="stack">
      <p className="pc-detail-lead">{lead(event)}</p>
      {steps.length > 0 ? (
        <section>
          <h3>{steps.length > DRAWN ? `最近 ${DRAWN} 步` : '每一步用了多久'}</h3>
          <Chart drawing={drawing} />
        </section>
      ) : null}
      {error ? <p>{error.detail}。</p> : null}
      {event.summary ? (
        <section>
          <h3>摘要</h3>
          <p className="pre">{event.summary}</p>
        </section>
      ) : null}
      <Facts
        items={[
          ['发件人', event.sender || '—'],
          ['收到', <Time key="r" value={iso(event.receiveTime)} />],
          ['模型', event.summaryModel ? <code key="m">{event.summaryModel}</code> : '—'],
          [
            '编号',
            <span className="inline-copy" key="id">
              <code className="wrap">{id}</code>
              <CopyButton value={id} label="编号" />
            </span>,
          ],
        ]}
      />
      <p>
        <Link className="link" to={`/events/${id}`}>
          {event.allowedActions.length > 0 ? '重试、放弃和全部经过' : '全部经过'}
        </Link>
      </p>
    </div>
  );
}

/** One event over the list: how its summary went, and the way to its own page. */
export function EventWindow({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useEvent(id);
  return (
    <Detail title={query.data?.subject || '一封信'} onClose={onClose}>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <EventBody event={query.data} />
      )}
    </Detail>
  );
}
