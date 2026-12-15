import type { Locator } from '@playwright/test';

/**
 * What a dialog, popup or menu draws, as the shared surface spec compares it (tasks/parity/fixtures/surfaces.json):
 * its box and every control in it, each with the kind of control and the label a person reads beside it. The Mac
 * reports the same shape from its own controls (Sources/TasksApp/Views/Kit/SurfaceAudit.swift).
 */
export interface SurfaceReport {
  width: number;
  height: number;
  title: string;
  controls: { kind: string; label: string }[];
}

/** Reads `surface` (the dialog or popup itself) in the page. */
export async function readSurface(surface: Locator): Promise<SurfaceReport> {
  return surface.evaluate((root: Element) => {
    // A popup inside the surface (a date panel opened from a field) is a surface of its own.
    const ROOTS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], dialog';
    const CONTROLS = [
      'button',
      'input',
      'textarea',
      '[contenteditable="true"]',
      '[role="switch"]',
      '[role="checkbox"]',
      '[role="radiogroup"]',
      '[role="combobox"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
      '[role="tab"]',
      '.pc-seg',
      '.pc-pills',
    ].join(', ');
    // The rows that name the control in them, as the Mac's PropertyRow does, and the heading that holds the name.
    const ROWS = '.task-property, .task-planning-row, .label-property, .pc-form-row';
    const HEADINGS = '.property-heading, .task-planning-row-label, .pc-label';
    const text = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const shown = (element: Element): boolean => {
      // The kit's check box draws its own box over an invisible input.
      const check = element.matches('.pc-check > input') ? element.parentElement : null;
      if (check) return shown(check);
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    // The page's own colour of a token, as the browser computes it ("rgb(…)").
    const tone = (token: string) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${token})`;
      root.append(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    };
    const accents = new Set([tone('--pc-accent'), tone('--pc-accent-fg')]);
    const danger = tone('--pc-danger');
    // An aria-label is "Label: value" on the kit's fields; the label is the part before the colon.
    const named = (element: Element) => {
      const aria = element.getAttribute('aria-label');
      if (aria) return aria.split(/[:：]\s/u)[0] ?? aria;
      const by = element.getAttribute('aria-labelledby');
      return by
        ? by
            .split(/\s+/u)
            .map((id) => text(document.getElementById(id)))
            .join(' ')
            .trim()
        : '';
    };
    // The words of the <label> a field sits in, before the field (a form's "Title"); none when words follow it as
    // well ("Every [2] months" is a sentence around the field, named by its aria-label).
    const caption = (element: Element) => {
      const holder = element.closest('label:not(.pc-check)');
      if (!holder?.firstChild || !holder.lastChild) return '';
      const after = document.createRange();
      after.setStartAfter(element);
      after.setEndAfter(holder.lastChild);
      if (after.toString().trim()) return '';
      const before = document.createRange();
      before.setStartBefore(holder.firstChild);
      before.setEndBefore(element);
      return before.toString().replace(/\s+/gu, ' ').trim();
    };
    const label = (element: Element): string => {
      // A choice row: its data-item, else (a date choice) its title without the weekday beside it.
      const item = element.getAttribute('data-item');
      if (item !== null) return item;
      if (element.matches('.property-option')) return text(element.querySelector('span'));
      // A field is named by the label above it (a form's), else by the words it shows when empty (the Mac's prompt).
      const heading = element.closest(ROWS)?.querySelector(HEADINGS);
      const fromRow = (heading && !heading.contains(element) ? text(heading) : '') || caption(element);
      if (fromRow) return fromRow;
      const placeholder = element.getAttribute('placeholder') ?? element.getAttribute('data-placeholder');
      if (placeholder && kind(element) === 'text') return placeholder;
      const toggle = element.closest('.pc-toggle, .pc-check');
      if (toggle) return text(toggle.querySelector('.pc-toggle-text, .pc-check-label') ?? toggle);
      const own = named(element);
      if (own) return own;
      return placeholder ?? (text(element) || element.getAttribute('title') || '');
    };
    const buttonKind = (element: Element) => {
      const kind = element.getAttribute('data-kind');
      const classes = element.classList;
      if (classes.contains('pc-icon-btn') || classes.contains('icon-button') || !text(element)) return 'button.icon';
      if (classes.contains('primary-button') || classes.contains('plus-primary') || kind === 'primary') {
        return 'button.primary';
      }
      if (classes.contains('danger-button') || kind === 'danger') return 'button.danger';
      if (classes.contains('secondary-button') || (classes.contains('pc-btn') && !kind)) return 'button.secondary';
      // A text button with no fill: its colour says what it is, as the Mac's kit styles do (link, quiet, danger).
      const style = getComputedStyle(element);
      const filled = style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
      if (filled) return 'button.plain';
      if (accents.has(style.color)) return 'button.link';
      if (style.color === danger || classes.contains('danger')) return 'button.danger-quiet';
      if (classes.contains('text-button') || classes.contains('pc-link') || kind === 'quiet') return 'button.quiet';
      return 'button.plain';
    };
    // A field: what a person types in or picks a value from.
    const fieldKind = (element: Element, tag: string, role: string | null): string | undefined => {
      const popup = element.getAttribute('aria-haspopup');
      if (popup === 'listbox' || role === 'combobox') return 'select';
      if (tag === 'input' && element.getAttribute('type') === 'number') return 'number';
      if (tag === 'input' || tag === 'textarea' || element.getAttribute('contenteditable') === 'true') return 'text';
      if (popup === 'menu') return 'menu';
      if (popup === 'dialog' || popup === 'true') return 'picker';
      return undefined;
    };
    const kind = (element: Element): string => {
      const role = element.getAttribute('role');
      const tag = element.tagName.toLowerCase();
      if (role?.startsWith('menuitem') || element.matches('.property-option, [data-item]')) return 'item';
      if (role === 'tab') return 'tab';
      if (role === 'switch') return 'switch';
      if (role === 'checkbox' || (tag === 'input' && element.getAttribute('type') === 'checkbox')) return 'checkbox';
      if (role === 'radiogroup' || element.matches('.pc-seg, .pc-pills')) return 'segmented';
      return fieldKind(element, tag, role) ?? buttonKind(element);
    };
    const controls: { kind: string; label: string }[] = [];
    for (const element of root.querySelectorAll(CONTROLS)) {
      if (element.closest(ROOTS) !== root) continue;
      // A calendar's days are one control drawn by the kit; the Mac's month grid reports none either.
      if (element.closest('[role="grid"]')) continue;
      if (!shown(element) || element.closest('[aria-hidden="true"]')) continue;
      // A segmented control is one control: its options are not counted again, nor the inputs inside a kit field.
      if (element.parentElement?.closest('.pc-seg, .pc-pills, [role="radiogroup"], [role="combobox"]')) continue;
      if (element.matches('input[type="hidden"], input[type="file"]')) continue;
      controls.push({ kind: kind(element), label: label(element) });
    }
    // A kit menu's list sits in its popup's frame (padding and border), which is what a person sees, as on the Mac.
    const box = (root.matches('[role="menu"]') ? (root.closest('.pc-pop') ?? root) : root).getBoundingClientRect();
    const by = root.getAttribute('aria-labelledby');
    const title = root.getAttribute('aria-label') ?? (by ? text(document.getElementById(by)) : '');
    return { width: Math.round(box.width), height: Math.round(box.height), title, controls };
  });
}

/** A surface's measured scene in the shared spec (tasks/parity/fixtures/surfaces.json). */
export interface SurfaceScene {
  title?: string;
  width: number;
  height: number;
  fields: [string, string][];
  buttons: Record<string, number>;
}

function counts(items: string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return map;
}

function less(left: Map<string, number>, right: Map<string, number>): string[] {
  return [...left]
    .filter(([key, count]) => count > (right.get(key) ?? 0))
    .map(([key, count]) => {
      const extra = count - (right.get(key) ?? 0);
      return extra > 1 ? `${key} × ${extra}` : key;
    })
    .sort();
}

/**
 * What differs between a measured surface and its scene: the same rules as `compare` in
 * tasks/parity/check_surfaces.py, which reads the Mac app's reports. Sizes within `tolerance`, the title where the
 * scene names one, every control that is not a button by kind and label, and the buttons by kind (a plain button,
 * such as a list row the surface shows, is not counted).
 */
export function compareSurface(id: string, scene: SurfaceScene, report: SurfaceReport, tolerance: number): string[] {
  const problems: string[] = [];
  for (const key of ['width', 'height'] as const) {
    if (Math.abs(report[key] - scene[key]) > tolerance) {
      problems.push(`${id}: ${key} ${report[key]}, the spec says ${scene[key]} (± ${tolerance})`);
    }
  }
  if (scene.title !== undefined && report.title !== scene.title) {
    problems.push(`${id}: title '${report.title}', the spec says '${scene.title}'`);
  }
  const field = (kind: string, label: string) => `${kind} '${label}'`;
  const got = counts(
    report.controls.filter(({ kind }) => !kind.startsWith('button')).map(({ kind, label }) => field(kind, label)),
  );
  const want = counts(scene.fields.map(([kind, label]) => field(kind, label)));
  problems.push(...less(want, got).map((item) => `${id}: missing ${item}`));
  problems.push(...less(got, want).map((item) => `${id}: an extra ${item}`));
  const buttons = counts(
    report.controls
      .filter(({ kind }) => kind.startsWith('button.') && kind !== 'button.plain')
      .map(({ kind }) => kind.slice('button.'.length)),
  );
  const wanted = new Map(Object.entries(scene.buttons));
  const same = buttons.size === wanted.size && [...buttons].every(([kind, count]) => wanted.get(kind) === count);
  if (!same) {
    const show = (map: Map<string, number>) => JSON.stringify(Object.fromEntries([...map].sort()));
    problems.push(`${id}: buttons ${show(buttons)}, the spec says ${show(wanted)}`);
  }
  return problems;
}
