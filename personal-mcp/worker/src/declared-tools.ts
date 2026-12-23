/**
 * The tools the apps declare for the owner's assistant (tools/assistant/README.md). An app's table says which methods of
 * its API are tools; the build checks it and puts every app's into assistant-catalog.json, and this file serves whatever
 * is in there. So an app's new tool is a change of that app alone. A tool that does more than one call of one app, such
 * as a watch that is linked to a work record, is written by hand beside it (watch.ts).
 *
 * A call goes to the app's own entrypoint over a service binding, and the app checks it as it checks its web page's. An
 * app that does not answer fails its own tools and no other.
 */
import { fromJsonSchema, type McpServer, type ToolAnnotations } from '@modelcontextprotocol/server';
import {
  type Catalog,
  CatalogSchema,
  Effect,
  type Tool,
  type ToolTable,
} from '@ziyixi/proto/assistant/tools/v1/tools_pb';
import { encodeWireRequest, readError } from '@ziyixi/proto/http-client';
import type { JsonObject } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import { assistantOf, UNNAMED } from './assistants.ts';
import catalogJson from './assistant-catalog.json';
import { answer } from './source-tools.ts';

/** The skill and the apps' tables, as the build wrote them. */
export const ASSISTANT_CATALOG: Catalog = fromWire(CatalogSchema, catalogJson, { strict: true }).message;

function annotationsOf({ effect, repeatable, ownRecords }: Tool): ToolAnnotations {
  return {
    readOnlyHint: effect === Effect.READ,
    destructiveHint: effect === Effect.DESTROY,
    idempotentHint: repeatable,
    openWorldHint: !ownRecords,
  };
}

function registerTable(server: McpServer, env: object, { app, tools }: ToolTable): void {
  const source = app.toUpperCase().replaceAll('-', '_');
  // Its service binding, generated into wrangler.toml by tools/service-catalog/catalog.py.
  const service = (env as Readonly<Record<string, Fetcher | undefined>>)[`ASSISTANT_${source}`];
  for (const tool of tools) {
    const { binding } = tool;
    if (binding === undefined) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema<JsonObject>(JSON.parse(tool.inputSchema) as JsonObject),
        annotations: annotationsOf(tool),
        // Claude's name for it. Another assistant leaves out what it does not know, and has the tool in its list.
        ...(tool.upfront ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
      },
      (input, ctx) =>
        answer(
          source,
          async () => {
            if (service === undefined) throw new Error(`no binding for ${app}`);
            const { url, body } = encodeWireRequest(binding, input);
            const response = await service.fetch(
              new Request(`https://${app}.internal${url}`, {
                method: binding.verb,
                headers: {
                  'x-assistant': assistantOf(ctx) ?? UNNAMED,
                  ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
            );
            if (!response.ok) throw await readError(response);
            return await response.json<Record<string, unknown>>();
          },
          tool.effect === Effect.READ ? 'read' : 'write',
        ),
    );
  }
}

/** Registers the tools of every app that declares some. */
export function registerDeclaredTools(server: McpServer, env: object, catalog: Catalog = ASSISTANT_CATALOG): void {
  for (const table of catalog.tables) registerTable(server, env, table);
}
