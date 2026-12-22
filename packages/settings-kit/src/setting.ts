/** One setting as the service holds it: the version in force, and why the newest one is not it. */

/** A published version of a setting. */
export interface Published {
  readonly body: string;
  /** The commit it was published from; empty for the value a new database starts with. */
  readonly revision: string;
  readonly publishedMs: number;
}

/** Where a service that starts again finds the last version it accepted: its own table (table.ts) or object storage. */
export interface Kept {
  get(): Published | undefined | Promise<Published | undefined>;
  put(version: Published): void | Promise<void>;
}

/** What `parse` throws to name why it refuses a version, as a code of the service; any other error is `invalid`. */
export class SettingRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export interface SettingOptions<Value> {
  /** The setting's id: `budget`. */
  readonly id: string;
  /** The value of a published text; throws for one the service does not take. */
  readonly parse: (body: string) => Value | Promise<Value>;
  /** The newest published version, or null when there is none. */
  readonly read: () => Promise<Published | null>;
  /** How long a value is used before the published version is read again. */
  readonly ttlMs: number;
  readonly kept: Kept;
}

interface Active<Value> {
  readonly version: Published;
  readonly value: Value;
}

interface Refusal {
  readonly version: Published;
  readonly reason: string;
  readonly sinceMs: number;
}

export class PushedSetting<Value> {
  readonly id: string;
  readonly #options: SettingOptions<Value>;
  #active: Active<Value> | null = null;
  #refusal: Refusal | null = null;
  /** When the published version was last asked for; null while every call asks. */
  #askedMs: number | null = null;
  #checkedMs: number | null = null;

  constructor(options: SettingOptions<Value>) {
    this.id = options.id;
    this.#options = options;
  }

  /** The value in force at `now`, null when the service never accepted one. */
  async current(now = Date.now()): Promise<Value | null> {
    if (this.#askedMs !== null && now - this.#askedMs < this.#options.ttlMs) return this.#active?.value ?? null;
    // While one call asks, the others go on with the value in force. Without one each asks for itself: a request may
    // not wait for another's read.
    if (this.#active) this.#askedMs = now;
    const newest = await this.#newest(now);
    if (newest && newest.body !== this.#active?.version.body) await this.#take(newest, now);
    else if (newest) this.#refusal = null;
    this.#active ??= await this.#last();
    // Without a value the service may do nothing: a read that failed is tried again at the next call.
    if (this.#active || this.#checkedMs === now) this.#askedMs = now;
    return this.#active?.value ?? null;
  }

  /** The version in force. */
  get active(): Published | null {
    return this.#active?.version ?? null;
  }

  /** The newest version, when the service did not take it, and since when. */
  get refusal(): Refusal | null {
    return this.#refusal;
  }

  /** When what is published was last read. */
  get checkedMs(): number | null {
    return this.#checkedMs;
  }

  async #newest(now: number): Promise<Published | null> {
    try {
      const newest = await this.#options.read();
      this.#checkedMs = now;
      return newest;
    } catch {
      return null;
    }
  }

  async #take(version: Published, now: number): Promise<void> {
    if (version.body === this.#refusal?.version.body) return;
    try {
      this.#active = { version, value: await this.#options.parse(version.body) };
      this.#refusal = null;
    } catch (error) {
      const reason = error instanceof SettingRefused ? error.reason : 'invalid';
      this.#refusal = { version, reason, sinceMs: now };
      this.#log('setting_refused', { reason, revision: version.revision });
      return;
    }
    try {
      await this.#options.kept.put(version);
    } catch {
      this.#log('setting_not_kept', { revision: version.revision });
    }
  }

  #log(event: string, fields: Record<string, string>): void {
    console.warn(JSON.stringify({ event, setting: this.id, ...fields }));
  }

  /** The last version accepted before this start, unless it cannot be read or this release refuses it. */
  async #last(): Promise<Active<Value> | null> {
    try {
      const version = await this.#options.kept.get();
      return version ? { version, value: await this.#options.parse(version.body) } : null;
    } catch {
      return null;
    }
  }
}
