import type { CSSProperties } from 'react';
import { useAnnouncement } from './announce';
import { BET_AREAS, saveBet, weeklyBet } from './bets';
import { BetText } from './BetText';
import { BetGoal } from './BetGoal';
import { addDays, effectiveArea } from './domain';
import { betWords, words } from './i18n';
import { committedOutcomes } from './planning-outcomes';
import { planVisibility } from './plan-visibility';
import type { BetArea, Language, PlanState, PlusActions, RenderGoalPicker, RunOperation } from './model';

/** How many outcomes each area may commit to in a week: the bets' meters, as on the Mac. */
export const COMMIT_LIMITS: Readonly<Record<BetArea, number>> = { work: 5, personal: 3 };

interface Props {
  plan: PlanState;
  language: Language;
  busy: boolean;
  run: RunOperation;
  actions: PlusActions;
  renderGoalPicker?: RenderGoalPicker;
}

// feature: plan.weekly-bets
// ui: plan/bets
/**
 * This account week's Work and Personal Bets, side by side in one card as on the Mac: each one line of the owner's
 * own text, kept by Tasks and tied to no task, edited in place, with how many of its area's commitment slots the
 * week uses, those Plan shows as committed (a blocked one is not), and the goal it serves. An empty one shows last week's, with Keep. The week Week shows does not change
 * them; next week's are written in Saturday's weekly review.
 */
export function WeeklyGoals({ plan, language, busy, run, actions, renderGoalPicker }: Props) {
  const [announcement, setAnnouncement] = useAnnouncement();
  const zh = language === 'zh';
  const text = words(language);
  const lastWeek = addDays(plan.week, -7);
  const committed = committedOutcomes({ ...plan, tasks: planVisibility(plan).tasks });
  return (
    <section className="plus-weekly-goals" aria-label={zh ? '本周目标' : 'Weekly goals'}>
      <div className="plus-weekly-goal-grid">
        {BET_AREAS.map((area) => (
          <div
            key={area}
            className="plus-weekly-goal-context"
            style={{ '--area-color': `var(--plus-area-${area})` } as CSSProperties}
          >
            <header>
              <h3>{text.betTitle(area)}</h3>
              <CommitMeter
                label={text[area]}
                count={committed.filter((task) => effectiveArea(task, plan.tasks) === area).length}
                limit={COMMIT_LIMITS[area]}
                language={language}
              />
            </header>
            <BetText
              bet={weeklyBet(plan.weeklyBets, plan.week, area)}
              previous={weeklyBet(plan.weeklyBets, lastWeek, area).text}
              copy={betWords(language, area, 'this')}
              language={language}
              disabled={busy}
              save={(bet) => saveBet(run, actions, bet)}
              announce={setAnnouncement}
            />
            <BetGoal
              bet={weeklyBet(plan.weeklyBets, plan.week, area)}
              language={language}
              disabled={busy}
              renderGoalPicker={renderGoalPicker}
              run={run}
              actions={actions}
            />
          </div>
        ))}
      </div>
      <p className="plus-sr-only" role="status">
        {announcement}
      </p>
    </section>
  );
}

/** How many of the week's commitment slots an area uses, as a row of small bars ("1 of 5"); past the limit in red. */
export function CommitMeter({
  label,
  count,
  limit,
  language,
}: {
  label: string;
  count: number;
  limit: number;
  language: Language;
}) {
  const shown = words(language).slotsOf(count, limit);
  return (
    <span
      className="plus-commit-meter"
      role="meter"
      aria-label={words(language).commitments(label)}
      aria-valuemin={0}
      aria-valuemax={limit}
      aria-valuenow={count}
      aria-valuetext={shown}
      data-over={count > limit || undefined}
    >
      <span>{shown}</span>
      <span className="plus-commit-bars" aria-hidden="true">
        {Array.from({ length: Math.max(limit, count) }, (_, index) => (
          <i key={index} data-state={index >= count ? 'free' : index >= limit ? 'over' : 'used'} />
        ))}
      </span>
    </span>
  );
}
