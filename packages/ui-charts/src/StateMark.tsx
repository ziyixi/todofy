import { STATE_WORDS, type State } from './words.ts';

/** The shape that says how something stands; its word is for screen readers. */
export function StateMark({ state = 'ok' }: { state?: State }) {
  return <i className="pc-state" data-state={state} role="img" aria-label={STATE_WORDS[state]} />;
}
