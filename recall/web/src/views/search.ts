/**
 * 查找 (`/search`, ../../docs/design.md §6.2, §8.5): what there is to search, one card with the box, the four filter
 * chips and the sort, then the results and, beside them, when they were read and on which sites (found.ts).
 *
 * - The box takes words, "phrases" and operators; an operator followed by a space or Enter becomes its chip and
 *   leaves the box (query.ts takeOperators), one that does not parse stays as text with one hint line, and nothing is
 *   searched while it is there. Backspace in an empty box removes the last chip, Escape (or the box's own ✕) clears
 *   it. The search runs on Enter and on every chip change, never per keystroke (each search reads rows the account's
 *   daily budget counts). A term of one Chinese character, which the index cannot find, is named in a hint line.
 * - The chips 时间, 网站, 类型, 停留: idle, a chip reads its name; set, its value in the accent with ✕. Each opens one
 *   small popover (one at a time; a choice, Escape or a click outside closes it and gives the focus back to its chip;
 *   on a phone a full-width panel under the chips).
 * - The results are one card: their count, the sort 相关 · 最新 with words only, and by day when the newest stand first;
 *   加载更多 adds the next ten (the focus goes to the first of them). A capped search says which bound it reached. ↓ from
 *   the box goes to the first result, ↓ ↑ to the next ones, Enter opens one.
 * - The charts beside them count every result the search reaches, not only those listed; a column or a site narrows the
 *   search to it.
 * - Without words or chips: 最近读过. No results: 没有找到, a button per set chip to drop it, and what the index covers.
 * - Back from a page's detail shows the results as they were (the pages 加载更多 added included), without asking again.
 */
import { quoteLiteral } from '@ziyixi/proto/filter';
import { api, ApiError, errorMessage } from '../api.ts';
import { emptyState, errorLine, picker, segmented, skeleton, type PickerOption } from '../components.ts';
import { addDays, dayKey, parseDay } from '../day.ts';
import { facts } from '@ziyixi/ui-charts';
import { button, dateField, el, fill, kitButton, textField, typing } from '@ziyixi/ui-dom';
import { count, dateText, monthText, ms } from '../format.ts';
import { loneCharactersHint } from '../marks.ts';
import {
  clearFilter,
  DWELL_PRESETS,
  FILTER_NAMES,
  FILTERS,
  filterValue,
  fromUrl,
  hasRange,
  hasWords,
  isPlain,
  normalizeSite,
  parseDwell,
  presetStart,
  searchRequest,
  takeOperators,
  TIME_PRESETS,
  toUrl,
  type Filter,
  type SearchState,
} from '../query.ts';
import type { ViewContext } from '../app.ts';
import { countText, foundCharts, foundList, type Narrow, type Shown } from './found.ts';

/** The sites the 网站 picker loads once and filters as the owner types (ListSites' largest page). */
const SITES_LOADED = 200;
/** The results a search reaches (the Worker's SEARCH_MAX_RESULTS). */
const RESULTS_MOST = 200;

/** The kept results of this entry, when they answer the search the URL holds. */
function restoredResults(ctx: ViewContext, state: SearchState): Shown | null {
  const kept = ctx.restored() as Partial<Shown> | undefined;
  if (kept?.asked === undefined || !Array.isArray(kept.results) || toUrl(kept.asked) !== toUrl(state)) return null;
  return {
    asked: kept.asked,
    results: kept.results,
    summary: kept.summary ?? null,
    next: kept.next ?? '',
    capped: kept.capped === true,
  };
}

/** The line a capped search adds: which bound it reached (design §6.3). */
function capText(asked: SearchState): string {
  if (hasRange(asked)) return '这段时间访问太多，只看了最近的 2 万次访问，缩短时间试试';
  if (hasWords(asked) && !asked.recent) return '匹配的页面太多，只看了最相关的 2000 个，加个条件或换个词试试';
  return '结果可能不全：只看了最近访问的 5000 个页面，加个时间范围或换个条件试试';
}

/** Asks for the 网站 picker's options: the top sites, loaded once per visit of 搜索, and past them the server's. */
function siteLister(): (typed: string) => Promise<readonly PickerOption[]> {
  let topSites: Promise<{ readonly sites: readonly string[]; readonly more: boolean }> | null = null;
  let siteAsk = 0;
  return async (typed) => {
    topSites ??= api.listSites({ pageSize: SITES_LOADED }).then((page) => ({
      sites: page.sites.map((site) => site.name.replace(/^sites\//, '')),
      more: page.nextPageToken !== '',
    }));
    const top = await topSites;
    const text = typed.toLowerCase().replace(/^www\./, '');
    // What was typed first, then the hosts that start with it, then those that hold it (each in focus order).
    const rank = (site: string) => (site === text ? 0 : site.startsWith(text) ? 1 : 2);
    const local = top.sites.filter((site) => site.includes(text)).sort((a, b) => rank(a) - rank(b));
    let found = local;
    siteAsk += 1;
    const mine = siteAsk;
    if (top.more && text !== '') {
      // A pause first, so that typing a host asks the server once, for the last text.
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (mine !== siteAsk) return [];
      const page = await api.listSites({ pageSize: 20, filter: quoteLiteral(text) });
      found = [
        ...local,
        ...page.sites.map((site) => site.name.replace(/^sites\//, '')).filter((site) => !local.includes(site)),
      ];
    }
    // A typed domain is an option of its own, first: the filter covers its subdomains, so `google.com` is not
    // `docs.google.com`, and Enter takes what was typed.
    const host = normalizeSite(typed);
    const own = host !== null && host.includes('.') ? [{ value: host, text: `${host}（含子域名）` }] : [];
    return [...own, ...found.filter((site) => site !== host).map((site) => ({ value: site, text: site }))];
  };
}

/** Marks 自定义 pressed among a popover's presets (its panel opens under them). */
function pressCustom(popover: HTMLElement): void {
  for (const node of popover.querySelectorAll('.pc-seg button'))
    node.setAttribute('aria-pressed', node.textContent === '自定义' ? 'true' : 'false');
}

/** The target of ↓ ↑ among the results (↓ from the box goes to the first), or null when the key is not one. */
function resultTarget(event: KeyboardEvent, box: HTMLElement, index: number): number | null {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return null;
  if (event.target === box) return event.key === 'ArrowDown' ? 0 : null;
  if (typing(event) || index === -1) return null;
  return index + (event.key === 'ArrowDown' ? 1 : -1);
}

/** 搜索's state, elements and steps; each part of the page is a method. */
class SearchView {
  private readonly ctx: ViewContext;
  private readonly now: number;
  private readonly today: string;
  private state: SearchState;
  private openFilter: Filter | null = null;
  private searches = 0;
  private shown: Shown | null = null;
  private readonly siteOptions = siteLister();

  readonly box = el('input', {
    id: 'q',
    type: 'search',
    placeholder: '搜索读过的内容、标题或网址',
    'aria-label': '搜索',
    autocomplete: 'off',
    enterkeyhint: 'search',
    spellcheck: 'false',
  });
  private readonly form = el('form', { class: 'search-box', role: 'search' }, textField(this.box, { icon: 'search' }));
  private readonly hint = el('p', { class: 'hint op-hint', 'aria-live': 'polite', hidden: true });
  private readonly termsHint = el('p', { class: 'hint terms-hint', 'aria-live': 'polite', hidden: true });
  private readonly chips = el('div', { class: 'filters', role: 'group', 'aria-label': '条件' });
  private readonly popover = el('div', { class: 'popover', role: 'dialog', hidden: true });
  // The sort stays while a search runs, so it keeps the focus.
  private readonly sort: HTMLElement;
  private readonly count = el('p', { class: 'found-count', role: 'status' });
  private readonly results = el('div', { class: 'stack results-area' });
  private readonly tail = el('div', { class: 'found-tail' });
  private readonly facts = el('div', { class: 'search-facts' });
  private readonly charts = el('aside', { class: 'search-charts', 'aria-label': '这些页面' });

  constructor(ctx: ViewContext) {
    this.ctx = ctx;
    this.now = ctx.host.now();
    this.today = dayKey(this.now);
    this.state = fromUrl(new URLSearchParams(window.location.search));
    this.box.value = this.state.q;
    this.sort = segmented(
      '排序',
      [
        [false, '相关'],
        [true, '最新'],
      ],
      this.state.recent,
      (recent) => {
        if (recent === this.state.recent) return;
        this.state = { ...this.state, recent };
        this.markSort();
        void this.search();
      },
    );
    this.sort.hidden = true;
    ctx.main.replaceChildren(
      el('h1', { class: 'visually-hidden' }, '搜索'),
      el(
        'div',
        { class: 'body' },
        this.facts,
        el(
          'div',
          { class: 'pc-card search-top' },
          this.form,
          el(
            'div',
            { class: 'search-tools' },
            el('div', { class: 'filters-wrap' }, this.chips, this.popover),
            this.sort,
          ),
        ),
        this.hint,
        this.termsHint,
        this.count,
        el('div', { class: 'search-board' }, this.results, this.charts),
      ),
    );
  }

  /** What there is to search: how many pages, how many with their text, and since when. Quiet when it cannot be read. */
  async paintFacts(): Promise<void> {
    const status = await this.ctx.status().catch(() => null);
    if (status === null) return;
    const first = ms(status.firstVisitTime);
    const oldest = ms(status.oldestIndexedTextTime);
    fill(
      this.facts,
      facts([
        { name: '看过', value: `${count(status.pageCount)} 页` },
        { name: '存了正文', value: `${count(status.documentCount)} 份` },
        ...(first === null ? [] : [{ name: '最早', value: dateText(first, this.now) }]),
        ...(oldest === null ? [] : [{ name: '正文能搜到', value: `${monthText(oldest)} 起` }]),
      ]),
    );
  }

  private showHint(text: string): void {
    this.hint.textContent = text;
    this.hint.hidden = text === '';
  }

  private markSort(): void {
    this.sort
      .querySelectorAll('button')
      .forEach((node, index) =>
        node.setAttribute('aria-pressed', (index === 1) === this.state.recent ? 'true' : 'false'),
      );
  }

  // ---- the chips and their popovers ----------------------------------------------------------------------------

  private chipButton(filter: Filter): HTMLButtonElement | null {
    return this.chips.querySelector<HTMLButtonElement>(`[data-filter="${filter}"]`);
  }

  private chip(filter: Filter): HTMLElement {
    const value = filterValue(this.state, filter, this.today, this.now);
    const expanded = this.openFilter === filter ? 'true' : 'false';
    if (value === null) {
      return button(
        el('span', {}, FILTER_NAMES[filter], el('span', { 'aria-hidden': 'true' }, ' ▾')),
        () => this.toggle(filter),
        { class: 'filter', 'data-filter': filter, 'aria-expanded': expanded, 'aria-haspopup': 'dialog' },
      );
    }
    const text = filter === 'dwell' ? `${FILTER_NAMES[filter]} ${value}` : value;
    return el(
      'span',
      { class: 'filter set' },
      button(text, () => this.toggle(filter), {
        class: 'filter-value',
        'data-filter': filter,
        'aria-label': `${FILTER_NAMES[filter]}：${value}`,
        'aria-expanded': expanded,
        'aria-haspopup': 'dialog',
      }),
      // The focus stays on the chip, idle now.
      button('✕', () => this.choose(clearFilter(this.state, filter), false, filter), {
        class: 'filter-clear',
        'aria-label': `去掉 ${FILTER_NAMES[filter]}`,
      }),
    );
  }

  private paintChips(): void {
    fill(this.chips, ...FILTERS.map((filter) => this.chip(filter)));
  }

  private readonly outside = (event: Event): void => {
    // The path as the click was dispatched: a kit panel (从's calendar) floats in <body> and is gone after its pick.
    const inside = event
      .composedPath()
      .some(
        (node) =>
          node === this.popover ||
          node === this.chips ||
          (node instanceof Element && node.classList.contains('pc-pop')),
      );
    if (!inside) this.closePopover();
  };

  /** Closes the open popover; the focus goes back to its chip unless the owner put it somewhere else. */
  private closePopover(): void {
    const filter = this.openFilter;
    if (filter === null) return;
    this.openFilter = null;
    const active = document.activeElement;
    const inside =
      active === null || active === document.body || this.popover.contains(active) || this.chips.contains(active);
    this.popover.hidden = true;
    this.popover.replaceChildren();
    document.removeEventListener('click', this.outside);
    this.paintChips();
    if (inside) this.chipButton(filter)?.focus();
  }

  /** Applies a new state from a chip: it closes the popover (or puts the focus on `focusChip`) and searches. */
  private choose(next: SearchState, fromPopover = true, focusChip?: Filter): void {
    this.state = next;
    if (fromPopover && this.openFilter !== null) this.closePopover();
    else {
      this.paintChips();
      if (focusChip !== undefined) this.chipButton(focusChip)?.focus();
    }
    void this.search();
  }

  private toggle(filter: Filter): void {
    if (this.openFilter === filter) {
      this.closePopover();
      return;
    }
    if (this.openFilter !== null) this.closePopover();
    this.openFilter = filter;
    this.popover.setAttribute('aria-label', FILTER_NAMES[filter]);
    this.popover.replaceChildren(...this.popoverBody(filter));
    this.popover.hidden = false;
    this.paintChips();
    this.place(filter);
    // After this click is done, so that the click that opened it does not close it.
    setTimeout(() => {
      if (this.openFilter === filter) document.addEventListener('click', this.outside);
    }, 0);
    // The chosen option first, so that a reflex Enter changes nothing.
    const first =
      this.popover.querySelector<HTMLElement>('button[aria-pressed="true"]') ??
      this.popover.querySelector<HTMLElement>('input, button');
    first?.focus();
  }

  /** On a wide screen the popover sits under its chip (a phone's is a full-width panel, styles.css). */
  private place(filter: Filter): void {
    const popover = this.popover;
    popover.style.left = '';
    const chip = this.chipButton(filter);
    if (chip === null || getComputedStyle(popover).position !== 'absolute') return;
    const left = (chip.closest<HTMLElement>('.filter') ?? chip).offsetLeft;
    popover.style.left = `${String(Math.max(0, Math.min(left, (this.chips.parentElement?.clientWidth ?? 0) - popover.offsetWidth)))}px`;
  }

  private popoverBody(filter: Filter): HTMLElement[] {
    switch (filter) {
      case 'time':
        return this.timePopover();
      case 'site':
        return [
          picker('网站', '输入网站，如 github.com', {
            options: (typed) => this.siteOptions(typed).catch(() => []),
            pick: (site) => this.choose({ ...this.state, site, exactSite: false }),
            cancel: () => this.closePopover(),
            typed: normalizeSite,
          }),
        ];
      case 'type':
        return [
          segmented(
            '类型',
            [
              [false, '全部'],
              [true, '读过'],
            ],
            this.state.read,
            (read) => this.choose({ ...this.state, read }),
          ),
        ];
      case 'dwell':
        return this.dwellPopover();
    }
  }

  private timePopover(): HTMLElement[] {
    const { today, state } = this;
    const preset =
      state.before === '' ? TIME_PRESETS.find(([days]) => presetStart(today, days) === state.after)?.[0] : undefined;
    const custom = el('div', { class: 'custom', hidden: true });
    let first = state.after;
    let last = state.before === '' ? '' : addDays(state.before, -1);
    const toField = () =>
      dateField({
        label: '到',
        showLabel: true,
        value: last,
        max: today,
        clearable: true,
        onChange: (day) => {
          last = day;
        },
      });
    let to = toField();
    // One picked day is that day; picking 到 as well makes a range.
    const from = dateField({
      label: '从',
      showLabel: true,
      value: first,
      max: today,
      clearable: true,
      onChange: (day) => {
        first = day;
        if (last === '' || last < first) {
          last = first;
          const next = toField();
          to.replaceWith(next);
          to = next;
        }
      },
    });
    const problem = el('p', { class: 'hint warn', hidden: true });
    const apply = () => {
      const after = parseDay(first) ?? '';
      const end = parseDay(last) ?? after;
      if (after !== '' && end !== '' && end < after) {
        problem.textContent = '结束日期不能早于开始日期';
        problem.hidden = false;
        return;
      }
      this.choose({ ...this.state, after, before: end === '' ? '' : addDays(end, 1) });
    };
    custom.append(
      el('div', { class: 'range' }, from, to),
      problem,
      el('div', { class: 'actions' }, kitButton('确定', apply, { kind: 'primary', size: 's' })),
    );
    const isCustom = preset === undefined && hasRange(state);
    custom.hidden = !isCustom;
    const options: (readonly [number | 'custom', string])[] = [...TIME_PRESETS, ['custom', '自定义']];
    return [
      segmented<number | 'custom'>('时间', options, isCustom ? 'custom' : (preset ?? null), (value) => {
        if (value === 'custom') {
          custom.hidden = false;
          pressCustom(this.popover);
          from.querySelector('button')?.focus();
        } else this.choose({ ...this.state, after: presetStart(today, value), before: '' });
      }),
      custom,
      el(
        'div',
        { class: 'actions' },
        kitButton('任何时间', () => this.choose(clearFilter(this.state, 'time')), { kind: 'quiet', size: 's' }),
      ),
    ];
  }

  private dwellPopover(): HTMLElement[] {
    const preset = DWELL_PRESETS.find(([seconds]) => seconds === this.state.dwell)?.[0];
    const custom = el('div', { class: 'custom', hidden: preset !== undefined });
    const field = el('input', {
      type: 'text',
      'aria-label': '至少停留',
      placeholder: '如 5m、90s、1h',
      autocomplete: 'off',
      value: preset === undefined ? `${String(this.state.dwell)}s` : '',
    });
    const problem = el('p', { class: 'hint warn', hidden: true });
    const apply = () => {
      const seconds = parseDwell(field.value);
      if (seconds === null) {
        problem.textContent = '需要时长，如 5m、90s、1h';
        problem.hidden = false;
        return;
      }
      this.choose({ ...this.state, dwell: seconds });
    };
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      apply();
    });
    custom.append(
      el('div', { class: 'actions' }, textField(field), kitButton('确定', apply, { kind: 'primary', size: 's' })),
      problem,
    );
    const options: (readonly [number | 'custom', string])[] = [...DWELL_PRESETS, ['custom', '自定义']];
    return [
      segmented<number | 'custom'>('停留', options, preset ?? 'custom', (value) => {
        if (value === 'custom') {
          custom.hidden = false;
          pressCustom(this.popover);
          field.focus();
        } else this.choose({ ...this.state, dwell: value });
      }),
      custom,
    ];
  }

  // ---- the box -------------------------------------------------------------------------------------------------

  /** Moves the operators typed so far into chips (`final` on Enter, when the last one is complete too); true when one moved. */
  private takeTyped(final: boolean): boolean {
    const taken = takeOperators(this.box.value, this.state, final, this.today);
    const changed = taken.state !== this.state;
    this.showHint(taken.hint);
    if (taken.text !== this.box.value) this.box.value = taken.text;
    this.state = taken.state;
    if (changed) this.paintChips();
    return changed;
  }

  private onBoxKey(event: KeyboardEvent): void {
    if (event.key === 'Backspace' && this.box.value === '') {
      const last = FILTERS.findLast((filter) => filterValue(this.state, filter, this.today, this.now) !== null);
      if (last === undefined) return;
      event.preventDefault();
      this.choose(clearFilter(this.state, last), false);
    } else if (event.key === 'Escape' && this.box.value !== '') {
      event.preventDefault();
      this.box.value = '';
      this.showHint('');
      void this.search();
    }
  }

  // ---- the results ---------------------------------------------------------------------------------------------

  private paintCount(current: Shown): void {
    const { asked } = current;
    const plain = isPlain(asked);
    const total = countText(current, RESULTS_MOST);
    fill(this.count, el('b', {}, plain ? '最近读过' : `${total} 个结果`), plain ? ` ${total} 页` : null);
    this.count.hidden = false;
    this.sort.hidden = !hasWords(asked);
  }

  /** When the results were read and on which sites, until the next search answers. */
  private paintCharts(current: Shown): void {
    fill(this.charts, ...foundCharts(current, this.now, (to) => this.narrow(to)));
  }

  /** A column or a site of the charts was picked: its chip shows it, and takes it back. 最近读过 counted read pages. */
  private narrow(to: Narrow): void {
    this.choose({ ...this.state, read: this.state.read || isPlain(this.state), ...to }, false);
  }

  private paintTail(current: Shown): void {
    const more = kitButton(
      '加载更多',
      () => {
        // Once per answer: a second click would append the same results again.
        more.disabled = true;
        void this.more();
      },
      { class: 'more-results' },
    );
    fill(
      this.tail,
      current.next === '' ? null : more,
      current.capped ? el('p', { class: 'hint warn cap' }, capText(current.asked)) : null,
    );
  }

  /** The results of `current`, drawn whole. */
  private paintResults(current: Shown): void {
    this.shown = current;
    this.paintCount(current);
    this.paintTail(current);
    fill(this.results, foundList(this.ctx, current), this.tail);
  }

  /** 加载更多: the next ten, added under the others; the focus goes to the first of them. */
  private async more(): Promise<void> {
    const current = this.shown;
    if (current === null || current.next === '') return;
    const mine = this.searches;
    let answer;
    try {
      answer = await api.searchPages(searchRequest(current.asked, current.next));
    } catch (error) {
      if (mine === this.searches)
        fill(
          this.tail,
          errorLine(errorMessage(error), () => void this.more()),
        );
      return;
    }
    if (mine !== this.searches) return;
    this.paintResults({
      ...current,
      results: [...current.results, ...answer.results],
      next: answer.nextPageToken,
      capped: current.capped || answer.candidatesCapped,
    });
    this.results.querySelectorAll<HTMLElement>('.result-link')[current.results.length]?.focus();
  }

  private showTerms(asked: SearchState): void {
    this.termsHint.textContent = loneCharactersHint(asked.q);
    this.termsHint.hidden = this.termsHint.textContent === '';
  }

  /** A failed search: a query of single Chinese characters, or a day's read budget spent, is not a failure to retry. */
  private searchFailed(error: unknown): void {
    this.shown = null;
    this.count.hidden = true;
    fill(this.charts);
    if (error instanceof ApiError && (error.reason === 'QUERY_NOT_SEARCHABLE' || error.reason === 'SEARCH_OVER_BUDGET'))
      fill(this.results, el('p', { class: 'hint warn' }, error.message));
    else
      fill(
        this.results,
        errorLine(errorMessage(error), () => void this.search()),
      );
  }

  /** Runs the search of the box's words and the chips into `results` (its URL replacing the entry's). */
  async search(): Promise<void> {
    // An operator still in the box becomes its chip, whatever started the search; one that does not parse stays there
    // with its hint, and nothing is searched until it is fixed.
    this.takeTyped(true);
    if (!this.hint.hidden) return;
    this.searches += 1;
    const mine = this.searches;
    this.state = { ...this.state, q: this.box.value.trim() };
    this.ctx.replace(toUrl(this.state));
    const asked = this.state;
    this.showTerms(asked);
    fill(this.results, skeleton(4));
    let answer;
    try {
      answer = await api.searchPages(searchRequest(asked, ''));
    } catch (error) {
      if (mine === this.searches) this.searchFailed(error);
      return;
    }
    if (mine !== this.searches) return;
    const current: Shown = {
      asked,
      results: answer.results,
      summary: answer.summary ?? null,
      next: answer.nextPageToken,
      capped: answer.candidatesCapped,
    };
    this.paintCharts(current);
    if (current.results.length === 0) {
      this.shown = current;
      this.count.hidden = true;
      fill(this.results, await this.noResults(asked, current.capped));
      return;
    }
    this.paintResults(current);
  }

  /** No results: a button per set chip to drop it, what the index covers, and the bound when one was reached. */
  private async noResults(asked: SearchState, capped: boolean): Promise<HTMLElement> {
    const set = FILTERS.flatMap((filter) => {
      const value = filterValue(asked, filter, this.today, this.now);
      return value === null ? [] : [[filter, value] as const];
    });
    if (!hasWords(asked) && set.length === 0 && !capped)
      return emptyState('还没有读过的页面', '扩展会尝试保存停留 10 秒以上页面的内容，保存后可在这里搜索。');
    let oldest: number | null = null;
    try {
      const status = await this.ctx.status();
      oldest = ms(status.oldestIndexedTextTime);
    } catch {
      // The status is the header's to report.
    }
    return emptyState(
      '没有找到',
      '',
      set.length === 0
        ? null
        : el(
            'div',
            { class: 'actions center' },
            ...set.map(([filter, value]) =>
              kitButton(`去掉 ${FILTER_NAMES[filter]}：${value}`, () =>
                this.choose(clearFilter(this.state, filter), false),
              ),
            ),
          ),
      capped ? el('p', { class: 'hint warn cap' }, capText(asked)) : null,
      el('p', { class: 'hint' }, '正文只搜每页前 32 KB'),
      oldest === null
        ? null
        : el(
            'p',
            { class: 'hint' },
            `正文搜索覆盖 ${monthText(oldest)} 起，更早的页面只按标题和网址搜索（全文仍在页面详情和 Dropbox 归档里）`,
          ),
    );
  }

  // ↓ ↑ between results, ↓ from the box to the first; Enter opens the focused one (it is a link).
  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const links = [...this.results.querySelectorAll<HTMLElement>('.result-link')];
    const index = links.findIndex((link) => link === document.activeElement);
    const to = resultTarget(event, this.box, index);
    if (to === null || links.length === 0) return;
    event.preventDefault();
    if (to < 0) this.box.focus();
    else links[Math.min(links.length - 1, to)]?.focus();
  };

  /** Wires the popover, the box, the form and the keys, and their cleanup when the view is left. */
  listen(): void {
    const { ctx, box } = this;
    this.popover.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      this.closePopover();
    });
    ctx.onLeave(() => {
      document.removeEventListener('click', this.outside);
    });
    box.addEventListener('input', () => {
      if (this.takeTyped(false)) void this.search();
      // Emptied (the box's own ✕, or every character deleted): the search without words, as Escape.
      else if (box.value === '' && this.state.q !== '') void this.search();
    });
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.takeTyped(true);
      void this.search();
    });
    box.addEventListener('keydown', (event) => this.onBoxKey(event));
    ctx.keep(() => this.shown);
    document.addEventListener('keydown', this.onKey);
    ctx.onLeave(() => {
      document.removeEventListener('keydown', this.onKey);
    });
  }

  /** The first paint: back from a page's detail shows the results as they were, without a search. */
  async start(): Promise<void> {
    this.paintChips();
    this.markSort();
    const kept = restoredResults(this.ctx, this.state);
    if (kept !== null && kept.results.length > 0) {
      this.showTerms(kept.asked);
      this.paintResults(kept);
      this.paintCharts(kept);
      return;
    }
    if (this.ctx.host.desktop()) this.box.focus();
    await this.search();
  }
}

export async function renderSearch(ctx: ViewContext): Promise<void> {
  const view = new SearchView(ctx);
  view.listen();
  await Promise.all([view.start(), view.paintFacts()]);
}
