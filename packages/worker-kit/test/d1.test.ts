/** The limit on a database's answer (src/d1.ts). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { limitedD1 } from '../src/d1.ts';
import { DependencyTimeout } from '../src/dependency.ts';

const never = (): Promise<never> => new Promise(() => undefined);

/** As much of D1 as a Worker uses; like the real one it refuses to batch a statement it did not make. */
class Statement {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  static made(statement: Statement): boolean {
    return #text in statement;
  }
  bind(value: string): Statement {
    return new Statement(`${this.#text} ${value}`);
  }
  first(): Promise<string> {
    return this.#text.includes('silent') ? never() : Promise.resolve(this.#text);
  }
}
const database = {
  prepare: (text: string) => new Statement(text),
  batch: (statements: Statement[]) => {
    if (!statements.every((statement) => Statement.made(statement))) throw new TypeError('not of this database');
    return Promise.all(statements.map((statement) => statement.first()));
  },
};
const d1 = limitedD1(database as unknown as D1Database, 5000);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('answers a statement and a batch as the database does', async () => {
  const bound = d1.prepare('SELECT').bind('one');
  await expect(bound.first()).resolves.toBe('SELECT one');
  await expect(d1.batch([bound, d1.prepare('DELETE')])).resolves.toEqual(['SELECT one', 'DELETE']);
  expect(vi.getTimerCount()).toBe(0);
});

it('gives up on a statement and on a batch that get no answer', async () => {
  const silent = d1.prepare('SELECT').bind('silent');
  const refused = [silent.first(), d1.batch([silent])].map((waiting) =>
    expect(waiting).rejects.toThrow(new DependencyTimeout('D1', 5000)),
  );
  await vi.advanceTimersByTimeAsync(5000);
  await Promise.all(refused);
});
