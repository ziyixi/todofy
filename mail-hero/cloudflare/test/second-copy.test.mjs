// The newest snapshot's second copy without workerd (src/native/second-copy.ts): a snapshot manifest as the shared
// copy reads it (object files first, each to its path under objects/ and copied once, then the other files under the
// snapshot's prefix), the newest snapshot the runner completed, and what Ops reports (counters and the two warnings,
// nothing when not configured), read back strictly with the contract's rules. native-second-copy-runtime.test.mjs
// runs the copy in workerd. Synthetic manifests only.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as ops from '@ziyixi/proto/ops/v1/ops_pb'
import { fromWire } from '@ziyixi/proto/wire-json'
import { MemoryKv } from '@ziyixi/backup-copy/testing'
import { buildStatus } from '../src/native/ops-core.ts'
import {
  copyObjects, NEWEST_KEY, newestSnapshot, OBJECTS_ROOT, recordNewest, SECOND_COPY_STALE_MS, secondCopyFacts, sharedObjects,
} from '../src/native/second-copy.ts'

const PREFIX = 'snapshots-v2/2026-11-28/00000000-0000-4000-8000-000000000001/'
const OBJECT_A = `objects/${'a'.repeat(64)}.bin`
const OBJECT_B = `objects/${'b'.repeat(64)}.bin`
const manifest = (files) => JSON.stringify({ version: 2, format: 'mailhero.native-backup.v2', encrypted: false, files })
const FILES = [
  { path: 'control.json', bytes: 10, sha256: '0'.repeat(64), kind: 'control' },
  { path: 'database/messages/0.json', bytes: 20, sha256: '0'.repeat(64), kind: 'database' },
  { path: OBJECT_A, bytes: 30, sha256: '0'.repeat(64), kind: 'object', object_key: 'raw/synthetic.eml' },
  { path: OBJECT_B, bytes: 0, sha256: '0'.repeat(64), kind: 'object', object_key: 'payload/synthetic.json' },
  { path: 'source-manifest.json', bytes: 40, sha256: '0'.repeat(64), kind: 'source_manifest' },
]

test('a snapshot\'s object files come first, each to its path under objects/ and shared; then its other files', () => {
  assert.equal(OBJECTS_ROOT, 'objects/')
  assert.deepEqual(copyObjects(manifest(FILES), PREFIX), [
    { key: PREFIX + OBJECT_A, target: OBJECT_A, bytes: 30, shared: true },
    { key: PREFIX + OBJECT_B, target: OBJECT_B, bytes: 0, shared: true },
    { key: PREFIX + 'control.json', bytes: 10 },
    { key: PREFIX + 'database/messages/0.json', bytes: 20 },
    { key: PREFIX + 'source-manifest.json', bytes: 40 },
  ])
  assert.deepEqual([...sharedObjects(manifest(FILES))].sort(), [OBJECT_A, OBJECT_B])
  for (const text of [
    'not json', JSON.stringify({ version: 2, format: 'other', files: [] }), JSON.stringify({ version: 1, format: 'mailhero.native-backup.v2', files: [] }),
    manifest('no'), manifest([null]), manifest([{ path: 'control.json', bytes: -1, kind: 'control' }]),
    manifest([{ path: 'objects/x.bin', bytes: 1, kind: 'object' }]), manifest([{ path: `../${OBJECT_A}`, bytes: 1, kind: 'object' }]),
  ]) assert.equal(copyObjects(text, PREFIX), 'manifest_invalid', text)
  assert.deepEqual([...sharedObjects('not json')], [])
})

test('the newest snapshot is the one the runner completed, recorded once', () => {
  const kv = new MemoryKv()
  assert.equal(newestSnapshot(kv), null)
  assert.equal(recordNewest(kv, null), false)
  assert.equal(recordNewest(kv, { key: 'snapshots-v2/2026-11-28/x/manifest.json', verified_at: '2026-11-28T04:20:00Z' }), false)
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: 'not a time' }), false)
  assert.equal(kv.values.size, 0)
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: '2026-11-28T04:20:00.000Z' }), true)
  assert.deepEqual(newestSnapshot(kv), { prefix: PREFIX, backup_at: Date.parse('2026-11-28T04:20:00.000Z') })
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: '2026-11-28T04:20:00.000Z' }), false)
  assert.ok(kv.values.has(NEWEST_KEY))
})

const NOW = Date.parse('2026-11-29T12:00:00.000Z')
const iso = offset => new Date(NOW + offset).toISOString()
const HOUR = 3_600_000
const env = { MAINTENANCE_MODE: 'false', FORCE_SEND_PAUSED: 'false', INGEST_DAILY_MESSAGE_LIMIT: '300', INGEST_DAILY_BYTE_LIMIT: '268435456', PUBLIC_HOST: 'mail.example.org' }
const coordinator = { jobs_pending: 0, jobs_failed: 0, backup_active: false, capacity: { used_bytes: 1000, limit_bytes: 5 * 1024 ** 3 },
  ingest_today: { messages: 4, bytes: 4096 }, guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] } }
const snapshot = { logical_bytes: 900, logical_limit_bytes: 5 * 1024 ** 3, last_backup_at: iso(-HOUR), created_at: iso(-100 * HOUR),
  oldest_pending_at: null, parse_failed: 0, delivery_failed: 0, policy_error: 0, current_blocked: 0, current_auto_recheck: 0, current_paused: 0,
  blocked_waiting: 0, blocked_permanent_waiting: 0, paused_waiting: 0, send_paused: 0, forwarding: 1 }
const status = (copy) => {
  const value = buildStatus({ time: NOW, env, coordinator: { ...coordinator, ...(copy === undefined ? {} : { second_copy: copy }) }, snapshot, active: [] })
  fromWire(ops.OpsStatusSchema, value, { strict: true })
  return value
}
const secondCopy = value => ({
  counters: Object.fromEntries(Object.entries(value.counters).filter(([name]) => name.startsWith('second_copy'))),
  signals: value.signals.filter(signal => signal.code.startsWith('second_copy')).map(signal => [signal.severity, signal.code, signal.metrics]),
})

test('Ops: the counters once a copy completed, second_copy_failed with its code, second_copy_stale after 36 hours', () => {
  const kv = new MemoryKv()
  assert.deepEqual(secondCopyFacts({ BACKUP_STORE: {} }, kv).status, 'not_configured')
  // Without the binding, or before the coordinator answers the facts, nothing is reported.
  assert.deepEqual(secondCopy(status(undefined)), { counters: {}, signals: [] })
  assert.deepEqual(secondCopy(status(secondCopyFacts({}, kv))), { counters: {}, signals: [] })
  const copied = { status: 'ok', copied_at: NOW - HOUR, backup_at: NOW - 2 * HOUR, code: null, since: NOW - 100 * HOUR }
  assert.deepEqual(secondCopy(status(copied)), { counters: { second_copy_at_ms: NOW - HOUR, second_copy_backup_at_ms: NOW - 2 * HOUR }, signals: [] })
  assert.equal(status(copied).health, 'ok')
  assert.deepEqual(secondCopy(status({ ...copied, status: 'failed', code: 'storage_error' })).signals, [['warning', 'second_copy_failed', { storage_error: 1 }]])
  const old = { ...copied, backup_at: NOW - SECOND_COPY_STALE_MS - 1000 }
  assert.deepEqual(secondCopy(status(old)).signals, [['warning', 'second_copy_stale', { age_seconds: SECOND_COPY_STALE_MS / 1000 + 1, has_copy: 1 }]])
  assert.equal(status(old).health, 'degraded')
  const none = { status: 'waiting', copied_at: null, backup_at: null, code: null, since: NOW - SECOND_COPY_STALE_MS - 1 }
  assert.deepEqual(secondCopy(status(none)), { counters: {}, signals: [['warning', 'second_copy_stale', { has_copy: 0 }]] })
  assert.equal(SECOND_COPY_STALE_MS, 36 * HOUR, 'backup_stale\'s own bound (alerts.ts)')
})
