/**
 * Home's setting `private_signals`: the cards of the errors its private apps can report (signal-cards.ts). A public
 * app's stand in registry-signals.ts; a private app's would publish what can go wrong there, so the Settings workflow
 * writes them beside the ops policy, from the same private commit (tools/service-catalog/signals.py). It is always
 * whole: a text with a card Home cannot use is refused, and the last one stays in force.
 */
import { SettingRefused } from '@ziyixi/settings-kit';
import { STEP_MAX } from './items/schema.ts';
import { isOpsCode } from './ops-client.ts';
import type { RegistryDef } from './registry-types.ts';
import { cardOf, type SignalCard, type SignalKey } from './signal-cards.ts';

/** The text's bound, the generator's too. */
export const PRIVATE_SIGNALS_MAX_BYTES = 256 * 1024;
export const PRIVATE_SIGNALS_ERROR = 'PRIVATE_SIGNALS_INVALID';

/** A private app's card also names the public cards that follow from it: theirs cannot name it as a cause. */
type PrivateCard = SignalCard & { readonly explains?: readonly SignalKey[] };

const LOSSES: readonly unknown[] = ['now', 'later', 'nothing'];
const REPAIRS: readonly unknown[] = ['self', 'op', 'claude', 'owner'];
const TEXT_MAX = 300;
const WAIT_MAX_MINUTES = 7 * 24 * 60;
const PROOF_MAX_HOURS = 40 * 24;

function need(valid: boolean): asserts valid {
  if (!valid) throw new Error(PRIVATE_SIGNALS_ERROR);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isWhole = (value: unknown, least: number, most: number): boolean =>
  Number.isInteger(value) && Number(value) >= least && Number(value) <= most;
const isText = (value: unknown, max = TEXT_MAX): boolean =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const isKey = (value: unknown): boolean =>
  record(value) &&
  Object.keys(value).sort().join() === 'code,source' &&
  typeof value.source === 'string' &&
  typeof value.code === 'string' &&
  isOpsCode(value.code);
const isCodes = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((code) => typeof code === 'string' && isOpsCode(code));
const isKeys = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every(isKey);

/** Each field a card may have, whether its value is one, and whether every card has it. */
const FIELDS: Readonly<Record<keyof PrivateCard, readonly [valid: (value: unknown) => boolean, required?: true]>> = {
  source: [isText, true],
  code: [(value) => typeof value === 'string' && isOpsCode(value), true],
  name: [isText, true],
  loss: [(value) => LOSSES.includes(value), true],
  repair: [(value) => REPAIRS.includes(value), true],
  loss_text: [isText],
  wait_minutes: [(value) => isWhole(value, 0, WAIT_MAX_MINUTES)],
  proof_hours: [(value) => isWhole(value, 1, PROOF_MAX_HOURS)],
  fails_again: [isCodes],
  op: [isText],
  op_app: [isText],
  // The ops calls carry no longer one.
  owner_step: [(value) => isText(value, STEP_MAX)],
  caused_by: [isKeys],
  explains: [isKeys],
  // A flow's stages are public.
  stage: [() => false],
  held: [(value) => value === true],
  note: [isText],
};

/** One card of the text: known fields, and with its loss and its repair what each of them needs. */
function isCard(value: unknown): value is PrivateCard {
  if (!record(value) || !Object.keys(value).every((name) => Object.hasOwn(FIELDS, name))) return false;
  const fields = Object.entries(FIELDS);
  if (!fields.every(([name, [valid, required]]) => (name in value ? valid(value[name]) : required !== true)))
    return false;
  const { loss, repair } = value;
  return (
    (loss === 'nothing') === !('loss_text' in value) &&
    (loss !== 'nothing' || repair === 'self') &&
    (repair === 'op') === 'op' in value &&
    (repair === 'owner') === 'owner_step' in value &&
    (repair === 'self') === !('wait_minutes' in value) &&
    'proof_hours' in value === 'fails_again' in value &&
    (repair !== 'self' || !('proof_hours' in value))
  );
}

/** Whether no card leads back to itself through its causes. `*` names the same app's own code, which is Home's. */
function endsSomewhere(cards: readonly SignalCard[]): boolean {
  const done = new Set<SignalCard>();
  const visit = (card: SignalCard, path: readonly SignalCard[]): boolean => {
    if (path.includes(card)) return false;
    if (done.has(card)) return true;
    const causes = (card.caused_by ?? []).flatMap(({ source, code }) => cardOf(cards, source, code) ?? []);
    if (!causes.every((cause) => visit(cause, [...path, card]))) return false;
    done.add(card);
    return true;
  };
  return cards.every((card) => visit(card, []));
}

const keyOf = ({ source, code }: SignalKey): string => `${source}/${code}`;

/** `registry` with the cards of a published text (`{"cards":[...],"version":1}`) beside its own. */
export function withPrivateSignals(registry: RegistryDef, body: string): RegistryDef {
  if (new TextEncoder().encode(body).byteLength > PRIVATE_SIGNALS_MAX_BYTES) throw new SettingRefused('limit_exceeded');
  const value: unknown = JSON.parse(body);
  need(record(value) && Object.keys(value).sort().join() === 'cards,version');
  const { cards, version } = value;
  need(version === 1 && Array.isArray(cards) && cards.every(isCard));
  const known = new Set(registry.signals.map(keyOf));
  const shown = new Set(registry.signals.map(({ source }) => source));
  const sources = new Set(registry.entries.map(({ id }) => id).filter((id) => !shown.has(id)));
  const followers = new Map<string, SignalKey[]>();
  const added = cards.map(({ explains = [], ...card }: PrivateCard): SignalCard => {
    need(sources.has(card.source) && !known.has(keyOf(card)));
    known.add(keyOf(card));
    for (const follower of explains) {
      need(registry.signals.some((one) => keyOf(one) === keyOf(follower)));
      const causes = followers.get(keyOf(follower)) ?? [];
      followers.set(keyOf(follower), [...causes, { source: card.source, code: card.code }]);
    }
    return card;
  });
  const signals = [
    ...registry.signals.map((card) => {
      const causes = followers.get(keyOf(card));
      return causes === undefined ? card : { ...card, caused_by: [...(card.caused_by ?? []), ...causes] };
    }),
    ...added,
  ];
  need(added.every(({ caused_by = [] }) => caused_by.every(({ source, code }) => cardOf(signals, source, code))));
  need(endsSomewhere(signals));
  return { ...registry, signals };
}
