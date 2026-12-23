import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ListPushDevicesResponseSchema, ReminderSettingsSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { api } from '../api';
import { NotificationsDialog } from './NotificationsDialog';

beforeAll(() => {
  // jsdom has no modal dialogs: opening and closing only set the attribute.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
beforeEach(() => {
  vi.spyOn(api, 'getReminderSettings').mockResolvedValue(
    create(ReminderSettingsSchema, { name: 'reminderSettings', timed: true, dailySummary: true, summaryHour: 8 }),
  );
  vi.spyOn(api, 'listPushDevices').mockResolvedValue(create(ListPushDevicesResponseSchema));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("says a change that did not reach Tasks in Tasks' words, not the browser's", async () => {
  vi.spyOn(api, 'updateReminderSettings').mockRejectedValue(new TypeError('Failed to fetch'));
  render(<NotificationsDialog onClose={() => {}} />);
  const reminder = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Summary of Today' });
  fireEvent.click(reminder);
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not confirm this change. Check your connection and try again.',
  );
  expect(reminder.checked).toBe(true);
});

it('says that notifications are not allowed when the browser refuses them', async () => {
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: () => Promise.resolve('denied') });
  Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  try {
    render(<NotificationsDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Notifications are not allowed');
  } finally {
    Reflect.deleteProperty(navigator, 'serviceWorker');
  }
});
