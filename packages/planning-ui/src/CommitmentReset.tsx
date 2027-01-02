import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Calendar, KitLanguageScope, Popover, type CloseReason } from '@ziyixi/ui-kit';
import { addDays } from './domain';
import { resetWords } from './i18n';
import { readableDate } from './PlanningCalendar';
import type { CommitmentReset as Reset, Language, PlanState, PlusActions, RunOperation } from './model';

/** How far ahead Tasks takes a moved reset (its MAX_RESET_DAYS). */
const MAX_DAYS = 28;

interface Props {
  plan: PlanState;
  language: Language;
  busy: boolean;
  run: RunOperation;
  actions: PlusActions;
}

// feature: plan.reset
// ui: plan/lanes.reset
/**
 * When unfinished commitments next return to Week, on Committed's title row: a quiet date that opens a month to move
 * that one reset. The ones after it stay on Sundays.
 */
export function CommitmentReset({ plan, language, busy, run, actions }: Props) {
  // Only marked while a write runs (aria-disabled): a disabled button would drop the focus that closing gives back.
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { reset } = plan;
  // A Worker from before the reset could move says nothing about it.
  if (!reset) return null;
  const text = resetWords(language);
  const moved = reset.date !== reset.usualDate;
  const close = (reason: CloseReason | 'pick') => {
    setOpen(false);
    if (reason === 'escape' || reason === 'pick') trigger.current?.focus({ preventScroll: true });
  };
  const move = (date: string) => {
    close('pick');
    if (date !== reset.date) void run(async () => ({ reset: await actions.moveReset(date, reset.etag) }));
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`planning-reset ${moved ? 'is-moved' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={text.change}
        aria-disabled={busy || undefined}
        onClick={() => !busy && setOpen(!open)}
      >
        <RotateCcw size={12} aria-hidden="true" />
        {text.resets(readableDate(reset.date, language))}
      </button>
      <KitLanguageScope language={language}>
        {/* surface: plan.reset */}
        <Popover
          open={open}
          anchor={trigger}
          align="end"
          onClose={close}
          role="dialog"
          aria-label={text.title}
          className="planning-reset-panel"
        >
          <ResetPanel plan={plan} reset={reset} language={language} onPick={move} />
        </Popover>
      </KitLanguageScope>
    </>
  );
}

/** What the reset does, the month to choose its day from and, once it was moved, the way back to its Sunday. */
function ResetPanel({
  plan,
  reset,
  language,
  onPick,
}: {
  plan: PlanState;
  reset: Reset;
  language: Language;
  onPick: (date: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The reset's day takes the focus as the panel opens, as in the kit's DateField, so the arrows work at once.
    panel.current?.querySelector<HTMLElement>('.pc-calendar-day[tabindex="0"]')?.focus({ preventScroll: true });
  }, []);
  const { today } = plan;
  const text = resetWords(language);
  const day = (date: string) => readableDate(date, language);
  const before = addDays(reset.date, -1);
  return (
    <div className="planning-reset-body" ref={panel}>
      <div className="planning-reset-text">
        <strong>{text.title}</strong>
        <p>{text.what(day(reset.date), text.stay(day(before), before === today, plan.nextWeekTaskIds.length > 0))}</p>
      </div>
      <Calendar
        value={reset.date}
        onChange={onPick}
        min={addDays(today, 1)}
        max={addDays(today, MAX_DAYS)}
        today={today}
        label={text.title}
      />
      {reset.date !== reset.usualDate && (
        <div className="planning-reset-foot">
          <button type="button" className="pc-link" onClick={() => onPick(reset.usualDate)}>
            {text.back(day(reset.usualDate))}
          </button>
        </div>
      )}
    </div>
  );
}
