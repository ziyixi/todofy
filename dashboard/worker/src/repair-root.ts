/**
 * Where a change for an item most likely belongs, for the repair run that takes it (docs/design.md §14 "Repairs"): a
 * place in the repository to start from, nothing it is held to.
 */
import {
  ACTIONS_DISABLED_CODE,
  ACTIONS_NO_RUNNER_CODE,
  ACTIONS_OVERDUE_CODE,
  ACTIONS_WORKFLOWS,
} from './github-actions.ts';
import { HOME_SOURCE } from './guardrails/rules.ts';
import type { Item } from './items/schema.ts';

const WORKFLOWS_DIR = '.github/workflows';
/** The public apps whose directory has another name than their items' source. */
const DIRECTORIES: Readonly<Record<string, string | null>> = {
  'notion-publish': 'website-relay',
  'platform-runtime': 'platform',
  // The account's own conditions: no app's.
  cloudflare: null,
};

/** The failing workflow's file, or the workflows' directory for what is wrong with several; null for any other code. */
function workflowRoot(code: string): string | null {
  const workflow = ACTIONS_WORKFLOWS.find((entry) => entry.code === code);
  if (workflow !== undefined) return `${WORKFLOWS_DIR}/${workflow.file}`;
  return [ACTIONS_NO_RUNNER_CODE, ACTIONS_OVERDUE_CODE, ACTIONS_DISABLED_CODE].includes(code) ? WORKFLOWS_DIR : null;
}

/** The directory (or workflow) of `item`'s app; `privateRoots`: the private registration's (`private/<dir>`), by entry. */
export function repairRoot(
  item: Pick<Item, 'app' | 'code'>,
  privateRoots: Readonly<Record<string, string>>,
): string | null {
  const workflow = item.app === HOME_SOURCE ? workflowRoot(item.code) : null;
  if (workflow !== null) return workflow;
  const root = Object.hasOwn(DIRECTORIES, item.app) ? DIRECTORIES[item.app] : (privateRoots[item.app] ?? item.app);
  return root ?? null;
}
