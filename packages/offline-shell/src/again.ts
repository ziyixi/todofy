/**
 * Loads the page again, once, when its script or stylesheet did not come: in the seconds of a release the page can be the
 * new one's while the machine that is asked for its files still has the old ones, and it would stay blank. The Vite
 * plugin (vite.mjs) writes this file out as a plain script that the page runs before any other, so nothing here may be
 * imported at run time. Its name changes only with its own text: the release before has it too.
 *
 * It says what happens, since the page itself cannot. A second failure in a row is not tried again by itself.
 */
{
  /** This tab's note that the page was loaded again; it goes when a page came whole. */
  const NOTE = 'page-again';
  /** A release reaches every machine within a few seconds. */
  const WAIT_MS = 3_000;
  let failed = false;

  /** Whether this failure is the first one in a row. Without a note of it, it could go on for ever. */
  const isFirst = (): boolean => {
    try {
      if (sessionStorage.getItem(NOTE) !== null) return false;
      sessionStorage.setItem(NOTE, '1');
      return true;
    } catch {
      return false;
    }
  };

  const say = (...what: (Node | string)[]): void => {
    const line = document.createElement('p');
    line.setAttribute('role', 'status');
    line.style.margin = '24px';
    line.append(...what);
    document.body.append(line);
  };

  const tell = (): void => {
    if (isFirst()) {
      say('有文件没有取到，正在重新打开…');
      setTimeout(() => location.reload(), WAIT_MS);
      return;
    }
    // By the network and not from the device (worker.ts), and an address of its own, or a # in it would load nothing.
    const again = new URL(location.href);
    again.searchParams.set('login', String(Date.now()));
    const link = document.createElement('a');
    link.href = again.href;
    link.textContent = '再试一次';
    say('页面的文件还是没有取到。', link);
  };

  /**
   * Whether the page is nothing without this file. Cloudflare writes a module script of another site into a page that
   * comes from the network, which the app's own rules refuse each time: that is no failure.
   */
  const isOwn = (element: Element): boolean => {
    if (!element.matches('script[type="module"], link[rel="stylesheet"]')) return false;
    const address = element.getAttribute('src') ?? element.getAttribute('href') ?? '';
    return new URL(address, location.href).origin === new URL(location.href).origin;
  };

  const onError = ({ target }: Event): void => {
    if (failed || !(target instanceof Element) || !isOwn(target)) return;
    failed = true;
    // The stylesheet is in the head, before there is a place for words.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tell, { once: true });
    else tell();
  };

  // The errors of a script or a link reach the window only on their way down.
  window.addEventListener('error', onError, true);
  window.addEventListener('load', () => {
    window.removeEventListener('error', onError, true);
    if (failed) return;
    try {
      sessionStorage.removeItem(NOTE);
    } catch {
      // There is none.
    }
  });
}
