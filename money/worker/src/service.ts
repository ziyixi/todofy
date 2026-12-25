/**
 * LedgerFeed, the money app's write-only machine entry (proto/money/feed/v1): a Workers entrypoint with two RPC
 * methods, bound by Personal MCP (props.source "personal-mcp"). Any other source, one no binding names, is refused. It
 * has no HTTP route and reads nothing back. A refusal throws an Error whose message is an ErrorCode's wire name.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { moneyState, type Env } from './env.ts';
import type { FeedAnswer } from './feed.ts';
import type { MoneyState } from './state.ts';

const SOURCES: readonly unknown[] = ['personal-mcp'];

interface FeedProps {
  source?: unknown;
}

function refusal(code: wire.ErrorCode): Error {
  return new Error(code);
}

export class LedgerFeed extends WorkerEntrypoint<Env, FeedProps> implements wire.LedgerFeedService {
  /** One call of the object for a source the app knows: its answer, or its refusal as an Error. */
  private async hand<T>(call: (object: DurableObjectStub<MoneyState>) => Promise<FeedAnswer<T>>): Promise<T> {
    if (!SOURCES.includes(this.ctx.props.source)) throw refusal('invalid_input');
    let answer: FeedAnswer<T>;
    try {
      answer = await call(moneyState(this.env));
    } catch {
      throw refusal('unavailable');
    }
    if ('refused' in answer) throw refusal(answer.refused);
    return answer.ok;
  }

  replaceLedgerDays(input: wire.ReplaceLedgerDaysRequest): Promise<wire.ReplaceLedgerDaysResponse> {
    return this.hand(async (object) => await object.replaceLedgerDays(input));
  }

  replaceNetWorthDays(input: wire.ReplaceNetWorthDaysRequest): Promise<wire.ReplaceNetWorthDaysResponse> {
    return this.hand(async (object) => await object.replaceNetWorthDays(input));
  }

  replaceAccountBalances(input: wire.ReplaceAccountBalancesRequest): Promise<wire.ReplaceAccountBalancesResponse> {
    return this.hand(async (object) => await object.replaceAccountBalances(input));
  }

  replaceAccountHoldings(input: wire.ReplaceAccountHoldingsRequest): Promise<wire.ReplaceAccountHoldingsResponse> {
    return this.hand(async (object) => await object.replaceAccountHoldings(input));
  }
}
