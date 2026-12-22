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
  type Binding,
  type Catalog,
  CatalogSchema,
  Effect,
  type Tool,
  type ToolTable,
} from '@ziyixi/proto/assistant/tools/v1/tools_pb';
import { readError, take, urlOf } from '@ziyixi/proto/http-client';
import { expandTemplate, parseTemplate } from '@ziyixi/proto/http-path';
import type { JsonObject, JsonValue } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import catalogJson from './assistant-catalog.json';
import { answer, UNTRUSTED } from './source-tools.ts';

/** The skill and the apps' tables, as the build wrote them. */
export const ASSISTANT_CATALOG: Catalog = fromWire(CatalogSchema, catalogJson, { strict: true }).message;

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value as it stands in a path or a query. */
const textOf = (value: JsonValue): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** The set fields of a request as query parameters: a nested field as `a.b`, a list as repeated names. */
function queryOf(request: JsonObject, prefix = ''): [string, string][] {
  return Object.entries(request).flatMap(([name, value]): [string, string][] => {
    if (isObject(value)) return queryOf(value, `${prefix}${name}.`);
    return (Array.isArray(value) ? value : [value]).map((item) => [prefix + name, textOf(item)]);
  });
}

/** A tool's arguments as the HTTP request its method's binding asks for. */
export function requestOf(binding: Binding, input: JsonObject): { url: string; init: RequestInit } {
  const rest = structuredClone(input);
  const template = parseTemplate(binding.path);
  const values = new Map(
    template.variables.map(({ fieldPath }) => [fieldPath.join('.'), textOf(take(rest, fieldPath) ?? '')]),
  );
  const body = binding.body === '*' ? rest : binding.body === '' ? undefined : (take(rest, [binding.body]) ?? {});
  if (binding.mask !== '' && isObject(body)) rest[binding.mask] = Object.keys(body).join(',');
  return {
    url: urlOf({ path: expandTemplate(template, values), query: binding.body === '*' ? [] : queryOf(rest) }),
    init: {
      method: binding.verb,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    },
  };
}

function annotationsOf({ effect, repeatable }: Tool): ToolAnnotations {
  return {
    readOnlyHint: effect === Effect.READ,
    destructiveHint: effect === Effect.DESTROY,
    idempotentHint: repeatable,
    openWorldHint: true,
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
        description: tool.untrusted ? `${tool.description} ${UNTRUSTED}` : tool.description,
        inputSchema: fromJsonSchema<JsonObject>(JSON.parse(tool.inputSchema) as JsonObject),
        annotations: annotationsOf(tool),
      },
      (input) =>
        answer(source, async () => {
          if (service === undefined) throw new Error(`no binding for ${app}`);
          const { url, init } = requestOf(binding, input);
          const response = await service.fetch(new Request(`https://${app}.internal${url}`, init));
          if (!response.ok) throw await readError(response);
          return await response.json<Record<string, unknown>>();
        }),
    );
  }
}

/** Registers the tools of every app that declares some. */
export function registerDeclaredTools(server: McpServer, env: object, catalog: Catalog = ASSISTANT_CATALOG): void {
  for (const table of catalog.tables) registerTable(server, env, table);
}
