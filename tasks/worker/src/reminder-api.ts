/**
 * TasksUiService's reminder RPCs: their input is checked and their messages made here, and the jobs object
 * (jobs.ts, reminders.ts) keeps the state. A device's ID is the first 16 hexadecimal digits of its endpoint's SHA-256,
 * so a browser that saves the same subscription again keeps its device.
 */
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromMs, type Empty } from '@ziyixi/proto/protobuf/wkt';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  ListPushDevicesResponseSchema,
  PushDeviceSchema,
  ReminderSettingsSchema,
  type CreatePushDeviceRequest,
  type DeletePushDeviceRequest,
  type GetReminderSettingsRequest,
  type ListPushDevicesResponse,
  type PushDevice,
  type ReminderSettings,
  type TestPushDeviceRequest,
  type UpdateReminderSettingsRequest,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import type { Env } from './env.ts';
import { invalid, missing } from './errors.ts';
import { JOBS_OBJECT } from './jobs.ts';
import type { DeviceView, ReminderValues } from './reminders.ts';
import { fromBase64url, pushService } from './web-push.ts';

const SETTINGS = 'reminderSettings';
const MASKABLE = ['timed', 'timed_lead_minutes', 'daily_summary', 'summary_hour'] as const;

function jobs(env: Env) {
  return env.JOBS.get(env.JOBS.idFromName(JOBS_OBJECT));
}
function settingsMessage(values: ReminderValues & { webPushKey: string }): ReminderSettings {
  return create(ReminderSettingsSchema, { name: SETTINGS, ...values });
}
function deviceMessage(device: DeviceView): PushDevice {
  return create(PushDeviceSchema, {
    name: `pushDevices/${device.id}`,
    displayName: device.displayName,
    pushService: device.pushService,
    createTime: timestampFromMs(device.createTime),
    ...(device.lastPushTime === null ? {} : { lastPushTime: timestampFromMs(device.lastPushTime) }),
    lastError: device.lastError,
  });
}
function deviceId(name: string): string {
  const match = /^pushDevices\/([0-9a-f]{16})$/.exec(name);
  return match?.[1] ?? missing();
}
function base64urlBytes(text: string, bytes: number): boolean {
  try {
    return fromBase64url(text).length === bytes;
  } catch {
    return false;
  }
}

export async function getReminderSettings(env: Env, input: GetReminderSettingsRequest): Promise<ReminderSettings> {
  if (input.name !== SETTINGS) missing();
  return settingsMessage(await jobs(env).reminderSettings());
}

export async function updateReminderSettings(
  env: Env,
  input: UpdateReminderSettingsRequest,
): Promise<ReminderSettings> {
  const resource = input.reminderSettings;
  if (resource?.name !== SETTINGS) invalid();
  const paths = input.updateMask?.paths ?? [];
  if (!paths.length || paths.some((path) => !(MASKABLE as readonly string[]).includes(path)))
    invalid('Name the reminder settings to change');
  const lead = resource.timedLeadMinutes;
  const hour = resource.summaryHour;
  if (paths.includes('timed_lead_minutes') && (!Number.isInteger(lead) || lead < 0 || lead > 1440))
    invalid('A reminder comes 0 to 1440 minutes before');
  if (paths.includes('summary_hour') && (!Number.isInteger(hour) || hour < 0 || hour > 23))
    invalid('The summary hour is 0 to 23');
  // Only the masked fields go to the jobs object, which merges them with what it holds: a read here and a write
  // there would let two requests at once each put back the other's field as it was.
  const change: Partial<ReminderValues> = {
    ...(paths.includes('timed') ? { timed: resource.timed } : {}),
    ...(paths.includes('timed_lead_minutes') ? { timedLeadMinutes: lead } : {}),
    ...(paths.includes('daily_summary') ? { dailySummary: resource.dailySummary } : {}),
    ...(paths.includes('summary_hour') ? { summaryHour: hour } : {}),
  };
  return settingsMessage(await jobs(env).updateReminderSettings(change));
}

export async function listPushDevices(env: Env): Promise<ListPushDevicesResponse> {
  const devices = await jobs(env).pushDevices();
  return create(ListPushDevicesResponseSchema, { pushDevices: devices.map(deviceMessage) });
}

export async function createPushDevice(env: Env, input: CreatePushDeviceRequest): Promise<PushDevice> {
  const device = input.pushDevice;
  if (!device) invalid();
  const service = pushService(device.endpoint);
  if (!service) invalid('This browser uses a push service Tasks does not send to');
  if (!base64urlBytes(device.p256dh, 65) || !base64urlBytes(device.auth, 16)) invalid('Invalid push subscription');
  const displayName = device.displayName.trim();
  if (displayName.length > 80) invalid('A device name has at most 80 characters');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(device.endpoint)));
  const id = [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const saved = await jobs(env).savePushDevice({
    id,
    displayName: displayName || service,
    endpoint: device.endpoint,
    p256dh: device.p256dh,
    auth: device.auth,
    pushService: service,
  });
  if (!saved)
    throw new RpcError(Code.RESOURCE_EXHAUSTED, 'TOO_MANY_DEVICES', 'Turn notifications off on another device first');
  return deviceMessage(saved);
}

export async function deletePushDevice(env: Env, input: DeletePushDeviceRequest): Promise<Empty> {
  if (!(await jobs(env).deletePushDevice(deviceId(input.name)))) missing();
  return create(EmptySchema);
}

export async function testPushDevice(env: Env, input: TestPushDeviceRequest): Promise<PushDevice> {
  const device = await jobs(env).testPushDevice(deviceId(input.name));
  return device ? deviceMessage(device) : missing();
}

/** After a task mutation: the jobs object reads the next reminder again. Never fails the request that called it. */
export async function remindersChanged(env: Env): Promise<void> {
  try {
    await jobs(env).remindersChanged();
  } catch {
    // The next scheduled wake reads it anyway.
  }
}
