/**
 * How an item stands, in the words of 事项 (docs/design.md §11): what it costs the owner, who has it, and what is asked
 * of the owner. Everything comes from the item and its error's card. Pure functions.
 */
import type { OpsInbox, OpsItemSummary, OpsReport } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { Tone } from './labels';
import { nameOf, type Reg } from './registry';
import { cardOf, lossOf, OWNER_QUESTION, signalName } from './signals';

type Standing = Pick<OpsItemSummary, 'app' | 'code' | 'state' | 'active' | 'handler' | 'cause' | 'report'>;

const ENDED: ReadonlySet<OpsItemSummary['state']> = new Set(['closed', 'harmless']);

/** An item is over when it was closed or found harmless. */
export const itemOver = (item: Pick<OpsItemSummary, 'state'>): boolean => ENDED.has(item.state);

/** Whether the error went away: Home closes the item a few hours later. The owner's own question has no error. */
export const itemRecovered = (item: Pick<OpsItemSummary, 'active' | 'code'>): boolean =>
  !item.active && item.code !== OWNER_QUESTION;

/** Whether the item waits for the owner: a step only they can take, or a question of the repair run. */
export const waitsForOwner = (item: Pick<OpsItemSummary, 'handler' | 'state' | 'active' | 'code'>): boolean =>
  item.handler === 'owner' && item.state === 'new' && !itemRecovered(item);

/** How many of the open items wait for the owner: the count beside 事项 and in the reminders. */
export const ownerWaiting = (inbox: Pick<OpsInbox, 'items'>): number =>
  (inbox.items ?? []).filter(waitsForOwner).length;

const QUESTIONS: ReadonlySet<OpsReport['ask']> = new Set(['money', 'access', 'delete']);

/** Whether a report asks something (可以 or 不行) and not for a step. */
export const isQuestion = ({ ask }: Pick<OpsReport, 'ask'>): boolean => QUESTIONS.has(ask);

/** What the item asks of the owner. */
export interface Ask {
  /** A question takes 可以 or 不行, a step is taken. */
  readonly question: boolean;
  /** The question or the step itself; null when neither the report nor the card has one. */
  readonly text: string | null;
  /** What the repair run found, in its own words; null for a card's step. */
  readonly summary: string | null;
  readonly at: string;
}

/** The repair run's open question or step, else the step of the error's card; null while nothing waits for the owner. */
export function askOf(reg: Reg, item: Omit<OpsItemSummary, 'name'>): Ask | null {
  if (!waitsForOwner(item)) return null;
  const { report } = item;
  if (report?.result === 'ask' && report.answer === null)
    return { question: isQuestion(report), text: report.step, summary: report.summary, at: report.at };
  const step = cardOf(reg, item.app, item.code)?.owner_step ?? null;
  return { question: false, text: step, summary: null, at: item.opened_at };
}

/** The error an item follows from, by its app and its name. */
export const causeName = (reg: Reg, { app, code }: NonNullable<OpsItemSummary['cause']>): string =>
  `${nameOf(reg, app)}的「${signalName(reg, app, code)}」`;

const HARMLESS = '看过，不用改';

/** How an item that is over ended. */
function endOf(item: Standing): string {
  if (item.state === 'harmless') return HARMLESS;
  if (item.active) return '你关掉的';
  return item.report?.result === 'merged' ? 'Claude 修好了' : '已经恢复';
}

/** How the item stands in a word or two, for a dense line. */
export function itemWord(item: Standing): string {
  if (itemOver(item)) return endOf(item);
  if (item.state === 'shelved') return '先放着';
  if (itemRecovered(item)) return '刚恢复';
  return waitsForOwner(item) ? '等你' : '还没好';
}

/** One line on who has the item now, or how it ended. */
export function handlerLine(reg: Reg, item: Standing): string {
  if (itemOver(item)) return endOf(item);
  if (item.state === 'shelved') return '先放着';
  if (itemRecovered(item)) return '已经恢复，Home 再看几个小时就关掉';
  if (item.cause !== undefined) return `跟着${causeName(reg, item.cause)}一起好`;
  if (item.state === 'fixed_pending_verify') return repairedLine(item);
  if (item.handler === 'owner') return item.report !== undefined && isQuestion(item.report) ? '等你回答' : '要你做一步';
  if (item.handler === 'claude') return claudeLine(item);
  return item.state === 'in_progress' ? 'Home 正在重试' : 'Home 正在等它自己恢复';
}

function repairedLine({ handler }: Standing): string {
  if (handler === 'home') return 'Home 试过了，正在等它恢复';
  return `${handler === 'owner' ? '你做完了' : 'Claude 改好了'}，Home 在看它好没好`;
}

function claudeLine({ state, report }: Standing): string {
  if (state === 'in_progress') return 'Claude 在修';
  return report?.result === 'failed' ? 'Claude 上次没修好，会再来' : '等 Claude 来修';
}

/** The mark beside that line: the owner's turn stands out, what is over is quiet. */
export function handlerTone(item: Standing): Tone {
  if (itemOver(item) || item.state === 'shelved' || item.cause !== undefined) return 'neutral';
  if (itemRecovered(item)) return 'ok';
  return item.handler === 'owner' && item.state === 'new' ? 'warn' : 'info';
}

/** The open items as the page shows them, each in one part and in the order given. */
export interface OpenItems {
  readonly owner: readonly OpsItemSummary[];
  /** What the owner is missing now. */
  readonly now: readonly OpsItemSummary[];
  readonly rest: readonly OpsItemSummary[];
  /** The error went away and Home only watches it. */
  readonly recovered: readonly OpsItemSummary[];
}

type OpenPart = keyof OpenItems;

function partOf(reg: Reg, item: OpsItemSummary): OpenPart {
  if (itemRecovered(item)) return 'recovered';
  if (waitsForOwner(item)) return 'owner';
  return lossOf(reg, item.app, item.code) === 'now' ? 'now' : 'rest';
}

export function openItems(reg: Reg, items: readonly OpsItemSummary[]): OpenItems {
  const parts: Record<OpenPart, OpsItemSummary[]> = { owner: [], now: [], rest: [], recovered: [] };
  for (const item of items) parts[partOf(reg, item)].push(item);
  return parts;
}

/** What the error costs the owner, as a sentence; null for their own question, which costs nothing. */
export function lossSentence(reg: Reg, { app, code }: Pick<OpsItemSummary, 'app' | 'code'>): string | null {
  if (code === OWNER_QUESTION) return null;
  const card = cardOf(reg, app, code);
  if (card === undefined) return '还没有登记它有什么影响，Claude 会补上。';
  return card.loss_text === undefined ? '你不会察觉到什么。' : `${card.loss_text}。`;
}
