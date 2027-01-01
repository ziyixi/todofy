import { useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Calendar, KitLanguageScope, Popover, type CloseReason } from '@ziyixi/ui-kit';
import { addDays } from './domain';
import { resetWords } from './i18n';
import { readableDate } from './PlanningCalendar';
import type { Language, PlanState, PlusActions, RunOperation } from './model';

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
  const day = (date: string) => readableDate(date, language);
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
        {text.resets(day(reset.date))}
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
          <div className="planning-reset-text">
            <strong>{text.title}</strong>
            <p>{text.what(day(reset.date), day(addDays(reset.date, -1)))}</p>
          </div>
          <Calendar
            value={reset.date}
            onChange={move}
            min={addDays(plan.today, 1)}
            max={addDays(plan.today, MAX_DAYS)}
            today={plan.today}
            label={text.title}
          />
          {moved && (
            <div className="planning-reset-foot">
              <button type="button" className="pc-link" onClick={() => move(reset.usualDate)}>
                {text.back(day(reset.usualDate))}
              </button>
            </div>
          )}
        </Popover>
      </KitLanguageScope>
    </>
  );
}
