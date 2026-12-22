import { useEffect } from 'react';
import type { Catalog } from './api';
import { api } from './api';

/**
 * Web Push on this device: the subscription Tasks' Worker pushes reminders to (worker/src/reminders.ts). On an
 * iPhone or iPad, Safari lets only a Home Screen app subscribe (iOS 16.4 and later). Turning notifications on here
 * is remembered in this browser, so opening Tasks saves the subscription again, with a new key if Tasks' key
 * changed; turning them off forgets it.
 */
const ENABLED_KEY = 'tasks.push';

export type PushState = 'unsupported' | 'install' | 'blocked' | 'off' | 'on';

function standalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
function appleMobile(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))
  );
}
function remembered(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}
function remember(on: boolean): void {
  try {
    if (on) localStorage.setItem(ENABLED_KEY, '1');
    else localStorage.removeItem(ENABLED_KEY);
  } catch {
    // Without storage, opening Tasks just does not refresh the subscription.
  }
}

/** What this device can do now: subscribe, or why it cannot. */
export function pushState(): PushState {
  const capable = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!capable) return appleMobile() && !standalone() ? 'install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return Notification.permission === 'granted' && remembered() ? 'on' : 'off';
}

/** A name for this device, such as "iPhone · Home Screen" or "Mac · Chrome". */
export function deviceName(agent = navigator.userAgent, installed = standalone()): string {
  const device = /iPhone/.test(agent)
    ? 'iPhone'
    : /iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)
      ? 'iPad'
      : /Android/.test(agent)
        ? 'Android'
        : /Macintosh/.test(agent)
          ? 'Mac'
          : /Windows/.test(agent)
            ? 'Windows'
            : 'Browser';
  const app = installed
    ? 'Home Screen'
    : /Edg\//.test(agent)
      ? 'Edge'
      : /Firefox\//.test(agent)
        ? 'Firefox'
        : /Chrome\//.test(agent)
          ? 'Chrome'
          : 'Safari';
  return `${device} · ${app}`;
}

/** The device name the Worker gives a subscription: the first 16 hex digits of its endpoint's SHA-256. */
export async function deviceId(endpoint: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  return `pushDevices/${Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function sameKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const current = subscription.options.applicationServerKey;
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((byte, index) => byte === key[index]);
}

/** This browser's subscription for Tasks' key, made or renewed as needed. */
async function subscription(webPushKey: string): Promise<PushSubscription> {
  const registration = await navigator.serviceWorker.ready;
  const key = fromBase64url(webPushKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing && sameKey(existing, key)) return existing;
  await existing?.unsubscribe();
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}
async function save(current: PushSubscription): Promise<string> {
  const json = current.toJSON();
  const device = await api.createPushDevice({
    pushDevice: {
      endpoint: current.endpoint,
      p256dh: json.keys?.p256dh ?? '',
      auth: json.keys?.auth ?? '',
      displayName: deviceName(),
    },
  });
  return device.name;
}

/** The browser refused notifications; the message says so on the page. */
export class PushRefused extends Error {}

/** Asks for permission, subscribes and saves this device: its name, or PushRefused. */
export async function turnOn(): Promise<string> {
  if ((await Notification.requestPermission()) !== 'granted') throw new PushRefused('Notifications are not allowed');
  const { webPushKey } = await api.getReminderSettings({ name: 'reminderSettings' });
  const name = await save(await subscription(webPushKey));
  remember(true);
  return name;
}

/** Forgets this device on both sides. */
export async function turnOff(): Promise<void> {
  remember(false);
  const registration = await navigator.serviceWorker.ready;
  const current = await registration.pushManager.getSubscription();
  if (!current) return;
  try {
    await api.deletePushDevice({ name: await deviceId(current.endpoint) });
  } catch {
    // Already gone on the Worker's side.
  }
  await current.unsubscribe();
}

/** This device's name when it receives pushes now, else "". */
export async function thisDevice(): Promise<string> {
  if (pushState() !== 'on') return '';
  const registration = await navigator.serviceWorker.ready;
  const current = await registration.pushManager.getSubscription();
  return current ? deviceId(current.endpoint) : '';
}

/**
 * On opening Tasks: saves this device's subscription again when notifications are on here (a push service may have
 * renewed it, or Tasks' key changed), and shows Today's count as the app's badge.
 */
export function usePushSync(catalog: Catalog): void {
  useEffect(() => {
    if (pushState() !== 'on') return;
    void (async () => {
      const { webPushKey } = await api.getReminderSettings({ name: 'reminderSettings' });
      await save(await subscription(webPushKey));
    })().catch(() => {
      // The settings dialog shows this device's state; a failed refresh is retried at the next open.
    });
  }, []);
  const today = catalog.taskCounts?.find((count) => count.view === 'today')?.count;
  useEffect(() => {
    if (today === undefined || !('setAppBadge' in navigator)) return;
    void (today ? navigator.setAppBadge(today) : navigator.clearAppBadge()).catch(() => {
      // Badges need the installed app and notification permission.
    });
  }, [today]);
}
