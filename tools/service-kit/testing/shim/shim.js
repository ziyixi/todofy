/**
 * What a Worker under test runs inside: its unmodified production bundle, whose clock, timers and bindings go through
 * here. ../src/worker.ts generates the entry module that imports this file first and then wraps each export of the
 * bundle. Every call of a wrapped binding asks the test what happens to it (the binding __SERVICE_TEST_CALLS, a function
 * in the test's process) and waits for the answer as it would wait for the platform: an answer that never comes is a
 * binding that hangs.
 */
import { DurableObject, env as moduleEnv, WorkerEntrypoint } from 'cloudflare:workers';

/** `{kinds: {BINDING: 'd1' | 'r2' | 'kv' | 'service'}, objects: {CLASS: BINDING}, timeScale, clockOffsetMs}`. */
const setup = moduleEnv.__SERVICE_TEST;
const { scheduler } = globalThis;

// ---- time ------------------------------------------------------------------------------------------------------------

const RealDate = Date;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realWait = scheduler.wait.bind(scheduler);
let offset = setup.clockOffsetMs;
const now = () => RealDate.now() + offset;
/** Of a wait only what is above this gets shorter: a busy machine misses 0.3 s for an answer that did come. */
const KEPT_MS = 1000;
/** How soon a limit that had to wait for a call looks again. */
const AGAIN_MS = 50;
const scaled = (ms = 0) => (ms <= KEPT_MS ? ms : KEPT_MS + (ms - KEPT_MS) * setup.timeScale);
/** The shortened timers that still run: the service's id of each, and the timer behind it now. */
const timers = new Map();

/**
 * A timer that ends early, but not while a call is under way that the test means to answer: a busy machine is slow, and
 * only a dependency that is silent on purpose may use up a shortened limit. It never waits longer than it was set for.
 */
function shortened(callback, ms, args) {
  const end = RealDate.now() + ms;
  const due = async () => {
    const early = RealDate.now() < end && (await answering());
    if (!timers.has(id)) return; // Cleared while it asked.
    if (early) {
      timers.set(id, realSetTimeout(due, Math.min(AGAIN_MS, Math.max(end - RealDate.now(), 0))));
      return;
    }
    timers.delete(id);
    callback(...args);
  };
  const id = realSetTimeout(due, scaled(ms));
  timers.set(id, id);
  return id;
}

globalThis.Date = class Date extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(now());
    else super(...args);
  }
  static now() {
    return now();
  }
};
globalThis.setTimeout = (callback, ms, ...args) =>
  scaled(ms) === (ms ?? 0) ? realSetTimeout(callback, ms, ...args) : shortened(callback, ms, args);
globalThis.clearTimeout = (id) => {
  realClearTimeout(timers.get(id) ?? id);
  timers.delete(id);
};
AbortSignal.timeout = (ms) => {
  const controller = new AbortController();
  const late = () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  globalThis.setTimeout(late, ms);
  return controller.signal;
};
scheduler.wait = (ms, options) => realWait(scaled(ms), options);

/** The Durable Objects now in memory, `class/id`: their Alarms follow the test's clock. */
const objects = new Set();

function followClock(storage) {
  const setAlarm = storage.setAlarm.bind(storage);
  const getAlarm = storage.getAlarm.bind(storage);
  storage.setAlarm = (at, options) => setAlarm(Number(at) - offset, options);
  storage.getAlarm = async (options) => {
    const at = await getAlarm(options);
    return at === null ? null : at + offset;
  };
}

// ---- bindings --------------------------------------------------------------------------------------------------------

const plain = (value) => {
  if (value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value)) return true;
  if (Array.isArray(value)) return value.every(plain);
  return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(plain);
};
/** An argument as the test sees it: plain data as it is, anything else by its class and size. */
const seen = (value) =>
  plain(value) ? value : { class: value?.constructor?.name ?? typeof value, size: value?.byteLength ?? value?.size };

/** The test's process: a function there behind a binding, or the relay of a Worker that workerd serves by itself. */
export const test = moduleEnv.__SERVICE_TEST_CALLS ?? {
  fetch: (url, init) => {
    const relay = moduleEnv.__SERVICE_TEST_RELAY;
    return relay.get(relay.idFromName('test')).fetch(url, init);
  },
};

async function ask(call, signal) {
  const answer = await test.fetch('http://test/call', { method: 'POST', body: JSON.stringify(call), signal });
  return answer.json();
}

/** The calls the service waits for, by the id the test knows them by. */
const underWay = new Set();
/** Carries the id of a call over HTTP to the fake that answers it (../src/http-fake.ts). */
export const CALL_ID = 'service-test-call';

export async function calling(id, call) {
  underWay.add(id);
  try {
    return await call();
  } finally {
    underWay.delete(id);
  }
}

/** Whether one of them will be answered: the test does not hold it on purpose. */
async function answering() {
  if (underWay.size === 0) return false;
  return !(await ask({ waiting: [...underWay] })).value;
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const id = crypto.randomUUID();
  const request = new Request(input, init);
  return calling(id, () => realFetch(new Request(request, { headers: [...request.headers, [CALL_ID, id]] })));
};

/** Lets the test decide about one call: carry it out (`real`), or answer or fail in its place. */
function gate(about, real, signal) {
  const call = { ...about, id: crypto.randomUUID() };
  return calling(call.id, () => decided(call, real, signal));
}

/** A body that comes a byte at a time and then goes on with line breaks for good, until the service is done with it. */
function trickling(bytes, everyMs, signal, abandoned) {
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      await realWait(everyMs);
      if (signal?.aborted) {
        // The test first: a Worker that has answered its caller makes no more calls.
        await abandoned();
        controller.error(signal.reason);
        return;
      }
      controller.enqueue(at < bytes.length ? bytes.slice(at, at + 1) : Uint8Array.of(10));
      at += 1;
    },
    cancel: abandoned,
  });
}

async function decided(call, real, signal) {
  // The service gave up on the call: the test hears after how long.
  const abandoned = () => ask({ ...call, abandoned: true });
  const decision = await ask(call, signal).catch(async (error) => {
    if (signal?.aborted) await abandoned();
    throw error;
  });
  switch (decision.do) {
    case 'real': {
      const value = await real();
      // The test ends the process on hearing this, or never answers: the service does not see the value.
      if (decision.then !== undefined) await ask({ ...call, then: decision.then });
      if (decision.fail !== undefined) throw new Error(decision.fail);
      return value;
    }
    case 'reply':
      return decision.value;
    case 'http': {
      const { body, trickleMs } = decision;
      const bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
      const whole = trickleMs === undefined;
      return new Response(whole ? bytes : trickling(bytes, trickleMs, signal, abandoned), decision);
    }
    case 'fail':
      throw new Error(decision.message);
    default:
      throw new Error(`the test answered ${JSON.stringify(decision)}`);
  }
}

const through = (target, wrap) =>
  new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (typeof value !== 'function') return value;
      return wrap(name, (...args) => object[name](...args)) ?? value.bind(object);
    },
  });

function statement(binding, native, sql, params = []) {
  const bind = native.bind.bind(native);
  native.bind = (...values) => statement(binding, bind(...values), sql, values);
  for (const method of ['first', 'all', 'run', 'raw']) {
    const real = native[method].bind(native);
    native[method] = (...args) => gate({ binding, method, sql, params: params.map(seen) }, () => real(...args));
  }
  native.sqlUnderTest = sql;
  return native;
}

const WRAPPERS = {
  d1: (binding, database) =>
    through(database, (method, real) => {
      if (method === 'prepare') return (sql) => statement(binding, real(sql), sql);
      if (method === 'withSession') return (...args) => WRAPPERS.d1(binding, real(...args));
      if (method === 'batch')
        return (statements) => {
          const sql = statements.map((item) => item.sqlUnderTest).join(';\n');
          return gate({ binding, method, sql, params: [] }, () => real(statements));
        };
      if (method === 'exec') return (sql) => gate({ binding, method, sql, params: [] }, () => real(sql));
      return undefined;
    }),
  r2: (binding, bucket) =>
    through(bucket, (method, real) => (...args) => {
      const key = typeof args[0] === 'string' ? args[0] : undefined;
      return gate({ binding, method, key, args: args.map(seen) }, () => real(...args));
    }),
  kv: (binding, namespace) =>
    through(namespace, (method, real) => (...args) => {
      const key = typeof args[0] === 'string' ? args[0] : undefined;
      return gate({ binding, method, key, args: args.map(seen) }, () => real(...args));
    }),
  service: (binding, target) =>
    new Proxy(target, {
      get(_object, method) {
        if (typeof method !== 'string' || method === 'then') return undefined;
        if (method !== 'fetch')
          return (...args) => gate({ binding, method, args: args.map(seen) }, () => target[method](...args));
        return async (input, init) => {
          const request = new Request(input, init);
          const body = await request.clone().arrayBuffer();
          const http = {
            method: request.method,
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: btoa(Array.from(new Uint8Array(body), (byte) => String.fromCharCode(byte)).join('')),
          };
          return gate({ binding, method, http, args: [] }, () => target.fetch(request), request.signal);
        };
      },
    }),
};

const wrapped = new WeakMap();

/** The Worker's env with every binding the test may fail wrapped; the same object for the same env. */
function wrapEnv(env) {
  const known = wrapped.get(env);
  if (known !== undefined) return known;
  const result = { ...env };
  for (const [binding, kind] of Object.entries(setup.kinds)) {
    // Without Cloudflare there is no other Worker: a binding to one is only its mock.
    const target = env[binding] ?? (kind === 'service' ? {} : undefined);
    if (target !== undefined) result[binding] = WRAPPERS[kind](binding, target);
  }
  if (setup.page !== undefined)
    result[setup.page.binding] = {
      fetch: () => Promise.resolve(new Response(setup.page.html, { headers: { 'content-type': 'text/html' } })),
    };
  delete result.__SERVICE_TEST;
  delete result.__SERVICE_TEST_CALLS;
  delete result.__SERVICE_TEST_RELAY;
  wrapped.set(env, result);
  return result;
}

// ---- mail ------------------------------------------------------------------------------------------------------------

/** The Worker's `email` handler: Cloudflare calls it for a mail to an address routed to the Worker. */
let receive;

/** The header block of a mail, its folded lines joined. */
function mailHeaders(text) {
  const block = text.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ');
  const lines = block.split(/\r?\n/).map((line) => /^([!-9;-~]+):[ \t]*(.*)$/.exec(line));
  return new Headers(lines.filter((line) => line !== null).map(([, name, value]) => [name, value]));
}

// ---- exports ---------------------------------------------------------------------------------------------------------

/** A request from a caller whose binding carries `props`; the test names them in a header. */
function fetchAs(request) {
  const headers = new Headers(request.headers);
  const props = headers.get('service-test-props');
  if (props !== null) Object.defineProperty(this.ctx, 'props', { value: JSON.parse(props) });
  for (const name of ['service-test-entrypoint', 'service-test-props']) headers.delete(name);
  const inherited = Object.getPrototypeOf(Object.getPrototypeOf(this)).fetch;
  return inherited.call(this, new Request(request, { headers }));
}

/** One export of the bundle: a Durable Object, an entrypoint class, or the default object of handlers. */
export function wrap(service) {
  if (typeof service !== 'function') {
    if (typeof service !== 'object') return service;
    const handlers = Object.entries(service).filter(([, handler]) => typeof handler === 'function');
    const running = Object.fromEntries(
      handlers.map(([name, handler]) => [name, (input, env, ctx) => handler.call(service, input, wrapEnv(env), ctx)]),
    );
    receive = running.email ?? receive;
    return running;
  }
  if (service.prototype instanceof DurableObject)
    return class extends service {
      constructor(ctx, env) {
        followClock(ctx.storage);
        super(ctx, wrapEnv(env));
        objects.add(`${service.name}/${ctx.id.toString()}`);
      }
      /** The Alarm's time, or its new one. */
      async serviceTestAlarm(at) {
        if (at !== undefined) await this.ctx.storage.setAlarm(at);
        return this.ctx.storage.getAlarm();
      }
      /** From now on the platform says that its database holds `bytes`: no test can fill one to its limit. */
      serviceTestDatabaseSize(bytes) {
        Object.defineProperty(this.ctx.storage.sql, 'databaseSize', { value: bytes, configurable: true });
      }
    };
  if (service.prototype instanceof WorkerEntrypoint) {
    const Entrypoint = class extends service {
      constructor(ctx, env) {
        super(ctx, wrapEnv(env));
      }
    };
    if (typeof service.prototype.fetch === 'function') Entrypoint.prototype.fetch = fetchAs;
    return Entrypoint;
  }
  return service;
}

/** The test's own way in. */
export class ServiceTestControl extends WorkerEntrypoint {
  /** Hands the Worker one mail as Email Routing does; answers why the Worker refused it for good, or null. */
  async receiveMail({ from, to, raw }) {
    const text = atob(raw);
    const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
    let refusal = null;
    const setReject = (reason) => {
      refusal = reason;
    };
    const mail = { from, to, headers: mailHeaders(text), raw: new Blob([bytes]).stream(), rawSize: bytes.length };
    await receive({ ...mail, setReject }, this.env, this.ctx);
    return refusal;
  }

  /**
   * Moves the clock; an Alarm that has come due by it fires at once. Each object moves its own: only it may. `known` are
   * the objects an earlier move answered: after a restart one that nobody calls has its Alarm all the same.
   */
  async moveClock(offsetMs, known) {
    const all = [...new Set([...known, ...objects])];
    const stubs = all.map((name) => {
      const [className, id] = name.split('/');
      const namespace = this.env[setup.objects[className]];
      return namespace.get(namespace.idFromString(id));
    });
    const alarms = await Promise.all(stubs.map((stub) => stub.serviceTestAlarm()));
    offset = offsetMs;
    await Promise.all(stubs.map((stub, index) => alarms[index] !== null && stub.serviceTestAlarm(alarms[index])));
    return all;
  }
}
