import type { Generation, Model, Usage } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';

const numberFormat = new Intl.NumberFormat('zh-CN');
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function count(value: number | undefined): string {
  return value === undefined ? '未提供' : numberFormat.format(value);
}

export function time(value: string | undefined): string {
  if (!value) return '未提供';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间无效' : timeFormat.format(date);
}

export function duration(value: number | undefined): string {
  if (value === undefined) return '未提供';
  return value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`;
}

export function modelName(name: string | undefined): string {
  return name?.replace(/^openai\//, '') || '未提供';
}

export function requestId(name: string | undefined): string {
  return name?.replace(/^requests\//, '') || '未提供';
}

export function stateLabel(value: string | undefined): string {
  return (
    (
      {
        running: '进行中',
        succeeded: '成功',
        failed: '失败',
        cancelled: '已取消',
        interrupted: '已中断',
      } as Record<string, string>
    )[value ?? ''] ??
    (value || '未知')
  );
}

export function modelErrorExplanation(reason: string | undefined): string | undefined {
  return (
    {
      MODEL_UNAVAILABLE: '模型调用失败；此错误未细分具体原因。',
      MODEL_INVALID_REQUEST: '模型服务拒绝了请求，请检查 JSON Schema 或请求选项。',
      MODEL_INVALID_ANSWER: '模型输出未通过 JSON 或 Schema 校验。',
      MODEL_UNSUPPORTED_TOOL: '模型请求了当前不支持的工具。',
      MODEL_BUSY: '模型服务正忙。',
      MODEL_AUTH: '模型连接认证失败。',
      MODEL_RATE_LIMIT: '模型服务触发了请求频率限制。',
      MODEL_QUOTA: '模型连接的用量配额不足或已受限。',
      MODEL_TIMEOUT: '模型调用未在限定时间内完成。',
      MODEL_CANCELLED: '本次模型调用已取消。',
      MODEL_NOT_CONFIGURED: '所选模型尚未配置连接。',
      MODEL_SPEND_LIMIT: '供应商额度已耗尽或达到消费上限；请检查供应商的额度与月度限制。',
      CALLER_SPEND_LIMIT: '该调用方本月的预算已用完（budget.json），到下个 UTC 月恢复。',
      CALLER_INFLIGHT_LIMIT: '该调用方同时运行的模型调用已达上限，请稍后重试。',
      CALLER_YIELDED: '本月账户 Claude 估价已到该调用方的让路线，余量留给其他应用。',
      MODEL_INTERNAL: '模型执行发生内部错误。',
      MODEL_OUTPUT_LIMIT: '模型输出超过本次请求限制。',
    } as Record<string, string>
  )[reason ?? ''];
}

export function billingLabel(kind: string | undefined): string {
  return (
    ({ api: 'API', subscription: '订阅用量', platform_quota: '平台配额' } as Record<string, string>)[kind ?? ''] ??
    '计费方式未提供'
  );
}

export function providerLabel(provider: string | undefined): string {
  return (
    (
      {
        codex: 'Codex',
        openai: 'OpenAI API',
        anthropic: 'Anthropic',
        google: 'Google',
        cloudflare: 'Cloudflare',
      } as Record<string, string>
    )[provider ?? ''] ||
    provider ||
    '供应商未提供'
  );
}

export function modelLabel(model: Model): string {
  return `${providerLabel(model.provider)} · ${model.id ? modelName(model.id) : model.display_name || '未提供'}`;
}

export function money(microusd: number): string {
  return `US$${(microusd / 1_000_000).toFixed(6)}`;
}

/** An amount on the overview: $62.0, $3.2, $0.04. */
export function dollars(microusd: number): string {
  const value = microusd / 1_000_000;
  if (value === 0) return '$0';
  if (value < 0.01) return '<$0.01';
  return `$${value.toLocaleString('en-US', amountDigits(value))}`;
}

function amountDigits(value: number): Intl.NumberFormatOptions {
  const digits = value >= 1000 ? 0 : value >= 1 ? 1 : 2;
  return { minimumFractionDigits: digits, maximumFractionDigits: digits };
}

/** A call's time on the overview: 0.9 秒, 41 秒, 2.5 分. */
export function seconds(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} 分`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;
}

export function percent(share: number): string {
  if (share > 0 && share < 0.001) return '<0.1%';
  return `${(share * 100).toFixed(share > 0 && share < 0.1 ? 1 : 0)}%`;
}

export function cost(usage: Usage | undefined): string {
  if (usage?.billing_kind === 'platform_quota') return '平台配额';
  const subscription = usage?.billing_kind === 'subscription';
  if (usage?.estimated_cost_microusd === undefined) return subscription ? 'API 等价估算未提供' : '费用估算未提供';
  return `${money(usage.estimated_cost_microusd)} ${subscription ? 'API 等价（非账单）' : 'API 估算'}`;
}

export function totalTokens(generation: Generation | undefined): string {
  if (!generation?.usage?.available) return '未提供';
  return count((generation.usage.input_tokens ?? 0) + (generation.usage.output_tokens ?? 0));
}

export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text) as unknown, null, 2);
  } catch {
    return text;
  }
}
