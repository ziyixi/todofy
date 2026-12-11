import { useCallback, useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { PushDevice, ReminderSettings } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { api, describeError } from '../api';
import { pushState, thisDevice, turnOff, turnOn, type PushState } from '../push';
import { Dialog } from './Dialog';
import './notifications.css';

const LEADS = [
  [0, 'At the time'],
  [5, '5 minutes before'],
  [10, '10 minutes before'],
  [15, '15 minutes before'],
  [30, '30 minutes before'],
  [60, '1 hour before'],
  [120, '2 hours before'],
  [1440, '1 day before'],
] as const;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const hourLabel = (hour: number) =>
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    Date.UTC(2000, 0, 1, hour),
  );
type Values = Pick<ReminderSettings, 'timed' | 'timedLeadMinutes' | 'dailySummary' | 'summaryHour'>;
const MASK: Record<keyof Values, string> = {
  timed: 'timed',
  timedLeadMinutes: 'timed_lead_minutes',
  dailySummary: 'daily_summary',
  summaryHour: 'summary_hour',
};

function lastPush(device: PushDevice): string {
  if (device.lastError) return `Last push failed (${device.lastError})`;
  if (!device.lastPushTime) return 'No push yet';
  const at = new Date(Number(device.lastPushTime.seconds) * 1000);
  return `Last push ${at.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}

function ThisDevice({
  state,
  busy,
  onOn,
  onTest,
  onOff,
}: {
  state: PushState;
  busy: boolean;
  onOn: () => void;
  onTest: () => void;
  onOff: () => void;
}) {
  if (state === 'install')
    return (
      <p className="notifications-help">
        On iPhone and iPad, Safari sends notifications only to the Home Screen app. Tap Share, then Add to Home Screen,
        and open Tasks from the new icon.
      </p>
    );
  if (state === 'unsupported') return <p className="notifications-help">This browser cannot receive notifications.</p>;
  if (state === 'blocked')
    return (
      <p className="notifications-help">
        Notifications are blocked for Tasks. Allow them in Settings, Notifications, Tasks (or in this browser&apos;s
        site settings), then open this again.
      </p>
    );
  if (state === 'off')
    return (
      <div className="notifications-actions">
        <p className="notifications-help">This device gets no reminders.</p>
        <button className="primary-button" disabled={busy} onClick={onOn}>
          Turn on notifications
        </button>
      </div>
    );
  return (
    <div className="notifications-actions">
      <p className="notifications-help">This device gets reminders.</p>
      <button className="secondary-button" disabled={busy} onClick={onTest}>
        Send a test
      </button>
      <button className="secondary-button" disabled={busy} onClick={onOff}>
        Turn off
      </button>
    </div>
  );
}

function ReminderOptions({ values, onChange }: { values: Values; onChange: (change: Partial<Values>) => void }) {
  return (
    <section className="notifications-section" aria-label="Reminders">
      {/* feature: reminders.settings */}
      <h3>Reminders</h3>
      <div className="notifications-option">
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={values.timed}
            onChange={(event) => onChange({ timed: event.target.checked })}
          />
          Tasks with a time
        </label>
        <select
          aria-label="When"
          value={values.timedLeadMinutes}
          disabled={!values.timed}
          onChange={(event) => onChange({ timedLeadMinutes: Number(event.target.value) })}
        >
          {LEADS.map(([minutes, label]) => (
            <option key={minutes} value={minutes}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="notifications-option">
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={values.dailySummary}
            onChange={(event) => onChange({ dailySummary: event.target.checked })}
          />
          Summary of Today
        </label>
        <select
          aria-label="Summary time"
          value={values.summaryHour}
          disabled={!values.dailySummary}
          onChange={(event) => onChange({ summaryHour: Number(event.target.value) })}
        >
          {HOURS.map((hour) => (
            <option key={hour} value={hour}>
              {hourLabel(hour)}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}

function DeviceList({
  devices,
  current,
  busy,
  onRemove,
}: {
  devices: PushDevice[];
  current: string;
  busy: boolean;
  onRemove: (device: PushDevice) => void;
}) {
  return (
    <section className="notifications-section" aria-label="Devices">
      {/* feature: reminders.push-devices */}
      <h3>Devices</h3>
      {devices.length === 0 && <p className="notifications-help">No device gets notifications yet.</p>}
      <ul className="notifications-devices">
        {devices.map((device) => (
          <li key={device.name}>
            <span>
              <strong>{device.displayName}</strong>
              {device.name === current && <span className="notifications-tag">This device</span>}
              <small>{lastPush(device)}</small>
            </span>
            <button
              className="icon-button"
              aria-label={`Remove ${device.displayName}`}
              disabled={busy}
              onClick={() => onRemove(device)}
            >
              <Trash2 size={16} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface Loaded {
  settings: ReminderSettings;
  devices: PushDevice[];
  current: string;
}
async function load(): Promise<Loaded> {
  const [settings, list, current] = await Promise.all([
    api.getReminderSettings({ name: 'reminderSettings' }),
    api.listPushDevices({}),
    thisDevice().catch(() => ''),
  ]);
  return { settings, devices: list.pushDevices, current };
}

/** Notifications: this device's push subscription, what Tasks pushes, and every device that receives it. */
export function NotificationsDialog({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState(pushState);
  const [values, setValues] = useState<Values>();
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [current, setCurrent] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const show = useCallback((loaded: Loaded) => {
    setValues(loaded.settings);
    setDevices(loaded.devices);
    setCurrent(loaded.current);
    setState(pushState());
  }, []);
  useEffect(() => {
    load().then(show, (reason: unknown) => setMessage({ text: describeError(reason), error: true }));
  }, [show]);
  async function act(work: () => Promise<string | undefined>) {
    setBusy(true);
    setMessage(undefined);
    try {
      const text = await work();
      show(await load());
      if (text) setMessage({ text, error: false });
    } catch (reason) {
      setMessage({
        text: reason instanceof Error && !('status' in reason) ? reason.message : describeError(reason),
        error: true,
      });
      setState(pushState());
    } finally {
      setBusy(false);
    }
  }
  function change(update: Partial<Values>) {
    if (!values) return;
    const next = { ...values, ...update };
    setValues(next);
    void act(async () => {
      const paths = (Object.keys(update) as (keyof Values)[]).map((key) => MASK[key]);
      await api.updateReminderSettings({
        reminderSettings: { name: 'reminderSettings', ...next },
        updateMask: { paths },
      });
      return undefined;
    });
  }
  return (
    <Dialog title="Notifications" onClose={onClose} className="notifications-dialog">
      <div className="notifications-body">
        {message && (
          <p
            className={message.error ? 'error-message' : 'notifications-sent'}
            role={message.error ? 'alert' : 'status'}
          >
            {message.text}
          </p>
        )}
        <section className="notifications-section" aria-label="This device">
          <h3>This device</h3>
          <ThisDevice
            state={state}
            busy={busy}
            onOn={() =>
              void act(async () => {
                await turnOn();
                return 'Notifications are on for this device.';
              })
            }
            onTest={() =>
              void act(async () => {
                const device = await api.testPushDevice({ name: await thisDevice() });
                return device.lastError ? `The push service refused it (${device.lastError}).` : 'Test sent.';
              })
            }
            onOff={() =>
              void act(async () => {
                await turnOff();
                return 'Notifications are off for this device.';
              })
            }
          />
        </section>
        {values && <ReminderOptions values={values} onChange={change} />}
        <DeviceList
          devices={devices}
          current={current}
          busy={busy}
          onRemove={(device) =>
            void act(async () => {
              if (device.name === current) await turnOff();
              else await api.deletePushDevice({ name: device.name });
              return undefined;
            })
          }
        />
      </div>
    </Dialog>
  );
}
