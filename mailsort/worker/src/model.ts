/**
 * Rows of MailsortState's SQLite (store.ts) as the generated messages of mailsort.ui.v2, for the owner API (api.ts).
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Label_GmailState, Label_Problem, LabelSchema, type Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { LedgerEntry_State, LedgerEntrySchema, type LedgerEntry } from '@ziyixi/proto/mailsort/ui/v2/review_pb';
import { Mode } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import type { ModeName } from './env.ts';
import type { LabelRow, LedgerRow } from './store.ts';

const ts = (ms: number | null) => (ms === null ? undefined : timestampFromMs(ms));

export const labelName = (id: string) => `labels/${id}`;

/** A label reference, or '' for none. */
export const labelRef = (id: string | null) => (id === null || id === '' ? '' : labelName(id));

const GMAIL_STATES = {
  pending: Label_GmailState.PENDING,
  linked: Label_GmailState.LINKED,
  missing: Label_GmailState.MISSING,
} as const;

/** A label's Gmail state; a pending one whose path is the name of a Gmail label not its own says so. */
function gmailState(row: LabelRow): Label_GmailState {
  if (row.gmail_state === 'pending' && row.gmail_name_taken === 1) return Label_GmailState.NAME_TAKEN;
  return GMAIL_STATES[row.gmail_state];
}

export function labelMessage(row: LabelRow): Label {
  return create(LabelSchema, {
    name: labelName(row.id),
    displayName: row.display_name,
    description: row.description,
    enabled: row.enabled === 1,
    gmailLabelId: row.gmail_id ?? '',
    gmailState: gmailState(row),
    descriptionVersion: row.desc_version,
    createTime: ts(row.create_time),
    updateTime: ts(row.update_time),
    etag: row.etag,
    keepInInbox: row.keep_in_inbox === 1,
    problem:
      row.problem === 'invalid_name'
        ? Label_Problem.INVALID_NAME
        : row.problem === 'has_children'
          ? Label_Problem.HAS_CHILDREN
          : Label_Problem.UNSPECIFIED,
  });
}

/** The ledger's internal `undo_intended` shows as APPLIED: the label is still on the mail until the undo runs. */
const LEDGER_STATES = {
  intended: LedgerEntry_State.INTENDED,
  applied: LedgerEntry_State.APPLIED,
  failed: LedgerEntry_State.FAILED,
  undo_intended: LedgerEntry_State.APPLIED,
  undone: LedgerEntry_State.UNDONE,
} as const;

/** A ledger row with what the owner needs to tell the entry apart: whether it can be undone, and the mail's text. */
export interface LedgerView {
  readonly undoable: boolean;
  /** The decision's masked subject and sender, null once its content was cleared. */
  readonly subject: string | null;
  readonly sender: string | null;
}

export function ledgerMessage(row: LedgerRow, view: LedgerView): LedgerEntry {
  return create(LedgerEntrySchema, {
    name: `ledgerEntries/${row.id}`,
    messageId: row.message_id,
    label: labelName(row.label_id),
    archived: row.archived === 1,
    origin: row.origin,
    state: LEDGER_STATES[row.state],
    createTime: ts(row.create_time),
    applyTime: ts(row.apply_time),
    undoTime: ts(row.undo_time),
    undoable: view.undoable,
    subject: view.subject ?? '',
    sender: view.sender ?? '',
  });
}

export const MODES: Readonly<Record<ModeName, Mode>> = { off: Mode.OFF, shadow: Mode.SHADOW, live: Mode.LIVE };

export function modeName(mode: Mode): ModeName | null {
  return mode === Mode.OFF ? 'off' : mode === Mode.SHADOW ? 'shadow' : mode === Mode.LIVE ? 'live' : null;
}
