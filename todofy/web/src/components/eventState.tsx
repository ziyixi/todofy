import { eventErrors, eventStates, type MailEvent } from '../api/types';
import { EVENT_ERRORS, EVENT_STATES } from '../lib/labels';
import { Badge } from './ui';

/** A state's badge; a state this build does not know shows as unknown. */
export function StateBadge({ state }: { state: MailEvent['state'] }) {
  const name = eventStates.name(state);
  const { label, tone } = name === null ? { label: '未知状态', tone: 'neutral' as const } : EVENT_STATES[name];
  return <Badge tone={tone}>{label}</Badge>;
}

/** The copy of an event's error code, or null when it has none (or one this build does not know). */
export function eventError(code: MailEvent['errorCode']) {
  const name = eventErrors.name(code);
  return name === null ? null : { name, ...EVENT_ERRORS[name] };
}
