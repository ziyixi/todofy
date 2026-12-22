import { ListPlus } from 'lucide-react';

/** A step's own "Plan for today", which puts it into today's Focus. */
export function PlanTodayButton({
  title,
  className,
  disabled,
  onClick,
}: {
  title: string;
  className: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${className}`}
      aria-label={`Plan ${title} for today`}
      title="Plan for today"
      disabled={disabled}
      onClick={onClick}
    >
      <ListPlus size={14} />
    </button>
  );
}
