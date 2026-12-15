import { Check, CircleCheck, Flag, Inbox, Mail, Trash2 } from 'lucide-react';
import { Button, IconButton } from '@ziyixi/ui-kit';
import type { MailCategory } from '@ziyixi/proto/tasks/ui/v1/mail_pb';
import type { MailItem } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { mailReceivedLabel } from '../ui-spec';

export type MailSummary = { loading?: boolean; text?: string; error?: string };
type Choice = { category: MailCategory; label: { title: string } };
/** A category's flag colour by its priority, as PriorityPicker colours them (styles.css --tasks-*). */
const FLAG_COLORS = ['', 'var(--tasks-red)', 'var(--tasks-orange)', 'var(--tasks-blue)', 'var(--tasks-grey)'];

// ui: mail/row
/**
 * A mail as the Mac draws it: an envelope tile (a check once it is a task), the title and brief, and the day it came;
 * a pointer or the focus over a closed row swaps the day for quick Create task and Delete. Opened, the row becomes a
 * card with the summary and the actions.
 */
export function MailRow({
  item,
  choices,
  expanded,
  summary,
  busy,
  saving,
  pendingCategory,
  onToggle,
  onRetrySummary,
  onFile,
  onDelete,
}: {
  item: MailItem;
  choices: Choice[];
  expanded: boolean;
  summary?: MailSummary;
  busy: boolean;
  saving: boolean;
  pendingCategory?: string;
  onToggle: () => void;
  onRetrySummary: () => void;
  onFile: (category?: MailCategory) => void;
  onDelete: () => void;
}) {
  const title = item.title || '(No subject)';
  const linked = Boolean(item.taskId);
  return (
    <li className="native-mail-item" data-open={expanded ? '' : undefined}>
      <div className="native-mail-row">
        <button type="button" className="native-mail-preview" aria-expanded={expanded} onClick={onToggle}>
          <span className="native-mail-tile" data-linked={linked ? '' : undefined} aria-hidden="true">
            {linked ? <Check size={14} /> : <Mail size={14} />}
          </span>
          <span className="native-mail-text">
            <strong>{title}</strong>
            {item.brief && <span className="native-mail-brief">{item.brief}</span>}
            {linked && !expanded && (
              <span className="native-mail-linked">
                <CircleCheck size={12} aria-hidden="true" />
                Already a task
              </span>
            )}
          </span>
        </button>
        <span className="native-mail-trailing">
          {item.receiveTime && <time>{mailReceivedLabel(Number(item.receiveTime.seconds), new Date())}</time>}
          {!expanded && (
            <span className="native-mail-quick">
              <IconButton
                size="s"
                label={linked ? `Move ${title} to Inbox` : `Create task from ${title}`}
                icon={<Inbox size={14} />}
                disabled={busy}
                onClick={() => onFile()}
              />
              <IconButton
                size="s"
                label={`Delete mail ${title}`}
                icon={<Trash2 size={14} />}
                disabled={busy}
                onClick={onDelete}
              />
            </span>
          )}
        </span>
      </div>
      {expanded && (
        <MailCard
          title={title}
          linked={linked}
          choices={choices}
          summary={summary}
          busy={busy}
          saving={saving}
          pendingCategory={pendingCategory}
          onRetrySummary={onRetrySummary}
          onFile={onFile}
          onDelete={onDelete}
        />
      )}
    </li>
  );
}

// ui: mail/open
/** The opened mail: its summary, then Make it a task (Create task and the categories) and Delete, only here. */
function MailCard({
  title,
  linked,
  choices,
  summary,
  busy,
  saving,
  pendingCategory,
  onRetrySummary,
  onFile,
  onDelete,
}: {
  title: string;
  linked: boolean;
  choices: Choice[];
  summary?: MailSummary;
  busy: boolean;
  saving: boolean;
  pendingCategory?: string;
  onRetrySummary: () => void;
  onFile: (category?: MailCategory) => void;
  onDelete: () => void;
}) {
  return (
    <div className="native-mail-card">
      <div className="native-mail-summary">
        {summary?.loading ? (
          'Loading summary…'
        ) : summary?.error ? (
          <p role="alert">
            {summary.error}
            <button className="text-button" onClick={onRetrySummary}>
              Retry summary
            </button>
          </p>
        ) : (
          summary?.text || 'No summary is available.'
        )}
      </div>
      <div className="native-mail-actions">
        <span className="native-mail-make">Make it a task</span>
        <Button kind="primary" size="s" icon={<Inbox size={13} />} disabled={busy} onClick={() => onFile()}>
          {saving ? 'Saving…' : pendingCategory !== undefined ? 'Retry' : linked ? 'Move to Inbox' : 'Create task'}
        </Button>
        {choices.map(({ category, label }) => (
          <Button
            key={category.id}
            size="s"
            className="native-mail-category"
            icon={
              <Flag
                size={11}
                aria-hidden="true"
                style={{ color: FLAG_COLORS[category.priority] ?? FLAG_COLORS[4] }}
                fill={category.priority < 4 ? 'currentColor' : 'none'}
              />
            }
            disabled={busy || (pendingCategory !== undefined && pendingCategory !== category.id)}
            title={`Create task with ${label.title} · P${String(category.priority)}`}
            onClick={() => onFile(category)}
          >
            {label.title} · P{category.priority}
          </Button>
        ))}
        <span className="native-mail-spacer" />
        <Button
          kind="danger-quiet"
          size="s"
          icon={<Trash2 size={13} />}
          aria-label={`Delete mail ${title}`}
          disabled={busy}
          onClick={onDelete}
        >
          Delete
        </Button>
      </div>
    </div>
  );
}
