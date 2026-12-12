/**
 * Single source of truth for per-caller Model Router allowlists (shared by Model Router's catalog and consumers'
 * allowlist parity tests). Uses generic caller names only.
 */
import callerModelsJson from './caller-models.json' with { type: 'json' };

export type CallerApp = keyof typeof callerModelsJson;

export interface CallerModelPolicy {
  readonly generate: readonly string[];
  readonly embed: readonly string[];
}

export const CALLER_MODELS: Readonly<Record<CallerApp, CallerModelPolicy>> = callerModelsJson;
