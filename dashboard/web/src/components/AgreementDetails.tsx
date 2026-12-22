/** What 约定 opens: one agreement (every wording and who reads it), or everything about one subject. */
import {
  clock,
  fitText,
  monthDay,
  timeline,
  type Colour,
  type TimelineLane,
  type TimelineRun,
} from '@ziyixi/ui-charts';
import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { Agreement, ReadSchedulesResponse } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import {
  AGREEMENT_KIND_WORDS,
  currentText,
  dayOf,
  kindOfAgreement,
  subjectsOf,
  termsOf,
  type AgreementKind,
  type Term,
} from '../lib/agreements';
import { dayStart, nextDay, startsBetween } from '../lib/schedules';
import { DetailRows } from './DetailRows';

const DAY_MS = 86_400_000;
/** A wording ends just before the next one begins, so two bars never read as one. */
const SEAM_MS = DAY_MS / 4;
const LEAST_DAYS = 14;
const MOST_DAYS = 60;
/** Room for the current wording at the right edge of its lane. */
const NOTE_WIDTH = 130;

export const AGREEMENT_COLOURS: Readonly<Record<AgreementKind, Colour>> = {
  preference: 1,
  decision: 5,
  in_progress: 3,
};

/** Which window is open: an agreement's, by its key, or a subject's. */
export type OpenedAgreement = { readonly key: string } | { readonly subject: string };
export type OpenAgreement = (opened: OpenedAgreement) => void;

/** Where a chart of `agreements` starts: at the first wording, within two weeks and two months ago. */
export function chartStart(agreements: readonly Agreement[], now: number): number {
  const first = Math.min(now, ...agreements.flatMap((each) => termsOf(each, now).map((term) => term.from)));
  return Math.max(dayStart(now, MOST_DAYS), Math.min(dayStart(now, LEAST_DAYS), first));
}

function runOf(agreement: Agreement, term: Term, pick?: () => void): TimelineRun {
  const since = `${monthDay(term.from)} 起`;
  return {
    from: term.from,
    to: term.current ? term.to : Math.max(term.from, term.to - SEAM_MS),
    colour: term.current ? AGREEMENT_COLOURS[kindOfAgreement(agreement)] : 'neutral',
    tip: {
      title: agreement.title,
      rows: [{ name: '', value: term.version.text }],
      note: term.current ? `${since}，现在算数` : `${since}，到 ${monthDay(term.to)}`,
    },
    ...(pick === undefined ? {} : { pick }),
  };
}

/** A lane for each agreement, with its current wording at the right edge. */
export function agreementLanes(agreements: readonly Agreement[], now: number, open: OpenAgreement): TimelineLane[] {
  return agreements.map((agreement) => {
    const pick = () => open({ key: agreement.key });
    return {
      name: agreement.title,
      note: fitText(currentText(agreement), NOTE_WIDTH, 11),
      pick,
      runs: termsOf(agreement, now).map((term) => runOf(agreement, term, pick)),
    };
  });
}

/** One dot for each day a task of the assistant started since the wording was written down: each start reads it. */
function readings(agreement: Agreement, registry: ReadSchedulesResponse | undefined, now: number): TimelineLane[] {
  const written = agreement.versions.at(-1)?.recorded_at;
  if (registry === undefined || written === undefined || agreement.state !== 'in_force') return [];
  const runs: TimelineRun[] = [];
  for (let day = Math.max(dayStart(now, 27), dayStart(Date.parse(written))); day <= now; day = nextDay(day)) {
    const count = startsBetween(registry, Math.max(day, Date.parse(written)), nextDay(day));
    if (count === 0) continue;
    const noon = Math.min(now, day + DAY_MS / 2);
    const tip = { title: monthDay(day), rows: [{ name: '开工前读过', value: `${count} 次` }] };
    runs.push({ from: noon, to: noon, colour: 'ok', size: 4, tip });
  }
  return runs.length === 0 ? [] : [{ name: '开工前读过', runs }];
}

const SOURCE_WORDS: Readonly<Record<string, string>> = { owner: '你说的', review: '每周对账时补记的' };

function stateWords(agreement: Agreement): string {
  if (agreement.state === 'expired') return '已经到期，不算数了';
  if (agreement.state === 'retired') return '已经收回，不算数了';
  return agreement.expires_on === null ? '不会到期' : `${monthDay(dayOf(agreement.expires_on))} 之后`;
}

function AgreementDetail({
  agreement,
  registry,
  now,
}: {
  agreement: Agreement;
  registry: ReadSchedulesResponse | undefined;
  now: number;
}) {
  const terms = termsOf(agreement, now);
  const last = agreement.versions.at(-1);
  const drawing = useMemo(
    () =>
      timeline({
        label: `${agreement.title}改过几回`,
        from: chartStart([agreement], now),
        to: now,
        laneHeight: 28,
        lanes: [
          ...termsOf(agreement, now).map((term) => ({ name: term.version.text, runs: [runOf(agreement, term)] })),
          ...readings(agreement, registry, now),
        ],
      }),
    [agreement, registry, now],
  );
  if (last === undefined) return null;
  const reads = agreement.audiences.includes('newsletter');
  const earlier = terms.filter((term) => term.version !== last).reverse();
  return (
    <>
      <p className="pc-detail-lead">
        {agreement.state === 'in_force' ? '现在算数的是' : '最后一次的说法是'}：{last.text}
        。横条是每种说法管用的那段时间。
      </p>
      <Chart drawing={drawing} />
      <div className="pc-detail-columns">
        <div>
          <h3>怎么来的</h3>
          {last.quote === '' ? null : <p className="pc-detail-lead">「{last.quote}」</p>}
          <DetailRows
            items={[
              ['哪天定的', monthDay(dayOf(last.decided_on))],
              ['哪天记下的', `${monthDay(Date.parse(last.recorded_at))} ${clock(Date.parse(last.recorded_at))}`],
              ['谁说的', SOURCE_WORDS[last.source] ?? last.source],
              ['算哪一类', AGREEMENT_KIND_WORDS[kindOfAgreement(agreement)]],
              ['什么时候到期', stateWords(agreement)],
            ]}
          />
        </div>
        <div>
          <h3>以前的说法</h3>
          {earlier.length === 0 ? (
            <p className="pc-detail-lead">没改过。</p>
          ) : (
            <DetailRows items={earlier.map((term) => [term.version.text, `到 ${monthDay(term.to)}`])} />
          )}
          <h3>谁能读到</h3>
          <DetailRows
            items={[
              ['助理', '每次开工前'],
              ['每日简报', reads ? '每天写之前' : '不给'],
            ]}
          />
        </div>
      </div>
    </>
  );
}

function SubjectDetail({
  agreements,
  now,
  open,
}: {
  agreements: readonly Agreement[];
  now: number;
  open: OpenAgreement;
}) {
  const drawing = useMemo(
    () =>
      timeline({
        label: '这一类从哪天起算数',
        from: chartStart(agreements, now),
        to: now,
        laneHeight: 28,
        lanes: agreementLanes(agreements, now, open),
      }),
    [agreements, now, open],
  );
  return (
    <>
      <Chart drawing={drawing} />
      <h3>现在算数的</h3>
      <DetailRows
        items={agreements.map((agreement) => [
          `${agreement.title}：${currentText(agreement)}`,
          `${monthDay(dayOf(agreement.versions.at(-1)?.decided_on ?? ''))} 起`,
        ])}
      />
    </>
  );
}

/** The one window over the page: picking inside it changes its content. */
export function AgreementWindow({
  agreements,
  registry,
  opened,
  now,
  open,
  onClose,
}: {
  agreements: readonly Agreement[];
  registry: ReadSchedulesResponse | undefined;
  opened: OpenedAgreement;
  now: number;
  open: OpenAgreement;
  onClose: () => void;
}) {
  if ('subject' in opened) {
    const subject = subjectsOf(agreements, now).find((each) => each.name === opened.subject);
    if (subject === undefined) return null;
    return (
      <Detail title={`${subject.name}，${subject.agreements.length} 条`} onClose={onClose}>
        <SubjectDetail agreements={subject.agreements} now={now} open={open} />
      </Detail>
    );
  }
  const agreement = agreements.find((each) => each.key === opened.key);
  if (agreement === undefined) return null;
  return (
    <Detail title={agreement.title} onClose={onClose}>
      <AgreementDetail agreement={agreement} registry={registry} now={now} />
    </Detail>
  );
}
