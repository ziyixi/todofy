import { useRef } from 'react';
import { Select } from '@base-ui/react/select';
import { Check, ChevronDown, Flag } from 'lucide-react';
import { Segmented } from '@ziyixi/ui-kit';
import './property-pickers.css';

/** Todoist's flag colours (styles.css --tasks-*); a flag is filled except for priority 4. */
const PRIORITIES = [
  { value: 1, label: 'Priority 1', color: 'var(--tasks-red)' },
  { value: 2, label: 'Priority 2', color: 'var(--tasks-orange)' },
  { value: 3, label: 'Priority 3', color: 'var(--tasks-blue)' },
  { value: 4, label: 'Priority 4', color: 'var(--tasks-grey)' },
];

export function PriorityPicker({
  value,
  disabled,
  open,
  onOpenChange,
  onChange,
}: {
  value: number;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: number) => void;
}) {
  const portal = useRef<HTMLElement | null>(null);
  const selected = PRIORITIES.find((item) => item.value === value) ?? PRIORITIES[3]!;
  return (
    <div className="task-property">
      <span className="property-heading">Priority</span>
      <Select.Root
        value={value}
        disabled={disabled}
        open={open}
        onOpenChange={onOpenChange}
        modal={false}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <Select.Trigger
          className="property-trigger"
          aria-label="Priority"
          ref={(element) => {
            portal.current = element?.closest('dialog') ?? null;
          }}
        >
          <Flag size={16} style={{ color: selected.color }} fill={value < 4 ? 'currentColor' : 'none'} />
          <span className="property-value">{selected.label}</span>
          <ChevronDown size={12} className="property-chevron" />
        </Select.Trigger>
        <Select.Portal container={portal}>
          <Select.Positioner
            align="start"
            sideOffset={5}
            alignItemWithTrigger={false}
            positionMethod="fixed"
            className="property-positioner"
          >
            <Select.Popup className="property-popup priority-popup">
              <Select.List>
                {PRIORITIES.map((item) => (
                  <Select.Item key={item.value} value={item.value} className="property-option">
                    <Flag size={16} style={{ color: item.color }} fill={item.value < 4 ? 'currentColor' : 'none'} />
                    <Select.ItemText className="property-value">{item.label}</Select.ItemText>
                    <Select.ItemIndicator>
                      <Check size={14} />
                    </Select.ItemIndicator>
                  </Select.Item>
                ))}
              </Select.List>
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}

// ui: task.details/priority
/**
 * Priority in task details (the Mac app's PriorityChips): P1–P4 in a row, each with its flag in its colour; the chosen
 * one is tinted with it, its flag filled (P4's stays an outline).
 */
export function PriorityChips({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const chosen = value || 4;
  return (
    <div className="task-property priority-chips">
      <span className="property-heading" aria-hidden="true">
        Priority
      </span>
      <Segmented
        label="Priority"
        plain
        value={chosen}
        disabled={disabled}
        onChange={onChange}
        options={PRIORITIES.map((item) => ({
          value: item.value,
          name: item.label,
          color: item.color,
          label: (
            <>
              <Flag
                size={11}
                aria-hidden="true"
                style={{ color: item.color }}
                fill={item.value === chosen && item.value < 4 ? 'currentColor' : 'none'}
              />
              P{item.value}
            </>
          ),
        }))}
      />
    </div>
  );
}
