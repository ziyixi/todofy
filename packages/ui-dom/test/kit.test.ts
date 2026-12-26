// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dayLabel, dayOf, shiftDay } from '@ziyixi/ui-kit/plain';
import { stubPopoverApi } from '@ziyixi/ui-kit/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as dom from '../src/index.ts';
import {
  checkbox,
  confirmDialog,
  confirmMessage,
  dateField,
  markInvalid,
  selectField,
  textField,
  timeField,
} from '../src/index.ts';

beforeAll(() => {
  // jsdom has no top layer: a modal <dialog> is shown by its open attribute.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

afterEach(() => {
  document.body.replaceChildren();
});

/** Presses a key; false when the page took it (prevented the browser's own answer). */
function key(target: Element, name: string): boolean {
  return target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
}

/** The digits typed one by one over what the focused box has marked, as a browser does. */
function typeDigits(digits: string): void {
  for (const digit of digits) {
    const box = document.activeElement as HTMLInputElement;
    const [from, to] = [box.selectionStart ?? 0, box.selectionEnd ?? 0];
    if (box.value.length - (to - from) >= box.maxLength) continue;
    box.setRangeText(digit, from, to, 'end');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function listbox(): HTMLElement {
  const list = document.querySelector<HTMLElement>('.pc-pop [role="listbox"]');
  if (list === null) throw new Error('no list');
  return list;
}

const MODES = [
  { value: 'exact', label: '精确' },
  { value: 'append', label: '追加' },
  { value: 'template', label: '模板', disabled: true },
] as const;

describe('select', () => {
  it('is a named trigger whose list ticks the chosen option, and a pick reaches the form and onChange', () => {
    const onChange = vi.fn();
    const form = document.createElement('form');
    form.append(selectField({ label: '路径', options: MODES, value: 'exact', name: 'mode', onChange }));
    document.body.append(form);
    const trigger = form.querySelector('button.pc-select');
    if (!(trigger instanceof HTMLButtonElement)) throw new Error('no trigger');
    expect(trigger.getAttribute('aria-label')).toBe('路径：精确');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(new FormData(form).get('mode')).toBe('exact');

    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const options = [...listbox().querySelectorAll('[role="option"]')];
    expect(options.map((option) => option.textContent)).toEqual(['精确', '追加', '模板']);
    expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(options[0]?.querySelector('.pc-menu-check svg')).not.toBeNull();

    (options[2] as HTMLButtonElement).click();
    expect(onChange).not.toHaveBeenCalled();
    (options[1] as HTMLButtonElement).click();
    expect(onChange).toHaveBeenCalledWith('append');
    expect(document.querySelector('.pc-pop')).toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe('路径：追加');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(new FormData(form).get('mode')).toBe('append');
  });

  it('opens from the keyboard on the chosen option, moves by arrows and letters, and Escape closes', () => {
    const onChange = vi.fn();
    const trigger = selectField({ label: 'Path', options: MODES, value: 'append', onChange, language: 'en' });
    document.body.append(trigger);
    expect(trigger.getAttribute('aria-label')).toBe('Path: 追加');
    key(trigger, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('追加');
    key(listbox(), 'ArrowUp');
    expect(document.activeElement?.textContent).toBe('精确');
    key(listbox(), 'End');
    expect(document.activeElement?.textContent).toBe('模板');
    key(listbox(), '追');
    expect(document.activeElement?.textContent).toBe('追加');
    const panel = listbox();
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...composing });
      expect(panel.dispatchEvent(event)).toBe(true);
      expect(listbox()).toBe(panel);
    }
    key(listbox(), 'Escape');
    expect(document.querySelector('.pc-pop')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the placeholder with a label row, and a press outside closes without a pick', () => {
    const row = selectField({ label: '内嵌数据', options: MODES, value: null, placeholder: '选一个', showLabel: true });
    document.body.append(row);
    const trigger = row.querySelector('button.pc-select');
    if (!(trigger instanceof HTMLButtonElement)) throw new Error('no trigger');
    expect(row.className).toBe('pc-form-row');
    expect(trigger.getAttribute('aria-labelledby')).toContain(`${trigger.id}-label`);
    expect(trigger.querySelector('.pc-select-value')?.hasAttribute('data-empty')).toBe(true);
    expect(trigger.textContent).toBe('选一个');
    trigger.click();
    expect(document.querySelector('.pc-pop')).not.toBeNull();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(document.querySelector('.pc-pop')).toBeNull();
  });

  it('closes on Tab and lets the browser go on from the trigger', () => {
    const trigger = selectField({ label: '路径', options: MODES, value: 'exact' });
    document.body.append(trigger);
    key(trigger, 'ArrowDown');
    expect(key(document.activeElement as Element, 'Tab')).toBe(true);
    expect(document.querySelector('.pc-pop')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('promotes plain-DOM popover to Top Layer via popover="manual" when supported', () => {
    const api = stubPopoverApi();
    try {
      const trigger = selectField({ label: '路径', options: MODES, value: 'exact' });
      document.body.append(trigger);
      trigger.click();
      const pop = document.querySelector('.pc-pop');
      expect(pop?.getAttribute('popover')).toBe('manual');
      expect(api.shows).toBe(1);
      key(listbox(), 'Escape');
      expect(api.hides).toBe(1);
    } finally {
      api.restore();
    }
  });
});

describe('checkbox', () => {
  it('draws the kit box over a real input that forms and clicks reach', () => {
    const onChange = vi.fn();
    const box = checkbox({ checked: false, text: '显示已删除', name: 'deleted', onChange });
    document.body.append(box);
    const input = box.querySelector('input');
    if (input === null) throw new Error('no input');
    expect(box.className).toBe('pc-check');
    expect(box.querySelector('.pc-check-box svg')).not.toBeNull();
    expect(box.textContent).toBe('显示已删除');
    input.click();
    expect(onChange).toHaveBeenCalledWith(true, expect.any(Event));
    expect(checkbox({ checked: true, label: '选择', round: true }).dataset['shape']).toBe('round');
  });
});

describe('text field', () => {
  it('puts the app’s own input in the kit’s box, with an icon and a unit', () => {
    const input = document.createElement('input');
    input.name = 'minutes';
    const box = textField(input, { icon: 'search', suffix: '分钟' });
    expect(box.className).toBe('pc-field');
    expect([...box.children].map((node) => node.tagName.toLowerCase())).toEqual(['svg', 'input', 'span']);
    expect(box.querySelector('.pc-field-suffix')?.textContent).toBe('分钟');
    expect(input.id).toBe('');
  });

  it('labels the row and describes the control by its hint', () => {
    const area = document.createElement('textarea');
    area.setAttribute('aria-describedby', 'note');
    const row = textField(area, { label: '个人规则', hint: '下一批生效' });
    expect(row.className).toBe('pc-form-row');
    const label = row.querySelector('label.pc-label');
    expect(label?.getAttribute('for')).toBe(area.id);
    expect(label?.textContent).toBe('个人规则');
    expect(row.querySelector('.pc-field > textarea')).toBe(area);
    expect(area.getAttribute('aria-describedby')).toBe(`note ${area.id}-hint`);
    expect(row.querySelector('.pc-hint')?.textContent).toBe('下一批生效');
  });

  it('has the browser say what is right when it refuses a value, until something else is typed', () => {
    const input = document.createElement('input');
    input.pattern = '[a-z0-9]{8,32}';
    textField(input, { label: 'App key', wrong: '8 到 32 个小写字母和数字' });
    input.value = 'Short';
    expect(input.checkValidity()).toBe(false);
    expect(input.validationMessage).toBe('8 到 32 个小写字母和数字');
    input.value = 'syntheticappkey';
    input.dispatchEvent(new Event('input'));
    expect(input.checkValidity()).toBe(true);
  });

  it('marks the box invalid and valid again', () => {
    const input = document.createElement('input');
    const box = textField(input);
    markInvalid(input, true);
    expect([box.hasAttribute('data-invalid'), input.getAttribute('aria-invalid')]).toEqual([true, 'true']);
    markInvalid(input, false);
    expect([box.hasAttribute('data-invalid'), input.hasAttribute('aria-invalid')]).toEqual([false, false]);
  });
});

describe('date field', () => {
  const today = dayOf(new Date());

  it('names the day in words, picks from the calendar and writes YYYY-MM-DD into the form', () => {
    const onChange = vi.fn();
    const form = document.createElement('form');
    form.append(dateField({ label: '最后有效日期', value: '', name: 'expire', clearable: true, onChange }));
    document.body.append(form);
    const trigger = form.querySelector('button.pc-select');
    if (!(trigger instanceof HTMLButtonElement)) throw new Error('no trigger');
    expect(trigger.getAttribute('aria-label')).toBe('最后有效日期：选择日期');
    trigger.click();
    const panel = document.querySelector('.pc-pop[role="dialog"]');
    expect(panel?.getAttribute('aria-label')).toBe('最后有效日期');
    expect(document.activeElement?.getAttribute('data-day')).toBe(today);
    key(document.activeElement as Element, 'ArrowRight');
    const tomorrow = shiftDay(today, 1);
    expect(document.activeElement?.getAttribute('data-day')).toBe(tomorrow);
    (document.activeElement as HTMLButtonElement).click();
    expect(onChange).toHaveBeenCalledWith(tomorrow);
    expect(new FormData(form).get('expire')).toBe(tomorrow);
    expect(trigger.getAttribute('aria-label')).toBe(`最后有效日期：${dayLabel(tomorrow)}`);

    trigger.click();
    const clear = [...document.querySelectorAll<HTMLButtonElement>('.pc-date-panel-foot .pc-link')].find(
      (button) => button.textContent === '清除',
    );
    clear?.click();
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(new FormData(form).get('expire')).toBe('');
  });

  it('turns the month with its buttons and keeps days outside min and max unchosen', () => {
    const onChange = vi.fn();
    const field = dateField({ label: 'Due', value: '2026-03-31', min: '2026-03-10', onChange, language: 'en' });
    document.body.append(field);
    field.click();
    expect(document.querySelector('.pc-calendar-title')?.textContent).toBe('March 2026');
    document.querySelector<HTMLButtonElement>('[data-turn="previous"]')?.click();
    expect(document.querySelector('.pc-calendar-title')?.textContent).toBe('February 2026');
    const early = document.querySelector<HTMLButtonElement>('[data-day="2026-02-28"]');
    expect(early?.getAttribute('aria-disabled')).toBe('true');
    early?.click();
    expect(onChange).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.pc-calendar-day')).toHaveLength(42);
  });

  it('closes on a Tab past its last stop and lets the browser go on from the trigger', () => {
    const field = dateField({ label: '截止日期', value: '' });
    document.body.append(field);
    field.click();
    // From the days there is still 今天 to stop at.
    key(document.activeElement as Element, 'Tab');
    expect(document.querySelector('.pc-pop')).not.toBeNull();
    const last = document.querySelector<HTMLButtonElement>('.pc-date-panel-foot .pc-link');
    last?.focus();
    expect(key(last!, 'Tab')).toBe(true);
    expect(document.querySelector('.pc-pop')).toBeNull();
    expect(document.activeElement).toBe(field);
  });
});

describe('time field', () => {
  it('commits HH:MM once both boxes are valid and typed out, steps with arrows and drops no time on leaving', () => {
    const onChange = vi.fn();
    const row = timeField({ label: '时间', value: '09:30', name: 'at', onChange });
    document.body.append(row);
    const [hours, minutes] = [...row.querySelectorAll<HTMLInputElement>('.pc-time-part')];
    if (hours === undefined || minutes === undefined) throw new Error('no boxes');
    expect(hours.getAttribute('aria-label')).toBe('时间：时');
    expect([hours.value, minutes.value]).toEqual(['09', '30']);
    key(hours, 'ArrowUp');
    expect(onChange).toHaveBeenLastCalledWith('10:30');
    minutes.value = '7x';
    minutes.dispatchEvent(new Event('input'));
    // 7 may be the first digit of two, until Enter or leaving the field says it is 07.
    expect(onChange).toHaveBeenCalledTimes(1);
    row.querySelector('.pc-time')?.dispatchEvent(new FocusEvent('focusout', { relatedTarget: null }));
    expect(onChange).toHaveBeenLastCalledWith('10:07');
    expect(minutes.value).toBe('07');
    hours.value = '';
    hours.dispatchEvent(new Event('input'));
    row.querySelector('.pc-time')?.dispatchEvent(new FocusEvent('focusout', { relatedTarget: null }));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(hours.value).toBe('10');
    expect(row.querySelector<HTMLInputElement>('input[type="hidden"]')?.value).toBe('10:07');
  });

  it('is typed straight over: a press marks the hour, and a whole hour goes on to the minutes', () => {
    const onChange = vi.fn();
    const row = timeField({ label: '时间', value: '09:30', onChange });
    document.body.append(row);
    const [hours, minutes] = [...row.querySelectorAll<HTMLInputElement>('.pc-time-part')];
    if (hours === undefined || minutes === undefined) throw new Error('no boxes');
    hours.focus();
    hours.setSelectionRange(1, 1);
    hours.click();
    typeDigits('14');
    expect(document.activeElement).toBe(minutes);
    // A Tab by habit after the hour stays in the minutes; the next one leaves the field.
    expect(key(minutes, 'Tab')).toBe(false);
    typeDigits('45');
    expect(onChange).toHaveBeenLastCalledWith('14:45');
    expect(key(minutes, 'Tab')).toBe(true);
    hours.focus();
    typeDigits('25');
    expect(document.activeElement).toBe(hours);
  });
});

describe('confirm', () => {
  it('asks in the kit dialog and answers true only for the confirming button', async () => {
    const yes = confirmDialog({
      title: '删除“水壶价格”？',
      body: '变化记录一起删除。',
      confirmLabel: '删除',
      danger: true,
    });
    const dialog = document.querySelector('dialog.pc-dialog');
    expect(dialog?.getAttribute('role')).toBe('alertdialog');
    expect(dialog?.textContent).toContain('变化记录一起删除。');
    const confirm = document.activeElement as HTMLButtonElement;
    expect(confirm.textContent).toBe('删除');
    expect(confirm.dataset['kind']).toBe('danger');
    confirm.click();
    await expect(yes).resolves.toBe(true);
    expect(document.querySelector('dialog')).toBeNull();

    const no = confirmDialog({ title: 'Disconnect?', language: 'en' });
    document.querySelector('dialog')?.dispatchEvent(new Event('cancel', { cancelable: true }));
    await expect(no).resolves.toBe(false);
    const scrim = confirmDialog({ title: '再问一次？' });
    expect(document.querySelector('.pc-btn[data-kind="quiet"]')?.textContent).toBe('取消');
    document.querySelector('dialog')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect(scrim).resolves.toBe(false);
  });

  it('keeps asking when a press inside it is let go on the scrim', async () => {
    const answer = confirmDialog({ title: '删除“水壶价格”？' });
    const dialog = document.querySelector('dialog')!;
    dialog.querySelector('h2')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(dialog.isConnected).toBe(true);
    dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect(answer).resolves.toBe(false);
  });

  it('splits a one-sentence message into its question and what follows', async () => {
    const yes = confirmMessage('断开 Dropbox？之后的新记录不再上传。', { confirmLabel: '断开', danger: true });
    expect(document.querySelector('.pc-dialog-title')?.textContent).toBe('断开 Dropbox？');
    expect(document.querySelector('.pc-dialog-body')?.textContent).toBe('之后的新记录不再上传。');
    (document.activeElement as HTMLButtonElement).click();
    await expect(yes).resolves.toBe(true);
    const plain = confirmMessage('旧口令会立即失效。继续？');
    expect(document.querySelector('.pc-dialog-title')?.textContent).toBe('旧口令会立即失效。继续？');
    expect(document.querySelector('.pc-dialog-body')?.textContent).toBe('');
    document.querySelector<HTMLButtonElement>('.pc-btn[data-kind="quiet"]')?.click();
    await expect(plain).resolves.toBe(false);
  });
});

describe('registry', () => {
  it("names builders ui-dom exports as the components' plain-DOM side", () => {
    const registry = readFileSync(createRequire(import.meta.url).resolve('@ziyixi/ui-kit/components.toml'), 'utf8');
    const names = [...registry.matchAll(/^dom = \[([^\]]*)\]/gmu)].flatMap((line) =>
      [...(line[1] ?? '').matchAll(/"([^"]+)"/gu)].map((name) => name[1] ?? ''),
    );
    expect(names).toEqual(expect.arrayContaining(['selectField', 'checkbox', 'dateField', 'confirmDialog']));
    const exported = dom as Record<string, unknown>;
    for (const name of names) expect(typeof exported[name], name).toBe('function');
  });
});
