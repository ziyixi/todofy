import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { Coordinator } from './coordinator.ts';

/** Bindings, vars and secrets of the gateway Worker, read the way the Python `config.py` read them. */
/**
 * Personal MCP's NewsletterBridge entrypoint: the newsletter's notes for the owner's assistants. The hooks host relays
 * the newsletter's Basic-authenticated calls to it (hooks.ts); absent until the binding is configured.
 */
export interface NewsletterNotes {
  putEdition(input: unknown): Promise<{ issue_date: string; stored: true }>;
  feedback(): Promise<{ feedback: unknown[] }>;
  context(): Promise<unknown>;
}

/**
 * A private application's notes entrypoint (proto notes.v1 NotesApi, props {source: "newsletter"}): the hooks host relays
 * the newsletter's archive copies to its ArchiveDocument (hooks.ts), which writes only into the newsletter's own archive
 * notebook; absent until the binding is configured.
 */
export interface NewsletterArchive {
  archiveDocument(input: unknown): Promise<unknown>;
}

export interface Env {
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  readonly COORDINATOR: DurableObjectNamespace<Coordinator>;
  readonly NEWSLETTER_NOTES?: NewsletterNotes;
  readonly NEWSLETTER_ARCHIVE?: NewsletterArchive;
  /** Analytics Engine dataset todofy_metrics; absent in unit tests. */
  readonly METRICS?: AnalyticsEngineDataset;
  readonly TODOFY_PUBLIC_HOST?: string;
  readonly TODOFY_HOOKS_HOSTS?: string;
  readonly BUILD_SHA?: string;
  readonly MAINTENANCE_MODE?: string;
  readonly TASKS_PUBLIC_URL?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ACCESS_AUDIENCE?: string;
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  readonly MAIL_WEBHOOK_TOKEN_SHA256?: string;
  readonly MAIL_WEBHOOK_TOKEN_SHA256_PREVIOUS?: string;
  readonly REPORT_BASIC_AUTH_SHA256?: string;
  // Dev and test only; ignored unless the public host is a *.localhost name.
  readonly DEV_AUTH_BYPASS?: string;
  readonly DEV_ACCESS_LOOPBACK_ISSUER?: string;
  // Tests shorten it; production uses the default.
  readonly JWKS_REFRESH_COOLDOWN_MS?: string;
}

type VarName = Exclude<
  keyof Env,
  'ASSETS' | 'SHELL' | 'COORDINATOR' | 'METRICS' | 'NEWSLETTER_NOTES' | 'NEWSLETTER_ARCHIVE'
>;

/** A trimmed var; the fallback applies only when the var is not set at all. */
export function variable(env: Env, name: VarName, fallback = ''): string {
  const value = env[name];
  return value === undefined ? fallback : value.trim();
}

export function flag(env: Env, name: VarName): boolean {
  return variable(env, name) === 'true';
}

/** Comma-separated, trimmed, lowercased, empty items dropped. */
export function csv(env: Env, name: VarName): string[] {
  return variable(env, name)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/** A non-negative integer var; anything else falls back to the default. */
export function integer(env: Env, name: VarName, fallback: number): number {
  const value = variable(env, name);
  return /^\d+$/.test(value) ? Number(value) : fallback;
}

/** Dev-only switches are ignored unless the public host is a *.localhost name. */
export function localDev(env: Env): boolean {
  return variable(env, 'TODOFY_PUBLIC_HOST').toLowerCase().endsWith('.localhost');
}
