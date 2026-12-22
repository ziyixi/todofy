// This Worker's bindings as its code gets them: every call within a time limit, and a failed call told apart from a bug
// (proto/README.md, HTTP APIs: only a failed dependency is UNAVAILABLE, which a client may repeat; anything else
// unexpected is INTERNAL).
//
// withDependencies(env) answers an env whose D1 database (DB), R2 buckets (MAIL_STORE, BACKUP_STORE) and coordinator
// namespace (COORDINATOR) reject with DependencyError, carrying the binding's name only, when the underlying call
// rejects or does not answer in time. The limit matters most in the coordinator: its one Alarm does all of the work, so
// a call that never answers would hold every mail until the platform ends the Alarm. The provider's error is dropped,
// never logged or answered: it can hold SQL, keys or URLs. Storage's errors (BACKUP_COPIES) stay as they are, since
// their codes are the copy's status. A D1 statement made by the wrapped database works in its batch as one made by the
// real one; everything else of the env is the same object.
import { limited, within } from '@ziyixi/worker-kit/dependency';
import type { Env } from './types.ts';

/** D1 ends a query itself after 30 s; a mail or an attachment is at most 25 MiB; Storage's is app.toml's. */
const LIMIT_MS = { DB: 30_000, MAIL_STORE: 60_000, BACKUP_STORE: 60_000, COORDINATOR: 60_000, BACKUP_COPIES: 120_000 };
type Binding = keyof typeof LIMIT_MS;

/** A call to a binding (D1, R2, a Durable Object) failed: UNAVAILABLE, which the client may repeat. */
export class DependencyError extends Error {
  readonly binding: Binding;
  constructor(binding: Binding) {
    super('dependency_failed');
    this.name = 'DependencyError';
    this.binding = binding;
  }
}

async function settled<T>(binding: Binding, run: () => Promise<T>): Promise<T> {
  try {
    return await within(binding, LIMIT_MS[binding], run());
  } catch (error) {
    throw error instanceof DependencyError ? error : new DependencyError(binding);
  }
}

/** The real statement behind each wrapped one, for batch(). */
const realStatements = new WeakMap<object, D1PreparedStatement>();

/** `make()`, with a synchronous throw (a database that refuses a statement at once) as DependencyError too. */
function made<T>(binding: Binding, make: () => T): T {
  try {
    return make();
  } catch {
    throw new DependencyError(binding);
  }
}

function statement(real: D1PreparedStatement): D1PreparedStatement {
  const wrapped = {
    // A bind that throws is a bug (a value D1 cannot take), not a failed dependency.
    bind: (...values: unknown[]) => statement(real.bind(...values)),
    first: (column?: string) => settled('DB', () => (column === undefined ? real.first() : real.first(column))),
    all: () => settled('DB', () => real.all()),
    run: () => settled('DB', () => real.run()),
    raw: (options?: { columnNames?: boolean }) => settled('DB', () => real.raw(options as never)),
  };
  realStatements.set(wrapped, real);
  return wrapped as unknown as D1PreparedStatement;
}

function database(real: D1Database): D1Database {
  return {
    prepare: (sql: string) => statement(made('DB', () => real.prepare(sql))),
    batch: (statements: D1PreparedStatement[]) =>
      settled('DB', () => real.batch(statements.map((item) => realStatements.get(item) ?? item))),
    exec: (sql: string) => settled('DB', () => real.exec(sql)),
    withSession: () => {
      throw new TypeError('withSession is not used by Mail Hero');
    },
  } as unknown as D1Database;
}

/** An R2 object body whose reads reject with DependencyError too (a stream that breaks, an object that is not JSON). */
function objectBody<T extends R2ObjectBody | null>(binding: Binding, object: T): T {
  if (object === null || !('body' in object)) return object;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a Proxy keeps the real object's prototype
  return new Proxy(object, {
    get(target, key) {
      if (key === 'text' || key === 'json' || key === 'arrayBuffer' || key === 'blob') {
        return () => settled(binding, () => (target[key] as () => Promise<unknown>).call(target));
      }
      // The native object itself as `this`: workerd's getters refuse a proxy.
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function bucket(binding: Binding, real: R2Bucket): R2Bucket {
  return {
    get: (key: string, options?: R2GetOptions) =>
      settled(binding, async () => objectBody(binding, await real.get(key, options))),
    head: (key: string) => settled(binding, () => real.head(key)),
    put: (key: string, value: never, options?: R2PutOptions) => settled(binding, () => real.put(key, value, options)),
    delete: (keys: string | string[]) => settled(binding, () => real.delete(keys)),
    list: (options?: R2ListOptions) => settled(binding, () => real.list(options)),
    // The backup API's parts are as large as their sender makes them: only that request waits for one.
    createMultipartUpload: (key: string, options?: R2MultipartOptions) =>
      settled(binding, () => real.createMultipartUpload(key, options)),
    resumeMultipartUpload: (key: string, uploadID: string) => real.resumeMultipartUpload(key, uploadID),
  };
}

function namespace(real: DurableObjectNamespace): DurableObjectNamespace {
  return {
    idFromName: (name: string) => real.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = real.get(id);
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => settled('COORDINATOR', () => stub.fetch(input, init)),
      };
    },
  } as unknown as DurableObjectNamespace;
}

/** `env` with its bindings wrapped (see above); an unbound one stays unbound. */
export function withDependencies(env: Env): Env {
  return {
    ...env,
    DB: database(env.DB),
    MAIL_STORE: bucket('MAIL_STORE', env.MAIL_STORE),
    ...(env.BACKUP_STORE ? { BACKUP_STORE: bucket('BACKUP_STORE', env.BACKUP_STORE) } : {}),
    ...(env.BACKUP_COPIES
      ? { BACKUP_COPIES: limited('BACKUP_COPIES', env.BACKUP_COPIES, LIMIT_MS.BACKUP_COPIES) }
      : {}),
    COORDINATOR: namespace(env.COORDINATOR),
  };
}
