/**
 * What the owner can say or do about one item: an answer to its question or word that a step is done, and three small
 * actions: a note, setting it aside, closing it. Each says in its dialog what will happen, and takes the passkey only
 * where Home asks for it (the item's `passkey_decisions`). How the last one ended stays on the page (`said`).
 */
import { DateField, dayOf, Segmented, shiftDay, TextArea } from '@ziyixi/ui-kit';
import { useState } from 'react';
import type { OpsItem } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { api, type Decision } from '../api/client';
import { askOf } from '../lib/items';
import { CLOSE_REASONS, plainNote } from '../lib/ops-labels';
import type { Reg } from '../lib/registry';
import { ActionMessage, attempt, ConfirmAction, type Outcome } from './OpsActions';
import { Card } from './ui';

interface Deciding {
  /** `M-17`, from the address. */
  readonly id: string;
  readonly item: OpsItem;
  /** Takes how a decision ended: the page keeps it, as the button goes away once the item is read again. */
  readonly tell: (outcome: Outcome | null) => void;
}

const NOTE_MAX = 500;
const REASON_OPTIONS = CLOSE_REASONS.map(({ reason, label }) => ({ value: reason, label }));

const decide =
  ({ id, item }: Deciding, decision: Omit<Decision, 'etag'>) =>
  (proof: string | null) =>
    attempt(() => api.decideOpsItem(id, { etag: item.etag, ...decision, ...(proof === null ? {} : { proof }) }));

/** The passkey's purpose for `decision`, when Home takes it only with one. */
const proving = ({ id, item }: Deciding, decision: 'yes' | 'close' | 'shelve') =>
  (item.passkey_decisions ?? []).includes(decision) ? { purpose: { kind: 'decide' as const, item: id, decision } } : {};

/** What only the owner can say or do, in full, with its two answers or its one word; nothing while nothing waits. */
export function AskCard({ reg, ...on }: Deciding & { readonly reg: Reg }) {
  const { item, tell } = on;
  const ask = askOf(reg, item);
  if (ask === null) return null;
  const can = (kind: OpsItem['decisions'][number]) => item.decisions.includes(kind);
  return (
    <Card id="ask" title={ask.question ? '要你回答' : '要你做一步'} level={2}>
      <p className="strong plain">{ask.text ?? '这一步只有你能做。'}</p>
      {ask.summary === null ? null : <p className="plain">{ask.summary}</p>}
      <p className="small muted">
        {ask.question ? '你不回答就当作「不行」，什么都不会做。' : '你做完之前，它会一直这样。做完了告诉 Home 一声。'}
      </p>
      <div className="cluster">
        {can('answer') ? (
          <>
            <ConfirmAction
              label="可以"
              title="回答：可以"
              variant="primary"
              {...proving(on, 'yes')}
              run={decide(on, { kind: 'answer', yes: true })}
              done="记下了，Claude 会照这个去做。"
              tell={tell}
            >
              <p>{ask.text}</p>
              <p className="small muted">你答「可以」，Claude 就去做这一件，不多做别的。</p>
            </ConfirmAction>
            <ConfirmAction
              label="不行"
              title="回答：不行"
              run={decide(on, { kind: 'answer', yes: false })}
              done="记下了，Claude 不会做这件，会另想办法。"
              tell={tell}
            >
              <p>{ask.text}</p>
              <p className="small muted">你答「不行」，Claude 不做这一件，会另想办法或写明只能这样。</p>
            </ConfirmAction>
          </>
        ) : null}
        {can('owner_done') ? (
          <ConfirmAction
            label="我做完了"
            title="这一步做完了"
            variant="primary"
            run={decide(on, { kind: 'owner_done' })}
            done="记下了，Home 会看它好没好。"
            tell={tell}
          >
            <p>Home 接着看它好没好。过一阵错误还在，这件事会再回来。</p>
          </ConfirmAction>
        ) : null}
      </div>
    </Card>
  );
}

function NoteAction(on: Deciding) {
  const [text, setText] = useState('');
  const note = plainNote(text);
  return (
    <ConfirmAction
      label="留一句话"
      title="给 Claude 留一句话"
      missing={note === null ? '先写一句话。' : null}
      run={decide(on, { kind: 'note', note: note ?? '' })}
      done="记下了，Claude 来修时会先看到。"
      tell={on.tell}
      fields={<TextArea label="你的话" value={text} rows={3} maxLength={NOTE_MAX} onChange={setText} />}
    >
      <p>Claude 来修这件事时会先看到。这件事接着归 Claude 管。</p>
    </ConfirmAction>
  );
}

/** The local midnight of the day chosen, never past Home's bound. */
function shelvedTo(day: string, max: string): string {
  return new Date(Math.min(new Date(`${day}T00:00:00`).getTime(), Date.parse(max))).toISOString();
}

function ShelveAction({ max, now, ...on }: Deciding & { readonly max: string; readonly now: Date }) {
  const [until, setUntil] = useState('');
  // Local days, as the day chosen becomes its local midnight: the first is tomorrow's, the last the bound's.
  const last = dayOf(new Date(max));
  return (
    <ConfirmAction
      label="先放着"
      title="先放着，到某天再说"
      {...proving(on, 'shelve')}
      missing={until === '' ? '先选一个日期。' : null}
      run={(proof) => decide(on, { kind: 'shelve', until: shelvedTo(until, max) })(proof)}
      done="放下了，到那天错误还在就会回来。"
      tell={on.tell}
      fields={
        <DateField label="放到" showLabel value={until} min={shiftDay(dayOf(now), 1)} max={last} onChange={setUntil} />
      }
    >
      <p>在那之前没有人修它，也不再提它。最晚放到 {last}。</p>
    </ConfirmAction>
  );
}

function CloseAction(on: Deciding) {
  const [reason, setReason] = useState<(typeof CLOSE_REASONS)[number]['reason']>('not_needed');
  return (
    <ConfirmAction
      label="关掉"
      title="关掉这件事"
      {...proving(on, 'close')}
      run={decide(on, { kind: 'close', reason })}
      done="关掉了，错误再变化时会重新打开。"
      tell={on.tell}
      fields={
        <div className="pc-form-row">
          <span className="pc-label">原因</span>
          <Segmented label="原因" options={REASON_OPTIONS} value={reason} onChange={setReason} />
        </div>
      }
    >
      <p>不再有人修它。错误再变化时，它会重新打开。</p>
    </ConfirmAction>
  );
}

/** The small actions that fit the item now, and how the last decision ended. */
export function ItemActions({ now, said, ...on }: Deciding & { readonly now: Date; readonly said: Outcome | null }) {
  const { decisions, shelve_until_max: max } = on.item;
  if (decisions.length === 0 && said === null) return null;
  return (
    <div className="stack">
      <div className="cluster">
        {decisions.includes('note') ? <NoteAction {...on} /> : null}
        {decisions.includes('shelve') && max !== null ? <ShelveAction {...on} max={max} now={now} /> : null}
        {decisions.includes('close') ? <CloseAction {...on} /> : null}
      </div>
      <ActionMessage message={said} />
    </div>
  );
}
