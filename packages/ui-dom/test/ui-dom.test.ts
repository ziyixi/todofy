// @vitest-environment jsdom
import { KIT_ICON_PATHS, type KitIconName } from '@ziyixi/ui-kit/plain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OLD_AFTER_MS,
  TOAST_ACTION_MS,
  TOAST_MS,
  button,
  card,
  el,
  emptyState,
  fill,
  kitButton,
  kitIconButton,
  kitLink,
  kpi,
  meter,
  onShownAgain,
  segmented,
  toast,
  toastRegion,
  typing,
} from '../src/index.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const kitPath = (name: KitIconName) => KIT_ICON_PATHS[name];

describe('elements', () => {
  it('sets attributes and appends children as text, skipping null and false', () => {
    const node = el('p', { class: 'note', hidden: true, title: false }, '<b>x</b>', null, false, el('span', {}, 'y'));
    expect(node.outerHTML).toBe('<p class="note" hidden="">&lt;b&gt;x&lt;/b&gt;<span>y</span></p>');
    fill(node, 'z', null);
    expect(node.textContent).toBe('z');
  });

  it('makes typed buttons that run their action, with a text or node label', () => {
    const run = vi.fn();
    const plain = button('保存', run, { class: 'primary' });
    plain.click();
    expect(run).toHaveBeenCalledOnce();
    expect(plain.outerHTML).toBe('<button type="button" class="primary">保存</button>');
    expect(button(el('span', {}, '⋯'), run).innerHTML).toBe('<span>⋯</span>');
  });

  it('makes kit buttons with a kind, a size and the caller’s own class', () => {
    const run = vi.fn();
    const plain = kitButton('取消', run);
    expect(plain.outerHTML).toBe('<button type="button" class="pc-btn">取消</button>');
    const primary = kitButton('保存', run, { kind: 'primary', size: 's', class: 'save', title: '保存' });
    primary.click();
    expect(run).toHaveBeenCalledOnce();
    expect(primary.className).toBe('pc-btn save');
    expect(primary.dataset).toMatchObject({ kind: 'primary', size: 's' });
    expect(primary.title).toBe('保存');
    expect(kitButton('删除', run, { kind: 'danger-quiet' }).dataset.kind).toBe('danger-quiet');
  });

  it('makes kit icon buttons named for a screen reader, and kit text buttons', () => {
    const run = vi.fn();
    const icon = kitIconButton('‹', '前一天', run, { size: 's', class: 'prev' });
    icon.click();
    expect(run).toHaveBeenCalledOnce();
    expect(icon.outerHTML).toBe(
      '<button type="button" class="pc-icon-btn prev" aria-label="前一天" data-size="s">‹</button>',
    );
    expect(kitLink('撤销', run).outerHTML).toBe('<button type="button" class="pc-link">撤销</button>');
  });

  it('tells typing in a field from a shortcut', () => {
    const input = el('input');
    document.body.append(input, el('main'));
    const event = (target: EventTarget) => {
      const key = new KeyboardEvent('keydown', { key: 'j', bubbles: true });
      Object.defineProperty(key, 'target', { value: target });
      return key;
    };
    expect(typing(event(input))).toBe(true);
    expect(typing(event(document.body))).toBe(false);
    // A key inside a kit panel (a select's typed letter, a date panel's arrows) is the panel's own.
    const day = el('button', { class: 'pc-calendar-day' });
    document.body.append(el('div', { class: 'pc-pop' }, day));
    expect(typing(event(day))).toBe(true);
  });
});

describe('the toast', () => {
  it('draws the kit toast in the live region: an icon by its tone, the message and one text action', () => {
    vi.useFakeTimers();
    const region = toastRegion();
    document.body.append(region);
    expect(region.outerHTML).toBe('<div id="toast" class="pc-toast-region" role="status" aria-live="polite"></div>');
    const undo = vi.fn();
    toast('已删除', { action: { label: '撤销', run: undo } });
    const shown = region.querySelector('.pc-toast');
    expect(shown?.hasAttribute('data-tone')).toBe(false);
    expect(shown?.querySelector('svg path')?.getAttribute('d')).toBe(kitPath('done'));
    expect(region.textContent).toBe('已删除撤销');
    const action = region.querySelector('button.pc-link');
    if (!(action instanceof HTMLButtonElement)) throw new Error('no action');
    action.click();
    expect(undo).toHaveBeenCalledOnce();
    expect(region.childElementCount).toBe(0);
  });

  it('marks a failure and a hint, and goes after TOAST_MS, or TOAST_ACTION_MS with an action', () => {
    vi.useFakeTimers();
    const region = toastRegion();
    document.body.append(region);
    toast('请求失败', { tone: 'danger' });
    expect(region.querySelector('.pc-toast')?.getAttribute('data-tone')).toBe('danger');
    expect(region.querySelector('svg path')?.getAttribute('d')).toBe(kitPath('alert'));
    toast('先输入网址', { tone: 'info' });
    expect(region.querySelectorAll('.pc-toast')).toHaveLength(1);
    expect(region.querySelector('svg path')?.getAttribute('d')).toBe(kitPath('info'));
    vi.advanceTimersByTime(TOAST_MS);
    expect(region.textContent).toBe('');
    toast('已保存', { action: { label: '撤销', run: vi.fn() } });
    vi.advanceTimersByTime(TOAST_MS);
    expect(region.textContent).toBe('已保存撤销');
    vi.advanceTimersByTime(TOAST_ACTION_MS - TOAST_MS);
    expect(region.textContent).toBe('');
  });

  it('stays where the app put its region while no dialog is open', () => {
    vi.useFakeTimers();
    const app = el('div', {}, el('main'), toastRegion());
    document.body.append(app, el('footer'));
    toast('已保存');
    expect(app.lastElementChild?.textContent).toBe('已保存');
  });

  it('stands in the open dialog, in the top layer, and goes back to the page with it', () => {
    vi.useFakeTimers();
    const region = toastRegion();
    const dialog = el('dialog', { open: true });
    document.body.append(region, dialog);
    const layer: string[] = [];
    Object.assign(region, { showPopover: () => layer.push('show'), hidePopover: () => layer.push('hide') });
    toast('输入有误', { tone: 'danger' });
    expect(dialog.contains(region)).toBe(true);
    expect(region.getAttribute('popover')).toBe('manual');
    expect(layer).toEqual(['show']);
    // The dialog is taken out before its close event arrives; what is said in between is not lost.
    dialog.remove();
    toast('已保存');
    expect(region.parentElement).toBe(document.body);
    expect(region.hasAttribute('popover')).toBe(false);
    document.body.append(dialog);
    toast('还有一条');
    dialog.dispatchEvent(new Event('close'));
    expect(region.parentElement).toBe(document.body);
    expect(region.textContent).toBe('还有一条');
  });

  it('does nothing on a page without #toast', () => {
    expect(() => toast('x')).not.toThrow();
  });
});

describe('a page left open', () => {
  const shown = (state: 'visible' | 'hidden') => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it('is read again when it is shown after some minutes or on a new day, and not after a glance elsewhere', () => {
    let now = new Date(2026, 9, 1, 12, 0).getTime();
    const read = vi.fn();
    const stop = onShownAgain(read, () => now);
    now += OLD_AFTER_MS - 1;
    shown('hidden');
    shown('visible');
    expect(read).not.toHaveBeenCalled();
    now += 1;
    shown('hidden');
    expect(read).not.toHaveBeenCalled();
    shown('visible');
    expect(read).toHaveBeenCalledTimes(1);
    // Just read: the next look starts from here.
    shown('visible');
    expect(read).toHaveBeenCalledTimes(1);
    now = new Date(2026, 9, 1, 23, 59).getTime();
    shown('visible');
    now += 2 * 60_000;
    shown('visible');
    expect(read).toHaveBeenCalledTimes(3);
    stop();
    now += OLD_AFTER_MS;
    shown('visible');
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe('components', () => {
  it('draws a card, a KPI and an empty state', () => {
    expect(card('今天', '3 封', el('p', {}, 'x')).outerHTML).toBe(
      '<section class="pc-card" data-pad="" data-stack=""><div class="pc-card-head">' +
        '<h2 class="pc-card-title">今天</h2><span class="pc-card-meta">3 封</span></div><p>x</p></section>',
    );
    expect(card('今天', '').querySelector('.pc-card-meta')).toBeNull();
    expect(card('', '', el('p', {}, 'x')).querySelector('.pc-card-head')).toBeNull();
    expect(kpi('分级', 12, '近 7 天').outerHTML).toBe(
      '<div class="pc-stat"><span class="pc-stat-label">分级</span><span class="pc-stat-value">12</span>' +
        '<span class="pc-stat-sub">近 7 天</span></div>',
    );
    expect(kpi('占用', '1.2 MB').querySelector('.pc-stat-sub')).toBeNull();
    const empty = emptyState('没有邮件', '稍后再来', el('button', {}, '刷新'));
    expect(empty.className).toBe('pc-empty');
    expect(empty.querySelector('.pc-empty-title')?.textContent).toBe('没有邮件');
    expect(empty.textContent).toBe('没有邮件稍后再来刷新');
  });

  it('draws a bounded, named meter', () => {
    const full = meter(150, 100, '额度', 'warn');
    expect(full.className).toBe('pc-progress');
    expect(full.dataset.tone).toBe('warn');
    expect(meter(1, 2, '额度').hasAttribute('data-tone')).toBe(false);
    expect((full.firstChild as HTMLElement).className).toBe('pc-progress-fill');
    expect(full.getAttribute('aria-valuenow')).toBe('150');
    expect((full.firstChild as HTMLElement).style.width).toBe('100%');
    expect((meter(1.4, 0, '空').firstChild as HTMLElement).style.width).toBe('0%');
    expect(meter(0.5234, 10, '费用').getAttribute('aria-valuenow')).toBe('0.5234');
    expect(meter(1.4, 10, 'x', '', '1').getAttribute('aria-valuenow')).toBe('1');
  });

  it('presses the current choice of a segmented control, or none', () => {
    const choose = vi.fn();
    const group = segmented(
      '范围',
      [
        ['day', '日'],
        ['week', '周'],
      ] as const,
      'week',
      choose,
    );
    expect([...group.querySelectorAll('button')].map((node) => node.getAttribute('aria-pressed'))).toEqual([
      'false',
      'true',
    ]);
    expect(group.className).toBe('pc-seg');
    expect([...group.querySelectorAll('button')].every((node) => node.className === 'pc-seg-option')).toBe(true);
    group.querySelector('button')?.click();
    expect(choose).toHaveBeenCalledWith('day');
    expect(segmented('范围', [['day', '日']] as const, null, choose).querySelector('[aria-pressed="true"]')).toBeNull();
  });
});
