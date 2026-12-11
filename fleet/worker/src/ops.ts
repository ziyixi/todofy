/** Read-only service binding adapters. Host metadata never crosses as business content. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { Env } from './env.ts';
import { OBJECT_NAME } from './state.ts';
import { STATUS_APPS } from './status-apps.ts';

export class Ops extends WorkerEntrypoint<Env> {
  async status(): Promise<ops.OpsStatus> {
    return this.env.FLEET.get(this.env.FLEET.idFromName(OBJECT_NAME)).status('fleet', Date.now());
  }
  setGuard(): never {
    throw new Error('invalid_input');
  }
}

/**
 * Any VPS app's status, by the binding's props `{ app }` (Home's binding, generated from the app.toml files): an app
 * Fleet does not report for is refused, so a new VPS app needs no class here.
 */
export class VpsOps extends WorkerEntrypoint<Env> {
  protected app(): string {
    const props: unknown = this.ctx.props;
    const app = typeof props === 'object' && props !== null ? (props as { app?: unknown }).app : undefined;
    if (typeof app !== 'string' || !STATUS_APPS.includes(app)) throw new Error('invalid_input');
    return app;
  }
  async status(): Promise<ops.OpsStatus> {
    const app = this.app();
    return this.env.FLEET.get(this.env.FLEET.idFromName(OBJECT_NAME)).status(app, Date.now());
  }
  setGuard(): never {
    throw new Error('invalid_input');
  }
}

/**
 * The per-app adapters Home bound before VpsOps. Main's pipeline releases Fleet before Home, so they stay for the
 * release in between; remove them once Home's VpsOps bindings are live.
 */
export class NewsletterOps extends VpsOps {
  protected override app(): string {
    return 'newsletter';
  }
}

export class CodexGatewayOps extends VpsOps {
  protected override app(): string {
    return 'codex-gateway';
  }
}
