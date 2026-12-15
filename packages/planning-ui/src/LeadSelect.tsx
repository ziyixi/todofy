import { KitLanguageScope, Select } from '@ziyixi/ui-kit';
import { words } from './i18n';
import type { Language } from './model';

/** Start ahead in words: "3 days", or no lead. */
function leadText(days: number, language: Language) {
  if (!days) return words(language).noLead;
  return `${days} ${language === 'zh' ? '天' : days === 1 ? 'day' : 'days'}`;
}

/** Native start-ahead accepts a calendar-day count; legacy hosts retain their saved presets. */
export function LeadSelect({
  value,
  language,
  disabled,
  label,
  showLabel = false,
  size = 'm',
  onChange,
  customAllowed = false,
}: {
  value: number;
  language: Language;
  disabled: boolean;
  /** The field's name: shown above it with `showLabel`, otherwise its accessible name. */
  label: string;
  showLabel?: boolean;
  size?: 'm' | 's';
  onChange: (days: number) => void;
  customAllowed?: boolean;
}) {
  if (customAllowed) {
    const field = (
      <span className="plus-lead-custom">
        <input
          type="number"
          min={0}
          max={365}
          step={1}
          value={value || ''}
          placeholder={words(language).noLead}
          aria-label={showLabel ? undefined : label}
          disabled={disabled}
          onChange={(event) => {
            const days = Number(event.target.value);
            if (Number.isInteger(days) && days >= 0 && days <= 365) onChange(days);
          }}
        />
        <span>{language === 'zh' ? '天' : 'days'}</span>
      </span>
    );
    return showLabel ? (
      <label>
        {label}
        {field}
      </label>
    ) : (
      field
    );
  }
  // A legacy count that is no preset stays a choice, so the field shows it.
  const presets = [...new Set([0, 1, 3, 7, 14, 30, value])].sort((a, b) => a - b);
  return (
    <KitLanguageScope language={language}>
      <Select
        label={label}
        showLabel={showLabel}
        size={size}
        value={value}
        disabled={disabled}
        options={presets.map((days) => ({ value: days, label: leadText(days, language) }))}
        onChange={onChange}
      />
    </KitLanguageScope>
  );
}
