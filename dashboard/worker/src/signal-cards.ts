/**
 * The signal cards (docs/service-catalog.md "Signals"): what each error is called, what the owner loses, how long Home
 * waits, who repairs it, what causes it. They are written in the app.toml of the app that reports the error, in the
 * plugin.toml of a plugin it uses, or in dashboard/app.toml for Home's own findings; tools/service-catalog/catalog.py
 * writes them all to registry-signals.ts.
 */
import type { FlowDef, FlowPlan } from './registry-types.ts';

/** A code of a source: an entry id, `dashboard` or `cloudflare`; in a card, `*` stands for any entry. */
export interface SignalKey {
  readonly source: string;
  readonly code: string;
}

/** What the owner is missing: something now, something once it lasts, or nothing they would notice. */
export type Loss = 'now' | 'later' | 'nothing';

export interface SignalCard extends SignalKey {
  /** What people and agents see for the code. */
  readonly name: string;
  readonly loss: Loss;
  /** What that is; none for `nothing`. */
  readonly loss_text?: string;
  /** Who repairs it: it passes by itself, a ready operation, the repair run, or a step only the owner can take. */
  readonly repair: 'self' | 'op' | 'claude' | 'owner';
  /** How long Home waits before anyone acts; none for `self`, where nobody does. */
  readonly wait_minutes?: number;
  /** How long a repair may take to show, where that is longer than usual (items/cards.ts proofMs). */
  readonly proof_hours?: number;
  /** With `proof_hours`: the metrics that rise only when it fails again, which ends that wait at once. */
  readonly fails_again?: readonly string[];
  /** For `op`: the T1 operation, and the app that has it when that is not the card's own. */
  readonly op?: string;
  readonly op_app?: string;
  /** For `owner`: the smallest step. */
  readonly owner_step?: string;
  /** The errors this one follows from: while one of them is open, this one belongs to it. */
  readonly caused_by?: readonly SignalKey[];
  /** The stage that shows it, `<flow>/<stage>`; without one, only the app's own page does. */
  readonly stage?: string;
  /** Someone set a switch: shown as paused, never as a fault. */
  readonly held?: true;
  /** For whoever repairs it: where to look first. */
  readonly note?: string;
}

/** The sources that are no entry: any app's entry, the account's usage, and Home's own jobs and checks. */
export const ANY_SOURCE = '*';
export const HOME_SOURCES: readonly string[] = [ANY_SOURCE, 'cloudflare', 'dashboard'];

const indexed = new WeakMap<readonly SignalCard[], ReadonlyMap<string, SignalCard>>();
const heldBySource = new WeakMap<readonly SignalCard[], ReadonlyMap<string, ReadonlySet<string>>>();
const NONE_HELD: ReadonlySet<string> = new Set();

/** The card of a source's code: its own, else the one Home has for any app. */
export function cardOf(cards: readonly SignalCard[], source: string, code: string): SignalCard | undefined {
  let index = indexed.get(cards);
  if (index === undefined) {
    index = new Map(cards.map((card) => [`${card.source}/${card.code}`, card]));
    indexed.set(cards, index);
  }
  return index.get(`${source}/${code}`) ?? index.get(`${ANY_SOURCE}/${code}`);
}

/** The losses, what costs the owner most first. */
export const LOSS_RANK: Readonly<Record<Loss, number>> = { now: 0, later: 1, nothing: 2 };

/** What the owner misses by a source's code, as its card says; one without a card may be missed later. */
export function lossOf(cards: readonly SignalCard[], source: string, code: string): Loss {
  return cardOf(cards, source, code)?.loss ?? 'later';
}

/** The codes of a source that mean "held by a switch", by its own cards; asked for every entry of every overview. */
export function heldOf(cards: readonly SignalCard[], source: string): ReadonlySet<string> {
  let index = heldBySource.get(cards);
  if (index === undefined) {
    const held = Map.groupBy(
      cards.filter((card) => card.held === true),
      (card) => card.source,
    );
    index = new Map([...held].map(([from, own]) => [from, new Set(own.map((card) => card.code))]));
    heldBySource.set(cards, index);
  }
  return index.get(source) ?? NONE_HELD;
}

/** The flow with each stage's signals: the codes of its entry's cards that name the stage, in the cards' order. */
export function withSignals(flow: FlowPlan, cards: readonly SignalCard[]): FlowDef {
  return {
    ...flow,
    stages: flow.stages.map((stage) => {
      const own = cards.filter((card) => card.source === stage.entry && card.stage === `${flow.id}/${stage.id}`);
      const held = own.filter((card) => card.held === true).map((card) => card.code);
      return {
        ...stage,
        signals: own.map((card) => card.code),
        ...(held.length > 0 && { hold_signals: held }),
      };
    }),
  };
}
