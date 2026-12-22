/**
 * "立即检查": asks for a check, then reads the watch again until the check is done and has the page draw what it found,
 * so nobody has to reload. A check may start only 15 minutes after the page's last fetch: until then nothing is read
 * and the button says 已安排检查. A change found is followed through the second read that confirms it. Leaving the page
 * ends it all.
 */
import type { Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { kitButton, toast } from '@ziyixi/ui-dom';
import { api, errorMessage, newRequestId, withRetry } from './api.ts';
import type { Host } from './app.ts';
import { ms, relative } from './format.ts';

/** How often a watch whose check is due is read again. */
const LOOK_MS = 3_000;
/** How many reads in a row may find nothing new (2 minutes) before the page stops looking. */
const LOOKS_MAX = 40;
/** A check further away is not waited for: more than the 15 minutes, less than what a site that asks to slow down wants. */
const FAR_MS = 20 * 60_000;

/** The page's side: its clock, whether it is still shown, and how it reads and draws its watches again. */
interface Page {
  readonly host: Host;
  readonly shown: () => boolean;
  readonly redraw: () => void;
}

export class CheckNow {
  /** The names of the watches whose check is waited for. */
  private readonly waiting = new Set<string>();

  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /** The watch's button: 立即检查, or what its check is doing. */
  button(watch: Watch): HTMLButtonElement {
    const wait = this.untilDue(watch);
    if (this.waiting.has(watch.name) && wait <= FAR_MS)
      return kitButton(wait === 0 ? '正在检查…' : '已安排检查', () => undefined, { size: 's', disabled: true });
    const asks = kitButton(
      '立即检查',
      () => {
        asks.disabled = true;
        void this.ask(watch.name).catch((error: unknown) => {
          asks.disabled = false;
          toast(errorMessage(error), { tone: 'danger' });
        });
      },
      { size: 's' },
    );
    return asks;
  }

  private async ask(name: string): Promise<void> {
    const requestId = newRequestId();
    const asked = await withRetry(() => api.checkWatch({ name, requestId }));
    const next = asked.health?.nextCheckTime;
    toast(this.untilDue(asked) === 0 ? '正在检查' : `${relative(next, this.page.host.now())}检查`);
    void this.follow(asked);
  }

  /** How long until the watch's next check is due; Infinity: none is planned. */
  private untilDue(watch: Watch): number {
    const at = ms(watch.health?.nextCheckTime);
    return at === null ? Infinity : Math.max(0, at - this.page.host.now());
  }

  /** Reads the watch again until the check it waits for is done, drawing the page at every step of it. */
  async follow(watch: Watch): Promise<void> {
    const { host, shown, redraw } = this.page;
    const { name } = watch;
    if (this.waiting.has(name)) {
      redraw();
      return;
    }
    this.waiting.add(name);
    let last = watch;
    let drawn: boolean | null = null;
    for (let looks = 0; looks < LOOKS_MAX; looks += 1) {
      const wait = this.untilDue(last);
      if (wait > FAR_MS) break;
      if (drawn !== (wait === 0)) redraw();
      drawn = wait === 0;
      await host.wait(Math.max(LOOK_MS, wait));
      if (!shown()) return;
      // A read that fails is one that found nothing new.
      const read = await api.getWatch({ name }).catch(() => last);
      const done = ms(read.health?.lastCheckTime) !== ms(last.health?.lastCheckTime);
      if (done && read.health?.pendingConfirmation !== true) break;
      if (done) drawn = null;
      if (done || this.untilDue(read) > 0) looks = 0;
      last = read;
    }
    this.waiting.delete(name);
    if (shown()) redraw();
  }
}
