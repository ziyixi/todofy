import type { App } from '@ziyixi/proto/api/catalog/v1/catalog_pb';
import { describe, expect, it } from 'vitest';
import { appNamed, CATALOG } from '../src/catalog.ts';
import { directory, summaryOf } from '../src/directory.ts';
import { openApi } from '../src/openapi.ts';

interface Operation {
  readonly operationId: string;
  readonly 'x-effect': string;
  readonly parameters: readonly { readonly name: string; readonly in: string; readonly required: boolean }[];
  readonly requestBody?: { readonly content: { readonly 'application/json': { readonly schema: object } } };
}
interface Document {
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
  readonly components: { readonly schemas: Readonly<Record<string, { readonly properties?: object }>> };
}

const documentOf = (app: App) => openApi(app, app.methods, 'https://api.example.com') as unknown as Document;
const watch = documentOf(appNamed('watch') as App);
const names = ({ parameters }: Operation, where: string) =>
  parameters.filter((parameter) => parameter.in === where).map(({ name }) => name);

describe.each(CATALOG.apps.map((app) => [app.app, app] as const))('the document of %s', (_, app) => {
  const document = documentOf(app);
  const operations = Object.entries(document.paths).flatMap(([path, verbs]) =>
    Object.entries(verbs).map(([verb, operation]) => ({ path, verb, operation })),
  );

  it('has every method once, with each part of its address', () => {
    expect(operations).toHaveLength(app.methods.length);
    expect(new Set(operations.map(({ operation }) => operation.operationId)).size).toBe(app.methods.length);
    for (const { path, operation } of operations) {
      const inPath = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name);
      expect(names(operation, 'path')).toEqual(inPath);
      expect(names(operation, 'header').slice(0, 1)).toEqual(
        operation['x-effect'] === 'read' ? [] : ['Idempotency-Key'],
      );
      expect(names(operation, 'query')).not.toContain('request_id');
    }
  });

  it('refers to nothing it does not hold', () => {
    for (const [, name = ''] of JSON.stringify(document).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g))
      expect(document.components.schemas).toHaveProperty([name]);
    expect(JSON.stringify(document)).not.toContain('$defs');
  });
});

it('says what a call sends: in the address, as a query, as a body', () => {
  const changes = watch.paths['/api/v1/watches/{watches_id}/changes']?.get as Operation;
  expect(names(changes, 'query')).toContain('page_size');
  const create = watch.paths['/api/v1/watches']?.post as Operation;
  expect(create.requestBody?.content['application/json'].schema).toMatchObject({
    $ref: '#/components/schemas/watch.ui.v1.Watch',
  });
  expect(names(create, 'query')).toEqual(['watch_id']);
  const pause = watch.paths['/api/v1/watches/{watches_id}:pause']?.post as Operation;
  expect(pause.requestBody?.content['application/json'].schema).not.toHaveProperty('properties.request_id');
  expect(pause.requestBody?.content['application/json'].schema).not.toHaveProperty('properties.name');
});

it('says that a file is sent and answered as it is', () => {
  const { paths } = documentOf(appNamed('piano') as App);
  const send = paths['/upload/{piece}/{part}']?.put as Operation;
  expect(names(send, 'header')).toEqual(['Idempotency-Key', 'x-part-sha256']);
  expect(names(send, 'query')).toEqual([]);
  expect(Object.keys(send.requestBody?.content ?? {})).toEqual(['application/octet-stream']);
  expect(paths['/files/{piece}']?.get).toMatchObject({ responses: { '200': { content: { '*/*': {} } } } });
});

it('sums a method up in its first sentence', () => {
  expect(summaryOf('Lists the watches (AIP-132), the\n newest first. A page holds 50.')).toBe(
    'Lists the watches, the newest first.',
  );
  for (const { methods } of directory().apps)
    for (const { summary } of methods) expect(summary).toMatch(/^[A-Z].{5,200}[.…]$/);
});
