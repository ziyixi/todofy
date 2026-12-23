import { expect, test, type Page } from '@playwright/test';
import { kitSelect, pick, selectValue, settledBox } from './kit';

/**
 * Notifications on a phone (src/push.ts, NotificationsDialog): headless Chromium has no push service, so the page's
 * PushManager hands out a synthetic subscription on Google's push host, which the local Worker's fake push service
 * accepts, and the page's Notification grants the permission it asks for. Synthetic devices only.
 */
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

async function fakePushManager(page: Page) {
  await page.addInitScript(() => {
    const encode = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const decode = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
    // Headless Chromium answers every notification permission "denied"; the page asks, and this one grants it. Both
    // the permission and the subscription outlive a reload, as a browser's do.
    Object.defineProperty(Notification, 'permission', {
      get: () => sessionStorage.getItem('fake.permission') ?? 'default',
    });
    Notification.requestPermission = () => {
      sessionStorage.setItem('fake.permission', 'granted');
      return Promise.resolve('granted');
    };
    const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic-browser';
    function subscription(): PushSubscription | null {
      const saved = sessionStorage.getItem('fake.subscription');
      if (!saved) return null;
      const { key, p256dh, auth } = JSON.parse(saved) as { key: string; p256dh: string; auth: string };
      return {
        endpoint,
        options: { applicationServerKey: decode(key).buffer, userVisibleOnly: true },
        toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
        unsubscribe: () => {
          sessionStorage.removeItem('fake.subscription');
          return Promise.resolve(true);
        },
      } as unknown as PushSubscription;
    }
    PushManager.prototype.getSubscription = () => Promise.resolve(subscription());
    PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
      const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
      const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
      sessionStorage.setItem(
        'fake.subscription',
        JSON.stringify({
          key: encode(options?.applicationServerKey as Uint8Array),
          p256dh: encode(raw),
          auth: encode(crypto.getRandomValues(new Uint8Array(16))),
        }),
      );
      return subscription()!;
    };
  });
}
async function openNotifications(page: Page) {
  await page.getByRole('navigation', { name: 'Pages', exact: true }).getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  return page.getByRole('dialog', { name: 'Notifications' });
}

// feature: reminders.push-devices
test('a phone turns notifications on, sends itself a test and turns them off', async ({ page }) => {
  await fakePushManager(page);
  await page.goto('/#/today');
  const dialog = await openNotifications(page);
  await expect(dialog.getByText('This device gets no reminders.')).toBeVisible();
  // A bottom sheet, as every dialog on a phone.
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBe(390);

  await dialog.getByRole('button', { name: 'Turn on notifications' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Notifications are on for this device.');
  const devices = dialog.getByRole('region', { name: 'Devices' });
  await expect(devices.getByRole('listitem')).toHaveCount(1);
  await expect(devices.getByText('This device')).toBeVisible();
  await expect(devices.getByText('No push yet')).toBeVisible();

  await dialog.getByRole('button', { name: 'Send a test' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Test sent.');
  await expect(devices.getByText(/^Last push /u)).toBeVisible();

  // Opening Tasks again saves the same subscription: still one device.
  await page.reload();
  const again = await openNotifications(page);
  await expect(again.getByRole('region', { name: 'Devices' }).getByRole('listitem')).toHaveCount(1);
  await again.getByRole('button', { name: 'Turn off' }).click();
  await expect(again.getByRole('status')).toHaveText('Notifications are off for this device.');
  await expect(again.getByText('No device gets notifications yet.')).toBeVisible();
  await expect(again.getByRole('button', { name: 'Turn on notifications' })).toBeVisible();
});

// feature: reminders.settings
test('the reminder settings save each change and keep it', async ({ page }) => {
  await page.goto('/#/today');
  let dialog = await openNotifications(page);
  const reminders = dialog.getByRole('region', { name: 'Reminders' });
  await expect(reminders.getByRole('checkbox', { name: 'Tasks with a time' })).toBeChecked();
  await pick(reminders, 'When', '15 minutes before');
  await pick(reminders, 'Summary time', '7:00 AM');
  await reminders.getByRole('checkbox', { name: 'Summary of Today' }).uncheck();
  await expect(kitSelect(reminders, 'Summary time')).toBeDisabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.reload();
  dialog = await openNotifications(page);
  const saved = dialog.getByRole('region', { name: 'Reminders' });
  await expect(selectValue(saved, 'When')).toHaveText('15 minutes before');
  await expect(selectValue(saved, 'Summary time')).toHaveText('7:00 AM');
  await expect(saved.getByRole('checkbox', { name: 'Summary of Today' })).not.toBeChecked();
  await saved.getByRole('checkbox', { name: 'Summary of Today' }).check();
  await pick(saved, 'Summary time', '9:00 AM');
  await pick(saved, 'When', 'At the time');
});

test('device discovery keeps the sheet and controls still on first open and reopen', async ({ page }) => {
  await fakePushManager(page);
  await page.goto('/#/today');
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/tasks/v1/pushDevices',
    async (route) => {
      await ready;
      await route.continue();
    },
    { times: 1 },
  );
  const dialog = await openNotifications(page);
  const geometry = async () => ({
    sheet: await settledBox(dialog),
    close: await settledBox(dialog.getByRole('button', { name: 'Close dialog' })),
    setup: await settledBox(dialog.getByRole('button', { name: 'Turn on notifications' })),
    scroll: await dialog.evaluate((element) => [element.scrollTop, window.scrollY]),
  });
  const before = await geometry().finally(release);
  await expect(dialog.getByRole('region', { name: 'Devices' })).toBeVisible();
  expect(await geometry()).toEqual(before);
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await openNotifications(page);
  await expect(dialog.getByRole('region', { name: 'Devices' })).toBeVisible();
  expect(await geometry()).toEqual(before);
});

test('a refused reminder setting keeps its confirmed value', async ({ page }) => {
  await page.route('**/api/tasks/v1/reminderSettings**', (route) =>
    route.request().method() === 'PATCH' ? route.fulfill({ status: 503, body: '' }) : route.fallback(),
  );
  await page.goto('/#/today');
  const dialog = await openNotifications(page);
  const reminder = dialog.getByRole('checkbox', { name: 'Summary of Today' });
  const wasChecked = await reminder.isChecked();
  await reminder.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(reminder).toBeChecked({ checked: wasChecked });
  await expect(reminder).toBeEnabled();
});

test('a failed first read does not report an empty device list', async ({ page }) => {
  await page.route('**/api/tasks/v1/reminderSettings**', (route) => route.fulfill({ status: 503, body: '' }), {
    times: 1,
  });
  await page.goto('/#/today');
  const dialog = await openNotifications(page);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Devices' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  const reopened = await openNotifications(page);
  await expect(reopened.getByRole('region', { name: 'Devices' })).toBeVisible();
  await expect(reopened.getByRole('alert')).toHaveCount(0);
});

test('Safari in an iPhone tab explains the Home Screen step instead of a switch', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  const page = await context.newPage();
  // A Safari tab has no PushManager until Tasks runs from the Home Screen.
  await page.addInitScript(() => {
    delete (window as { PushManager?: unknown }).PushManager;
  });
  await page.goto('/#/today');
  const dialog = await openNotifications(page);
  await expect(dialog.getByText(/Tap Share, then Add to Home Screen/u)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0);
  await context.close();
});
