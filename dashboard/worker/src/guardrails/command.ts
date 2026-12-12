/**
 * The owner's direct commands through `/ops-owner` (`ops_command`, docs/design.md §14, DESIGN 4.2 #8): tightening only.
 *
 * - `switch`: a switch to a value; only down through a connection (up is Home's, with the passkey).
 * - `tighten`: one of the policy's whitelisted operations (`ops_command.ops`), all of which expire: its end, asked as
 *   hours or as a time, becomes an absolute time capped at the lower of the operation's own bound and the policy's
 *   pause cap. An operation outside the whitelist is not run (a T2 one becomes a proposal in a later release).
 * - `undo`: of a change still in effect that was made through `/ops` or `/ops-owner`; one made on Home only Home undoes.
 * - `owner_question`: an item for the next round to diagnose, with the owner's words as a note marked as relayed.
 * - `usage_window`: Home's own window of expected usage (its operation `usage_window`, every line, no amount) for hours
 *   or until a time: the tightening of that operation, by its own name.
 *
 * Parsing only: the command's shape and formats, nothing about whether it may run (gate.ts).
 */
import { isCode, isId, isSource, isText, NOTE_MAX } from '../items/schema.ts';
import { HOUR_MS, parseTimestamp } from '../time.ts';
import { SWITCH_ORDER, type SwitchName, type SwitchValue } from './switches.ts';

export type OwnerCommand =
  | { readonly kind: 'switch'; readonly switch: SwitchName; readonly to: SwitchValue }
  | {
      readonly kind: 'tighten';
      readonly app: string;
      readonly op: string;
      readonly until: { readonly hours: number } | { readonly at: number };
    }
  | { readonly kind: 'undo'; readonly change_id: string }
  | { readonly kind: 'owner_question'; readonly app: string; readonly note: string }
  | { readonly kind: 'usage_window'; readonly until: { readonly hours: number } | { readonly at: number } };

function plain(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
    ? (value as Record<string, unknown>)
    : null;
}

/** The object when its keys are exactly `required` and at most `optional`. */
function shaped(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  const object = plain(value);
  if (object === null) return null;
  const keys = Object.keys(object);
  return required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
    ? object
    : null;
}

/** The longest end a command names, in hours: beyond any cap, so arithmetic stays finite. */
const HOURS_MAX = 24 * 400;

/** A tightening's end: exactly one of `hours` (1 to HOURS_MAX) and `until` (a timestamp), or null. */
function endOf(object: Record<string, unknown>): { readonly hours: number } | { readonly at: number } | null {
  const { hours, until } = object;
  if ((hours === undefined) === (until === undefined)) return null;
  if (hours !== undefined)
    return typeof hours === 'number' && Number.isSafeInteger(hours) && hours >= 1 && hours <= HOURS_MAX
      ? { hours }
      : null;
  const at = parseTimestamp(until);
  return at === null ? null : { at };
}

/** A `switch` command: a switch and one of its values. */
function switchCommand(value: unknown): OwnerCommand | null {
  const object = shaped(value, ['kind', 'switch', 'to']);
  const name = object?.switch;
  if (name !== 'agent_mode' && name !== 'mcp_command') return null;
  const to = object?.to;
  return typeof to === 'string' && (SWITCH_ORDER[name] as readonly string[]).includes(to)
    ? { kind: 'switch', switch: name, to: to as SwitchValue }
    : null;
}

/** A `tighten` command: an app's operation and the tightening's end. */
function tightenCommand(value: unknown): OwnerCommand | null {
  const object = shaped(value, ['kind', 'app', 'op'], ['hours', 'until']);
  if (object === null || !isSource(object.app) || !isCode(object.op)) return null;
  const end = endOf(object);
  return end === null ? null : { kind: 'tighten', app: object.app, op: object.op, until: end };
}

/** A command of the closed shapes, or null. */
export function parseCommand(value: unknown): OwnerCommand | null {
  const kind = plain(value)?.kind;
  switch (kind) {
    case 'switch':
      return switchCommand(value);
    case 'tighten':
      return tightenCommand(value);
    case 'undo': {
      const object = shaped(value, ['kind', 'change_id']);
      return object !== null && isId(object.change_id) ? { kind, change_id: object.change_id } : null;
    }
    case 'owner_question': {
      const object = shaped(value, ['kind', 'app', 'note']);
      return object !== null && isSource(object.app) && isText(object.note, NOTE_MAX, true)
        ? { kind, app: object.app, note: object.note }
        : null;
    }
    case 'usage_window': {
      const object = shaped(value, ['kind'], ['hours', 'until']);
      const end = object === null ? null : endOf(object);
      return end === null ? null : { kind, until: end };
    }
    default:
      return null;
  }
}

/**
 * A tightening command's end at `now`: the asked end, capped at `boundHours` from now (the lower of the operation's
 * and the policy's); null when it is not after `now`.
 */
export function cappedUntil(
  asked: { readonly hours: number } | { readonly at: number },
  boundHours: number,
  now: number,
): number | null {
  const end = 'hours' in asked ? now + asked.hours * HOUR_MS : asked.at;
  return end <= now ? null : Math.min(end, now + boundHours * HOUR_MS);
}
