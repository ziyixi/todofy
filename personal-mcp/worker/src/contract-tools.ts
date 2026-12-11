/**
 * What the tools that call a private application's entrypoint through a proto contract share (notes.ts, graph.ts):
 * requests checked strictly against the contract, answers leniently (as a consumer reads), and refusals mapped to fixed
 * messages, so that no text of the source reaches a tool result except the answer the contract allows.
 */
import { ProtocolError, type CallToolResult } from '@modelcontextprotocol/server';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { fromWire, toWire, type WireOf } from '@ziyixi/proto/wire-json';

/** A tool-level refusal: a fixed code and message. */
export interface Refusal {
  readonly code: string;
  readonly message: string;
}

export function reply(result: Record<string, unknown>, isError = false): CallToolResult {
  return {
    ...(isError ? { isError } : {}),
    structuredContent: result,
    content: [{ type: 'text', text: JSON.stringify(result) }],
  };
}

/**
 * The tool result of `action`: its answer, or the refusal whose key is the thrown Error's message (an ErrorCode wire
 * name), else `fallback`. A ProtocolError (the tool's own input) passes through to the MCP layer.
 */
export async function contractAnswer(
  action: () => Promise<Record<string, unknown>>,
  refusals: Readonly<Record<string, Refusal>>,
  fallback: Refusal,
): Promise<CallToolResult> {
  try {
    return reply(await action());
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const refusal =
      error instanceof Error && Object.hasOwn(refusals, error.message) ? refusals[error.message] : undefined;
    return reply({ error: refusal ?? fallback }, true);
  }
}

/** A request as the contract reads it, strictly: what the tool's own schema let through must also hold here. */
export function request<Desc extends DescMessage>(schema: Desc, wire: unknown): WireOf<Desc> {
  return toWire(schema, fromWire(schema, wire, { strict: true }).message);
}

/** An answer checked against the contract (leniently, as a consumer reads), as a plain tool result. */
export function response(schema: DescMessage, wire: unknown): Record<string, unknown> {
  const checked: object = toWire(schema, fromWire(schema, wire).message);
  return { ...checked };
}
