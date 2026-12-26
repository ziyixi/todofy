// Home's Worker with a probe of HomeState for the workerd suite (test/runtime/harness.ts, option `queueProbe`): the same
// Worker, routes and object, whose wall-clock Alarm stays off. The tests record ledger rows as the guardrails do
// (src/guardrails/ledger.ts), run one Alarm at a pinned instant (HomeState.runAlarm: src/op-queue.ts), pin the instant
// of the ops agent's calls and read the object's tables. Nothing here is in the release bundle.
import worker, { HomeApi, HomeState, OpsAgentApi, OpsReportApi } from '../../src/index.ts';
import { Ledger } from '../../src/guardrails/ledger.ts';
import { observedAfter } from '../../src/guardrails/verify.ts';
import { ItemStore } from '../../src/items/store.ts';
import { NO_DRIFT } from '../../src/drift.ts';
import { REGISTRY } from '../../src/registry.ts';

export { HomeApi, OpsAgentApi, OpsReportApi };
export default worker;

export class HomeQueueProbe extends HomeState {
  /** The instant of the ops agent's calls (probeClock); null: the wall clock, as the entrypoints leave it. */
  #clock = null;

  /** The wall clock never runs an Alarm here: the tests run it at their own instants (probeAlarm). */
  async alarm() {}

  /** Pins the instant of OpsAgentApi's calls and OpsReportApi's reports from now on. */
  probeClock(at) {
    this.#clock = at;
  }

  opsCall(role, method, input) {
    return super.opsCall(role, method, input, this.#clock);
  }

  opsReport(app, input) {
    return super.opsReport(app, input, this.#clock);
  }

  #rows(query, ...bindings) {
    return this.ctx.storage.sql.exec(query, ...bindings).toArray();
  }

  /** Records ledger rows as the guardrails do. */
  probeRecord(rows) {
    const ledger = new Ledger(this.ctx.storage.sql, (query, ...bindings) => this.#rows(query, ...bindings), REGISTRY);
    for (const row of rows) ledger.record(row);
  }

  /** A new item of the inbox (`fields` as ItemStore.create takes them). */
  probeItem(fields, now) {
    return new ItemStore(
      this.ctx.storage,
      (query, ...bindings) => this.#rows(query, ...bindings),
      () => null,
    ).create(fields, now);
  }

  /** One Alarm at `now`, through the object's serialized chain. */
  probeAlarm(now) {
    return this.runAlarm(now);
  }

  probeRefresh(at) {
    return this.refreshScope('home', at);
  }

  // Observe the status supplied to the settings pass, just as a real tick would.
  async probeTick(at, fail = false) {
    const read = this.readRefused.bind(this);
    const poll = this.pollUsage.bind(this);
    let status = 'not_called';
    this.readRefused = (now, statuses) => {
      status = statuses['mail-hero']?.app ?? null;
      return read(now, statuses);
    };
    if (fail) this.pollUsage = () => Promise.reject(new Error('synthetic interruption'));
    try {
      const { ran } = await this.tick(at);
      return { ran, status };
    } finally {
      this.pollUsage = poll;
      this.readRefused = read;
    }
  }

  async probeInterruptedDrift(at) {
    this.putDoc('drift', { ...NO_DRIFT, continue_at: at }, at);
    const run = this.runDrift.bind(this);
    this.runDrift = () => Promise.reject(new Error('synthetic drift failure'));
    try {
      await this.continueDrift(at);
    } finally {
      this.runDrift = run;
    }
  }

  async probeRetiredAlarm(at) {
    await this.ctx.storage.setAlarm(at);
    const run = this.runAlarm.bind(this);
    this.runAlarm = () => Promise.reject(new Error('unexpected work on a retired object'));
    try {
      await super.alarm();
      return await this.ctx.storage.getAlarm();
    } finally {
      this.runAlarm = run;
    }
  }

  /** When the object's Alarm is armed, or null. */
  probeArmed() {
    return this.ctx.storage.getAlarm();
  }

  /** The rows of a read of the object's tables. */
  probeSelect(query, ...bindings) {
    return this.#rows(query, ...bindings);
  }

  /** A `state` document, parsed, or null. */
  probeDoc(key) {
    const row = this.#rows('SELECT doc FROM state WHERE key = ?', key)[0];
    return row === undefined ? null : JSON.parse(row.doc);
  }

  /** Whether Home read condition `code` of `source` again after `at` (src/guardrails/verify.ts), on the object's documents. */
  probeObserved(source, code, at) {
    return observedAfter({ doc: (key) => this.probeDoc(key), putDoc: () => {} }, REGISTRY, source, code, at);
  }

  /** Writes a key of the object's KV (a restore's state, say). */
  probeKv(key, value) {
    if (value === null) this.ctx.storage.kv.delete(key);
    else this.ctx.storage.kv.put(key, value);
  }
}
