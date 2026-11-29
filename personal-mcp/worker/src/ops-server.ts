import { McpServer } from '@modelcontextprotocol/server';
import type { OpsRole } from './connections.ts';

/**
 * The tool registry of each operations connection (connections.ts), kept apart from the main connection's (server.ts),
 * so that no tool of one connection is listed or called on another. Both are empty until their tools land; those reach
 * only Home's operations entrypoint. Neither connection serves events.
 */
export const OPS_SERVER_NAMES = {
  ops_agent: 'personal-cloud-ops',
  ops_owner: 'personal-cloud-ops-owner',
} as const satisfies Record<OpsRole, string>;

export function createOpsServer(role: OpsRole): McpServer {
  // Declaring `tools` answers tools/list (with no tool yet) instead of "method not found".
  return new McpServer({ name: OPS_SERVER_NAMES[role], version: '0.1.0' }, { capabilities: { tools: {} } });
}
