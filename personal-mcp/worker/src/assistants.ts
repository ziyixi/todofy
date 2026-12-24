/**
 * Which assistant is at the other end, and which one is in charge (docs/assistant-switch.md). The owner's personal
 * assistant can be any product that speaks MCP, and changing it must need no new code: so nothing here depends on one.
 *
 * - An assistant is a short code for its vendor (`assistantOf`), read from the name the client gives itself in each
 *   request (`_meta`'s `io.modelcontextprotocol/clientInfo`), never from an argument: a prompt copied from the last
 *   assistant would carry the last one's name along. It is what the client says, so it only divides the work; Access
 *   alone decides who may connect. A client that gives no name is null, and null is never held back; where a name is
 *   needed it is UNNAMED.
 * - `seen` keeps which clients reached which connection, so a check can say what a new assistant has not connected yet.
 * - A scheduled task is one assistant's (schedules.ts). Another one's run of it is told to stop (`holdsBack`), so a switch
 *   leaves nothing running twice even while the old assistant's tasks are still on. A task that is nobody's yet holds
 *   nobody back.
 * - The assistant in charge is the one that took over last (`takeOver`); only it may report a list of tasks (`mayRun`).
 */
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { ConnectionRole } from './connections.ts';
import { listShort } from './listing.ts';

export type AssistantStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
const HOUR_MS = 60 * 60_000;
/** A client's last call is written again only once it is this much newer. */
export const SEEN_STEP_MS = HOUR_MS;
/** Clients kept, the ones seen last. */
export const CLIENTS_MAX = 40;

/** The vendors whose names are known, by what their clients' names contain. */
const VENDORS: readonly (readonly [string, RegExp])[] = [
  ['claude', /claude|anthropic|duet/],
  ['chatgpt', /openai|chatgpt|codex/],
  ['gemini', /gemini|google/],
];
const KNOWN: ReadonlySet<string> = new Set(VENDORS.map(([code]) => code));
/** The assistant whose client gives no name, where one is needed: it can be told from every one that does. */
export const UNNAMED = 'unnamed';

export interface Client {
  readonly name: string;
  readonly version: string;
}
export interface SeenClient {
  assistant: string;
  connection: ConnectionRole;
  client: string;
  version: string;
  first_seen: string;
  last_seen: string;
}
export interface Term {
  assistant: string;
  since: string;
}

type ClientRow = {
  connection: ConnectionRole;
  client: string;
  assistant: string;
  version: string;
  first_seen: number;
  last_seen: number;
};
type TermRow = { assistant: string; since: number; until: number | null };

const iso = (ms: number): string => new Date(ms).toISOString();

/** The short code of the assistant whose client calls itself `name`: its vendor's, else the name as a slug, or null. */
export function assistantOfName(name: string | undefined): string | null {
  const plain = (name ?? '').toLowerCase();
  const vendor = VENDORS.find(([, pattern]) => pattern.test(plain))?.[0];
  if (vendor !== undefined) return vendor;
  const slug = plain
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  return slug === '' ? null : slug;
}

/** A client as the request's envelope names it; null when it names none. */
export function clientIn(envelope: unknown): Client | null {
  if (typeof envelope !== 'object' || envelope === null) return null;
  const info: unknown = (envelope as Record<string, unknown>)[CLIENT_INFO];
  if (typeof info !== 'object' || info === null) return null;
  const { name, version } = info as Record<string, unknown>;
  if (typeof name !== 'string' || name.trim() === '') return null;
  return { name: name.trim().slice(0, 80), version: typeof version === 'string' ? version.slice(0, 40) : '' };
}

/** The assistant that makes this tool call, or null when its client gives no name. */
export function assistantOf(ctx: Pick<ServerContext, 'mcpReq'>): string | null {
  return assistantOfName(clientIn(ctx.mcpReq.envelope)?.name);
}

/** The client a request's body names, read from a copy; null when there is none or the body is no JSON. */
export async function clientOf(request: { readonly method: string; json(): Promise<unknown> }): Promise<Client | null> {
  if (request.method !== 'POST') return null;
  try {
    const body = (await request.json()) as { params?: { _meta?: unknown } | null } | null;
    return clientIn(body?.params?._meta);
  } catch {
    return null;
  }
}

/** How many days back `calls` looks. */
export const CALLS_DAYS = 90;

export type ToolCalls = {
  connection: ConnectionRole;
  tool: string;
  calls: number;
  last_day: string;
};

export class AssistantStore {
  private readonly storage: AssistantStorage;

  constructor(storage: AssistantStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS assistant_clients (
        connection TEXT NOT NULL,
        client TEXT NOT NULL,
        assistant TEXT NOT NULL,
        version TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        PRIMARY KEY (connection, client)
      );
      CREATE TABLE IF NOT EXISTS assistant_tool_counts (
        day TEXT NOT NULL,
        connection TEXT NOT NULL,
        tool TEXT NOT NULL,
        calls INTEGER NOT NULL,
        PRIMARY KEY(day, connection, tool)
      );
      CREATE TABLE IF NOT EXISTS assistant_terms (
        assistant TEXT NOT NULL,
        since INTEGER NOT NULL,
        until INTEGER
      );
    `);
  }

  /** Counts the calls that the tools of `server` accepted, by day, and lists the tools in few words (listing.ts). */
  observe(server: McpServer, connection: ConnectionRole): McpServer {
    listShort(server);
    server.server.use('tools/call', async (request, ctx, next) => {
      const result = await next(request, ctx);
      const name = request.params?.['name'];
      if (typeof name === 'string' && !result['isError']) {
        // A failed count must not lose an already completed write's reply.
        try {
          this.storage.sql.exec(
            `INSERT INTO assistant_tool_counts(day, connection, tool, calls) VALUES (?, ?, ?, 1)
             ON CONFLICT(day, connection, tool) DO UPDATE SET calls=calls+1`,
            iso(Date.now()).slice(0, 10),
            connection,
            name,
          );
        } catch {
          console.warn('assistant_tool_count_unavailable');
        }
      }
      return result;
    });
    return server;
  }

  /**
   * How often each tool was called over the last CALLS_DAYS days, or since the counting began (a restore starts it anew),
   * the most called first. A tool not in it was not called since then.
   */
  calls(now: number): { since: string; tools: ToolCalls[] } {
    const day = (at: number) => iso(at).slice(0, 10);
    const first = this.storage.sql
      .exec<{ day: string | null }>('SELECT min(day) AS day FROM assistant_tool_counts')
      .toArray()[0]?.day;
    const [oldest, counted] = [day(now - CALLS_DAYS * 24 * HOUR_MS), first ?? day(now)];
    const since = counted > oldest ? counted : oldest;
    const tools = this.storage.sql
      .exec<ToolCalls>(
        `SELECT connection, tool, sum(calls) AS calls, max(day) AS last_day FROM assistant_tool_counts WHERE day>=?
         GROUP BY connection, tool ORDER BY calls DESC, connection, tool`,
        since,
      )
      .toArray();
    return { since, tools };
  }

  /** Notes that `client` reached `connection`; at most one write an hour for the same client and version. */
  seen(connection: ConnectionRole, client: Client | null, now: number): void {
    const assistant = assistantOfName(client?.name);
    if (client === null || assistant === null) return;
    const { sql } = this.storage;
    const before = sql
      .exec<ClientRow>('SELECT * FROM assistant_clients WHERE connection=? AND client=?', connection, client.name)
      .toArray()[0];
    if (before !== undefined && before.version === client.version && now - before.last_seen < SEEN_STEP_MS) return;
    sql.exec(
      `INSERT INTO assistant_clients (connection, client, assistant, version, first_seen, last_seen) VALUES (?,?,?,?,?,?)
       ON CONFLICT (connection, client) DO UPDATE SET
         assistant=excluded.assistant, version=excluded.version, last_seen=excluded.last_seen`,
      connection,
      client.name,
      assistant,
      client.version,
      now,
      now,
    );
    if (before === undefined)
      sql.exec(
        `DELETE FROM assistant_clients WHERE rowid NOT IN
           (SELECT rowid FROM assistant_clients ORDER BY last_seen DESC LIMIT ?)`,
        CLIENTS_MAX,
      );
  }

  /** The clients that reached this Worker, the newest first. */
  clients(): SeenClient[] {
    return this.storage.sql
      .exec<ClientRow>('SELECT * FROM assistant_clients ORDER BY last_seen DESC, connection, client')
      .toArray()
      .map(({ first_seen, last_seen, ...row }) => ({
        ...row,
        first_seen: iso(first_seen),
        last_seen: iso(last_seen),
      }));
  }

  /** The assistant in charge, or null before the first switch. */
  inCharge(): Term | null {
    const row = this.terms().find((term) => term.until === null);
    return row === undefined ? null : { assistant: row.assistant, since: iso(row.since) };
  }

  /** Puts `assistant` in charge from now on; the answer names the one before, or null. Taking over again does nothing. */
  takeOver(assistant: string, now: number): { in_charge: Term; before: Term | null; changed: boolean } {
    return this.storage.transactionSync(() => {
      const before = this.inCharge();
      if (before?.assistant === assistant) return { in_charge: before, before, changed: false };
      this.storage.sql.exec('UPDATE assistant_terms SET until=? WHERE until IS NULL', now);
      this.storage.sql.exec('INSERT INTO assistant_terms (assistant, since, until) VALUES (?,?,NULL)', assistant, now);
      return { in_charge: { assistant, since: iso(now) }, before, changed: true };
    });
  }

  /**
   * Whether `assistant` stops because a task is `owner`'s: only one that is certainly another one, a known vendor or one
   * that was in charge before. A name that says nothing to go by goes on: a client that changed its name must not stop
   * the owner's tasks.
   */
  holdsBack(owner: string | null, assistant: string | null): boolean {
    if (owner === null || assistant === null || owner === assistant) return false;
    return KNOWN.has(assistant) || this.terms().some((term) => term.assistant === assistant);
  }

  /** Whether the caller speaks for the scheduled tasks as a whole: the one in charge, or anyone while no one is. */
  mayRun(assistant: string | null): boolean {
    return !this.holdsBack(this.inCharge()?.assistant ?? null, assistant);
  }

  private terms(): TermRow[] {
    return this.storage.sql.exec<TermRow>('SELECT * FROM assistant_terms ORDER BY since').toArray();
  }
}
