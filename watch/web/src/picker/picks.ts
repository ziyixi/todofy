/** The blocks picked on a page, and the watches they become. Pure functions. */
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { BlockSourceSchema, Watch_NotifyPolicy, WatchSchema, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { conditionOf, firstWhen, KINDS_OF, missing, SOURCE_KIND, triggerOf, type Condition } from './conditions.ts';
import type { Routine } from './fields.ts';
import { blockAt, kindOf, larger, type Kind, type Shot } from './geometry.ts';

export interface Pick {
  readonly index: number;
  readonly name: string;
  /** The owner typed the name: another block keeps it. */
  readonly named: boolean;
  readonly condition: Condition;
  /** The condition of the watch whose block is picked again. */
  readonly stored: Condition | null;
  /** The smaller blocks this one was made larger from, the last one last. */
  readonly inner: readonly number[];
}

/** Like a block's title (the Worker's blockTitle): letters, digits and spaces, too few to say anything. */
const NAME_MAX = 24;
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The page's own name: its title up to the sign that parts it from the site's, and up to a whole word. */
export function pageName({ title }: Shot): string {
  const letters = Array.from(plain(title.split(/\s+[-–—·•:]\s+|[|_]/u).find((part) => plain(part) !== '') ?? ''));
  const cut = letters.slice(0, NAME_MAX).join('');
  return letters.length > NAME_MAX && cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut;
}

/**
 * A block as it is first picked, told of at any change. Its name is its label; a block without one is named after its
 * page, unless another pick is (`taken`), because its own first words are what may change.
 */
export function pickOf(shot: Shot, index: number, taken: readonly string[] = []): Pick {
  const { kind, title, text } = blockAt(shot, index);
  const page = pageName(shot);
  const labelled = title !== '' && !plain(text).startsWith(title);
  const name = labelled || page === '' || taken.includes(page) ? title : page;
  return { index, name, named: false, condition: { kind, when: firstWhen(kind), arg: '' }, stored: null, inner: [] };
}

const fromDigit = (text: string) => text.slice(Math.max(0, text.search(/\d/)));

/** What a pick can be watched as: also as the number or date it was made larger from, while that comes first in it. */
export function kindsOf(shot: Shot, { index, inner }: Pick): readonly Kind[] {
  const { kind, text } = blockAt(shot, index);
  const [core] = inner.map((at) => blockAt(shot, at));
  const kinds = KINDS_OF[kind];
  if (core === undefined || (core.kind !== 'number' && core.kind !== 'date') || kinds.includes(core.kind)) return kinds;
  return fromDigit(text).startsWith(fromDigit(core.text)) ? [core.kind, ...kinds] : kinds;
}

/** The same watch on another block: its name if the owner gave it, and its condition where that block has one. */
export function moved(shot: Shot, pick: Pick, index: number, inner: readonly number[] = []): Pick {
  const page = pageName(shot);
  const fresh = { ...pickOf(shot, index, pick.name === page ? [] : [page]), inner };
  const keeps = kindsOf(shot, fresh).includes(pick.condition.kind);
  return {
    ...fresh,
    stored: pick.stored,
    ...(pick.named ? { name: pick.name, named: true } : {}),
    ...(keeps ? { condition: pick.condition } : {}),
  };
}

/** One step up to the block around it; null: there is none. */
export function widened(shot: Shot, pick: Pick): Pick | null {
  const index = larger(shot, pick.index);
  return index < 0 ? null : moved(shot, pick, index, [...pick.inner, pick.index]);
}

/** One step back down; null: it was not made larger. */
export function narrowed(shot: Shot, pick: Pick): Pick | null {
  const index = pick.inner.at(-1);
  return index === undefined ? null : moved(shot, pick, index, pick.inner.slice(0, -1));
}

/** What a stored watch of a block is, to pick its block again. */
export function storedPick(shot: Shot, watch: Watch, index: number): Pick {
  const kind = watch.source?.block === undefined ? 'text' : kindOf(watch.source.block);
  const condition = conditionOf(kind, watch.trigger);
  return moved(shot, { index, name: watch.displayName, named: true, condition, stored: condition, inner: [] }, index);
}

/**
 * The stored condition where a pick is surely the watch's own block, or made larger from it: only there may it stay as it
 * is stored. The side a number is waited for from is that block's; another block's own number says which side it is.
 */
function kept(shot: Shot, { index, inner, stored }: Pick): Condition | null {
  return shot.sure && [index, ...inner].some((at) => at === shot.found[0]) ? stored : null;
}

/** What still stops a pick from being saved, in words; null: nothing. */
export function unfinished(shot: Shot, pick: Pick): string | null {
  if (pick.name.trim() === '') return '起个名字';
  return missing(pick.condition, blockAt(shot, pick.index).text, kept(shot, pick));
}

export const FIRST_ROUTINE: Routine = { minutes: 60, task: false };

/** How a stored watch is looked at and told of; what the choices do not cover is null and stays as it is. */
export function routineOf({ checkIntervalMinutes, notifyPolicy }: Watch): Routine {
  const minutes = checkIntervalMinutes === 0 ? 360 : checkIntervalMinutes;
  const told = { [Watch_NotifyPolicy.NONE]: false, [Watch_NotifyPolicy.URGENT]: true } as Readonly<
    Partial<Record<Watch_NotifyPolicy, boolean>>
  >;
  return { minutes: [60, 360, 1440].includes(minutes) ? minutes : null, task: told[notifyPolicy] ?? null };
}

type WatchInit = Omit<MessageInitShape<typeof WatchSchema>, '$typeName'>;

/** The fields of a watch that a routine sets. */
export function routineInit({ minutes, task }: Routine): WatchInit {
  return {
    ...(minutes === null ? {} : { checkIntervalMinutes: minutes }),
    ...(task === null ? {} : { notifyPolicy: task ? Watch_NotifyPolicy.URGENT : Watch_NotifyPolicy.NONE }),
  };
}

/** The fields of a watch that a pick sets; a condition that was kept as stored leaves the trigger out. */
export function pickInit(shot: Shot, pick: Pick): WatchInit {
  const { name, condition } = pick;
  const block = blockAt(shot, pick.index);
  const trigger = triggerOf(condition, block.text, kept(shot, pick));
  const source = create(BlockSourceSchema, block.source);
  source.kind = SOURCE_KIND[condition.kind];
  return { displayName: name.trim(), source: { block: source }, ...(trigger === undefined ? {} : { trigger }) };
}

/** The update mask of exactly the fields in `init`, and the etag. */
export function maskOf(init: WatchInit): string[] {
  const names: Readonly<Record<string, string>> = {
    displayName: 'display_name',
    source: 'source',
    trigger: 'trigger',
    checkIntervalMinutes: 'check_interval_minutes',
    notifyPolicy: 'notify_policy',
  };
  return [...Object.keys(init).flatMap((field) => names[field] ?? []), 'etag'];
}
