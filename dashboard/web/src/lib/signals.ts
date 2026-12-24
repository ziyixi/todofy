/**
 * What an error is called and what to say about it, from its registered card (the registry's `signals`:
 * docs/service-catalog.md "Signals"). The page keeps no names of its own: a code without a card is 未登记的错误 with its
 * code.
 */
import type { RegistrySignalCard } from '../../../worker/src/api-types.ts';
import { GUARD_REASONS } from './labels';
import { entryOf, type Reg } from './registry';

const indexes = new WeakMap<Reg, ReadonlyMap<string, RegistrySignalCard>>();

/**
 * The card of a source's code: its own, else the one for any app. Home's own findings have the source `dashboard`, also
 * where its entry shows them. None from a Home older than the cards.
 */
export function cardOf(reg: Reg, source: string, code: string): RegistrySignalCard | undefined {
  let index = indexes.get(reg);
  if (index === undefined) {
    index = new Map((reg.signals ?? []).map((card) => [`${card.source}/${card.code}`, card]));
    indexes.set(reg, index);
  }
  const own = entryOf(reg, source)?.status_type === 'self' ? 'dashboard' : source;
  return index.get(`${own}/${code}`) ?? index.get(`*/${code}`);
}

/** The name every card of the code gives it, as a plugin's do in each app: an app without its own card has the same. */
function sharedName(reg: Reg, code: string): string | undefined {
  const names = new Set((reg.signals ?? []).filter((card) => card.code === code).map((card) => card.name));
  return names.size === 1 ? [...names][0] : undefined;
}

/** The code of an item the owner opened by asking something (worker guardrails/rules.ts): no error, so no card. */
export const OWNER_QUESTION = 'owner_question';

/** The name of a signal, of an entry's reason or of an item's code. */
export const signalName = (reg: Reg, source: string, code: string): string =>
  code === OWNER_QUESTION
    ? '你问的一件事'
    : (cardOf(reg, source, code)?.name ?? sharedName(reg, code) ?? `未登记的错误（${code}）`);

/** What an error costs the owner: something now, something later or nothing; `unknown` when no card says. */
export type Loss = RegistrySignalCard['loss'] | 'unknown';

/** The losses, the one to look at first first. */
export const LOSSES: readonly Loss[] = ['now', 'unknown', 'later', 'nothing'];

export const lossOf = (reg: Reg, source: string, code: string): Loss =>
  code === OWNER_QUESTION ? 'nothing' : (cardOf(reg, source, code)?.loss ?? 'unknown');

/** Why a part is held: the owner's own shed as the guard names it, else the signal that holds it. */
export const heldName = (reg: Reg, source: string, code: string): string =>
  Object.hasOwn(GUARD_REASONS, code) ? (GUARD_REASONS[code] as string) : signalName(reg, source, code);

/** What an error costs the owner, and what is left to them. */
export interface SignalHelp {
  /** Null when the owner would notice nothing. */
  readonly loss: string | null;
  /** The step only they can take, or that it passes by itself. Null while the item's own state says who is on it. */
  readonly next: string | null;
}

/** Null for a code without a card: no sentence fits every code. */
export function signalHelp(reg: Reg, source: string, code: string): SignalHelp | null {
  const card = cardOf(reg, source, code);
  if (card === undefined) return null;
  const step = card.repair === 'owner' && card.owner_step !== undefined ? `需要你：${card.owner_step}。` : null;
  return { loss: card.loss_text ?? null, next: card.repair === 'self' ? '会自己好，不用处理。' : step };
}
