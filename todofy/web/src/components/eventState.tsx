import { eventErrors, eventStates, type MailEvent } from '../api/types';
import { EVENT_ERRORS, EVENT_STATES } from '../lib/labels';
import { Badge } from './ui';

/** A state's badge; a state this build does not know shows as unknown. */
export function StateBadge({ state }: { state: MailEvent['state'] }) {
  const name = eventStates.name(state);
  const { label, tone } = name === null ? { label: '未知状态', tone: 'neutral' as const } : EVENT_STATES[name];
  return <Badge tone={tone}>{label}</Badge>;
}

/** Where the Worker gives up: a mail waits for the owner, a canary just ends. */
const GIVEN_UP: ReadonlySet<string | null> = new Set(['failed_summary', 'ignored']);

/** What went wrong with an event, or null when nothing did (or it is a code this build does not know). */
export function eventError({ errorCode, state }: MailEvent) {
  const name = eventErrors.name(errorCode);
  if (name === null) return null;
  const { title, detail, gaveUp } = EVENT_ERRORS[name];
  return { name, title, detail: GIVEN_UP.has(eventStates.name(state)) ? (gaveUp ?? detail) : detail };
}
