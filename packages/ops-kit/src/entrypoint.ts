/**
 * An app's named entrypoint `Ops` (contracts/ops-v1), declared instead of written: the app says where each answer comes
 * from, and this class keeps the contract's rules around it. It is reached only through a service binding, never a
 * public route.
 *
 *   export const Ops = opsEntrypoint<Env>({ status: (env) => object(env).opsStatus() });
 *
 * An entrypoint bound once per app it speaks for reads which one from the binding's `props`, the second argument.
 *
 * Its own module, because it imports `cloudflare:workers`: the rest of the package loads in Node.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { answerGetOpRun, answerRunOp, type OpRunOutcome } from './answers.ts';
import { withSecretFingerprints, type VaultCredentials } from './credentials.ts';
import type { GuardOutcome } from './status.ts';
import { opsCall, type OpRun } from './wire.ts';

/** Where the answers of an app's `Ops` come from. Each function gets the Worker's env; a code it throws is kept. */
export interface OpsDeclaration<E extends object> {
  /**
   * status(): the wire JSON the app's status writer answers (`writeStatus`); `props` are the binding's, as they come. A
   * failure is `unavailable`, and so is a binding that names nothing this app speaks for.
   */
  readonly status: (env: E, props: unknown) => Promise<wire.OpsStatus>;
  /** The generated VAULT_CREDENTIALS: the status then carries their fingerprints, never a value. */
  readonly credentials?: VaultCredentials<keyof E & string>;
  /** setGuard(input), for an app that keeps a guard; without it every input is refused with `invalid_input`. */
  readonly setGuard?: (env: E, input: wire.SetGuardInput) => Promise<GuardOutcome | wire.GuardState>;
  /** Capability `op_catalog`: the object that keeps the run ledger. Its input was read strictly before it is asked. */
  readonly runs?: {
    readonly runOp: (env: E, input: catalog.RunOpInput) => Promise<OpRunOutcome | OpRun>;
    /** The run, or null (or the outcome `not_found`) for one this app has none of. */
    readonly getOpRun: (env: E, runId: string) => Promise<OpRunOutcome | OpRun | null>;
  };
}

type Outcome<T> = { readonly ok: T } | { readonly error: string };
/** The class an app exports as `Ops`; `M` is what Home may call on it. */
type Entrypoint<E, M> = new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & M;

/** An object's answer, given as it is or as an outcome (which does not count as an error of the object). */
function settled<T extends object>(answer: Outcome<T> | T): T {
  if ('ok' in answer) return answer.ok;
  if ('error' in answer) throw new Error(answer.error);
  return answer;
}

/** `Ops` for an app that also answers ops.catalog.v1 (capability `op_catalog`). */
export function opsEntrypoint<E extends object>(
  declaration: OpsDeclaration<E> & Required<Pick<OpsDeclaration<E>, 'runs'>>,
): Entrypoint<E, wire.OpsService & catalog.OpCatalogService>;
/** `Ops` for an app without operation runs: it has no such methods. */
export function opsEntrypoint<E extends object>(
  declaration: Omit<OpsDeclaration<E>, 'runs'>,
): Entrypoint<E, wire.OpsService>;
export function opsEntrypoint<E extends object>(declaration: OpsDeclaration<E>): Entrypoint<E, wire.OpsService> {
  const { credentials, runs } = declaration;
  class Status extends WorkerEntrypoint<E> implements wire.OpsService {
    status(): Promise<wire.OpsStatus> {
      return opsCall(async () => {
        const status = await declaration.status(this.env, this.ctx.props);
        return credentials === undefined ? status : await withSecretFingerprints(status, credentials, this.env);
      }, []);
    }

    setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
      return opsCall(async () => {
        if (declaration.setGuard === undefined) throw new Error('invalid_input');
        return settled<wire.GuardState>(await declaration.setGuard(this.env, input));
      });
    }
  }
  if (runs === undefined) return Status;
  return class extends Status implements catalog.OpCatalogService {
    runOp(input: catalog.RunOpInput): Promise<OpRun> {
      return answerRunOp(input, async () => settled<OpRun>(await runs.runOp(this.env, input)));
    }

    getOpRun(runId: string): Promise<OpRun> {
      return answerGetOpRun(runId, async (id) => {
        const answer = await runs.getOpRun(this.env, id);
        return answer === null ? null : settled<OpRun>(answer);
      });
    }
  };
}
