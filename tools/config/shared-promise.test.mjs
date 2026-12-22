// house/no-shared-promise (shared-promise.mjs) over small typed modules, each flagged variable named by its case.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Linter } from 'eslint';
import ts from 'typescript';
import tseslint from 'typescript-eslint';

import { noSharedPromise } from './shared-promise.mjs';

const CASES = [
  // The two faults the rule comes from: a factory's shared download (#848) and a module's queue (#951).
  {
    name: "a factory's map of downloads in progress",
    code: `
      interface Verifier { key(issuer: string): Promise<string> }
      export function createVerifier(): Verifier {
        const cache = new Map<string, string>();
        const inflight = new Map<string, Promise<string>>();
        return {
          async key(issuer) {
            const request = inflight.get(issuer) ?? Promise.resolve(issuer);
            inflight.set(issuer, request);
            cache.set(issuer, await request);
            return request;
          },
        };
      }`,
    flagged: ['inflight'],
  },
  {
    name: "a module's queue per caller",
    code: `
      const admissions = new Map<string, Promise<unknown>>();
      export const admit = (app: string, work: Promise<unknown>) => admissions.set(app, work);`,
    flagged: ['admissions'],
  },
  {
    name: "a module's let, record, array and object field",
    code: `
      let token: Promise<string> | undefined;
      export const byRoute: Record<string, Promise<string>> = {};
      export const queue: Promise<void>[] = [];
      export const memo = new Map<string, { at: number; answer: Promise<string> }>();
      export const read = () => (token ??= Promise.resolve(''));`,
    flagged: ['token', 'byRoute', 'queue', 'memo'],
  },
  {
    name: "a module's instance of a class with a promise in a field",
    code: `
      class Cache { private pending: Promise<string> | null = null; get() { return this.pending; } }
      const cache = new Cache();
      export const read = () => cache.get();`,
    flagged: ['cache'],
  },
  {
    name: "a factory's let, when it returns one function",
    code: `
      export function serial(): (work: () => Promise<void>) => Promise<void> {
        let turn: Promise<void> = Promise.resolve();
        return (work) => (turn = turn.then(work));
      }`,
    flagged: ['turn'],
  },
  {
    name: 'answers, functions and what the module made while loading',
    code: `
      class Api<T> { constructor(readonly read: (context: T) => Promise<string>) {} }
      interface Env { readonly pending: Promise<string> }
      const answers = new Map<string, string>();
      const readers = new Map<string, () => Promise<string>>();
      const loaded = Promise.resolve('at load');
      const api = new Api<Env>((env) => env.pending);
      export const read = async (name: string) => answers.get(name) ?? (await readers.get(name)?.()) ?? (await loaded);
      export { api };`,
    flagged: [],
  },
  {
    name: "one request's own promises, and a Durable Object's field",
    code: `
      export async function handle(names: string[]): Promise<string[]> {
        const waiting: Promise<string>[] = [];
        let first: Promise<string> | undefined;
        names.forEach((name) => { waiting.push(Promise.resolve(name)); first ??= waiting[0]; });
        await first;
        return Promise.all(waiting);
      }
      export class State { private turn: Promise<void> = Promise.resolve(); next() { return this.turn; } }
      export function lock(): () => void {
        const done = new Promise<void>(() => undefined);
        return () => void done;
      }`,
    flagged: [],
  },
];

const options = { strict: true, target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, types: [], noEmit: true };
const files = new Map(CASES.map(({ code }, index) => [`/cases/case-${index}.ts`, code]));
const host = ts.createCompilerHost(options);
const { fileExists, getSourceFile, readFile } = host;
host.fileExists = (path) => files.has(path) || fileExists.call(host, path);
host.readFile = (path) => files.get(path) ?? readFile.call(host, path);
host.getSourceFile = (path, languageVersion, ...rest) =>
  files.has(path)
    ? ts.createSourceFile(path, files.get(path), languageVersion, true)
    : getSourceFile.call(host, path, languageVersion, ...rest);
const program = ts.createProgram([...files.keys()], options, host);

function lint(path) {
  const linter = new Linter({ cwd: '/cases' });
  return linter.verify(
    files.get(path),
    {
      files: ['**/*.ts'],
      languageOptions: { parser: tseslint.parser, parserOptions: { programs: [program], tsconfigRootDir: '/cases' } },
      plugins: { house: { rules: { 'no-shared-promise': noSharedPromise } } },
      rules: { 'house/no-shared-promise': 'error' },
    },
    { filename: path },
  );
}

for (const [index, { name, flagged }] of CASES.entries())
  test(name, () => {
    const path = `/cases/case-${index}.ts`;
    assert.deepEqual(
      ts.getPreEmitDiagnostics(program, program.getSourceFile(path)).map(({ messageText }) => messageText),
      [],
    );
    const messages = lint(path);
    assert.deepEqual(
      messages.map(({ ruleId, message }) => [ruleId, /^'(\w+)'/.exec(message)?.[1]]),
      flagged.map((variable) => ['house/no-shared-promise', variable]),
    );
  });

test('a file linted without types is left alone', () => {
  const config = {
    plugins: { house: { rules: { 'no-shared-promise': noSharedPromise } } },
    rules: { 'house/no-shared-promise': 'error' },
  };
  assert.deepEqual(new Linter().verify('export let turn = Promise.resolve();', config), []);
});
