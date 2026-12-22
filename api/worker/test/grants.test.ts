import { AppSchema, MethodSchema } from '@ziyixi/proto/api/catalog/v1/catalog_pb';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { create } from '@ziyixi/proto/protobuf';
import { describe, expect, it } from 'vitest';
import { CATALOG, methodAt } from '../src/catalog.ts';
import { refusalOf } from '../src/grants.ts';

const NOTHING = { read_apps: [], change_apps: [], methods: [] };
const METHOD = 'invented.ui.v1.Service.Do';
const found = (effect: Effect) => ({
  app: create(AppSchema, { app: 'invented' }),
  method: create(MethodSchema, { method: METHOD, effect }),
});

describe('a grant', () => {
  it.each([
    [Effect.READ, null, null, null],
    [Effect.CHANGE, 'NOT_GRANTED', null, null],
    [Effect.DELETE, 'NOT_GRANTED', 'NOT_GRANTED', null],
    [Effect.SPEND, 'NOT_GRANTED', 'NOT_GRANTED', null],
    [Effect.SEND, 'NOT_GRANTED', 'NOT_GRANTED', null],
    [Effect.OPERATE, 'NOT_GRANTED', 'NOT_GRANTED', null],
    [Effect.PAGE_ONLY, 'PAGE_ONLY', 'PAGE_ONLY', 'PAGE_ONLY'],
    // A method nobody described yet: only by its name.
    [Effect.UNSPECIFIED, 'NOT_GRANTED', 'NOT_GRANTED', null],
  ])('opens effect %i with read, change and its name as far as each goes', (effect, read, change, named) => {
    const given = [
      { ...NOTHING, read_apps: ['invented'] },
      { ...NOTHING, change_apps: ['invented'] },
      { ...NOTHING, methods: [METHOD] },
    ];
    expect(given.map((grant) => refusalOf(grant, found(effect)))).toEqual([read, change, named]);
    expect(refusalOf(NOTHING, found(effect))).not.toBeNull();
    expect(refusalOf({ ...NOTHING, change_apps: ['other'] }, found(effect))).not.toBeNull();
  });
});

describe('the catalog', () => {
  it('says of every method what it does, and holds none of this app', () => {
    const methods = CATALOG.apps.flatMap((app) => app.methods.map((method) => ({ app: app.app, method })));
    expect(methods.length).toBeGreaterThan(20);
    for (const { app, method } of methods) {
      expect(method.effect).not.toBe(Effect.UNSPECIFIED);
      if (method.verb === 'GET') expect([Effect.READ, Effect.PAGE_ONLY]).toContain(method.effect);
      expect(app).not.toBe('api');
    }
  });

  it('finds a method by the request that calls it, the more exact address first', () => {
    const at = (verb: string, path: string) => {
      const answer = methodAt('links', verb, path);
      return answer !== null && 'method' in answer ? answer.method.method.split('.').at(-1) : answer;
    };
    expect(at('GET', '/_/api/v1/links/docs')).toBe('GetLink');
    expect(at('GET', '/_/api/v1/links:export')).toBe('ExportLinks');
    expect(at('POST', '/_/api/v1/links/docs')).toEqual({ allow: 'GET, PATCH, DELETE' });
    for (const path of [
      '/_/api/v1/links/a/b',
      '//links.example.com/_/api/v1/links',
      '/_/api/v1//links',
      '/api/v1/links',
    ])
      expect(at('GET', path)).toBeNull();
    expect(methodAt('mail', 'GET', '/_/api/v1/links')).toBeNull();
  });
});
