/**
 * Test helpers for apps that draw with the kit (`@ziyixi/ui-kit/testing`, imported only by tests). The kit's Select and
 * DateField are buttons that open their own panels outside the page flow, so a test picks the way the owner does.
 */

/** What the helpers need from a user-event instance (`userEvent.setup()`). */
export interface Clicker {
  click: (element: Element) => Promise<void>;
}

/** Opens a kit Select (its trigger, found by its label) and clicks the option whose text is or matches `option`. */
export async function chooseOption(user: Clicker, trigger: Element, option: string | RegExp): Promise<void> {
  await user.click(trigger);
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  const row = rows.find((element) => {
    const text = element.textContent?.trim() ?? '';
    return typeof option === 'string' ? text === option : option.test(text);
  });
  if (!row)
    throw new Error(
      `No option ${String(option)}; the list has: ${rows.map((element) => element.textContent).join(' | ')}`,
    );
  await user.click(row);
}

/**
 * Opens a kit DateField (its trigger) and clicks `day` (YYYY-MM-DD) in its panel, turning the months with the panel's
 * own month buttons (in any language). Throws when the day is outside the field's min/max.
 */
export async function chooseDay(user: Clicker, trigger: Element, day: string): Promise<void> {
  await user.click(trigger);
  for (let turns = 0; turns < 240; turns += 1) {
    const cell = document.querySelector<HTMLElement>(`.pc-date-panel [data-day="${day}"]:not([data-outside])`);
    if (cell) {
      if (cell.getAttribute('aria-disabled') === 'true') throw new Error(`Day ${day} cannot be chosen here`);
      await user.click(cell);
      return;
    }
    const month = document.querySelector<HTMLElement>('.pc-date-panel .pc-calendar')?.dataset['month'];
    if (month === undefined) throw new Error('No date panel is open');
    const turn = document.querySelector<HTMLElement>(
      `.pc-date-panel [data-turn="${day.slice(0, 7) < month ? 'previous' : 'next'}"]`,
    );
    if (!turn) throw new Error('The date panel has no month buttons');
    await user.click(turn);
  }
  throw new Error(`Day ${day} is out of reach`);
}

/** jsdom has no top layer: from now on a modal `<dialog>` is shown by its open attribute. For a test setup file. */
export function showDialogs(): void {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

/**
 * Stubs the HTML Popover API (`showPopover`, `hidePopover`, `:popover-open`) on jsdom prototypes for Top Layer tests.
 * Call `restore()` in a `finally` block to leave global DOM prototypes unchanged.
 */
export function stubPopoverApi(): { readonly shows: number; readonly hides: number; restore: () => void } {
  const origShow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'showPopover');
  const origHide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover');
  const origMatches = Object.getOwnPropertyDescriptor(Element.prototype, 'matches');
  const origMatchesFn = origMatches?.value as ((this: Element, selector: string) => boolean) | undefined;
  let opened = false;
  let shows = 0;
  let hides = 0;
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value() {
      opened = true;
      shows += 1;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value() {
      opened = false;
      hides += 1;
    },
  });
  Object.defineProperty(Element.prototype, 'matches', {
    configurable: true,
    value(this: Element, selector: string) {
      if (selector === ':popover-open') return opened;
      return origMatchesFn ? origMatchesFn.call(this, selector) : false;
    },
  });
  return {
    get shows() {
      return shows;
    },
    get hides() {
      return hides;
    },
    restore() {
      if (origShow) Object.defineProperty(HTMLElement.prototype, 'showPopover', origShow);
      else Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
      if (origHide) Object.defineProperty(HTMLElement.prototype, 'hidePopover', origHide);
      else Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover');
      if (origMatches) Object.defineProperty(Element.prototype, 'matches', origMatches);
    },
  };
}

/** A change the page asked for, as `stubApi` saw it: `VERB path?query` and its JSON. */
export interface SeenCall {
  readonly call: string;
  readonly body: unknown;
}

/** What each `VERB path` answers: a JSON body, or a whole Response. */
export type ApiAnswers = Readonly<Record<string, (url: URL, body: unknown) => unknown>>;

/** A `fetch` for `vi.stubGlobal` that answers the page's API calls, `{}` where nothing is given, and puts those that
 * change something into `seen`. */
export function stubApi(answers: ApiAnswers, seen: SeenCall[]) {
  return (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'https://app.example.test');
    const call = `${init.method ?? 'GET'} ${url.pathname}`;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (!call.startsWith('GET')) seen.push({ call: `${call}${url.search}`, body });
    const answer = answers[call]?.(url, body);
    return Promise.resolve(answer instanceof Response ? answer : Response.json(answer ?? {}));
  };
}
