/**
 * core/vocab.ts's owner actions against contracts/mail-events-v1: for every state, error code and canary flag
 * Lean exports, `allowedActions` must offer exactly the actions it lists, in that order.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import {
  ALWAYS_ATTENTION_STATES,
  Code,
  EventState,
  Reconcile,
  TERMINAL_STATES,
  allowedActions,
} from '../src/core/vocab.ts';

interface MailEventsContract {
  readonly contract: string;
  readonly states: readonly string[];
  readonly terminal: readonly string[];
  readonly attention: readonly string[];
  readonly moves: Readonly<Record<string, string>>;
  readonly cases: readonly {
    readonly state: string;
    readonly code: string;
    readonly canary: boolean;
    readonly actions: readonly string[];
  }[];
}

function loadCases(): MailEventsContract {
  const candidates = [
    resolve(process.cwd(), 'contracts/mail-events-v1/cases.json'),
    resolve(import.meta.dirname, '../../../contracts/mail-events-v1/cases.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return JSON.parse(readFileSync(candidate, 'utf8')) as MailEventsContract;
    }
  }
  throw new Error('contracts/mail-events-v1/cases.json: build //contracts/mail-events-v1:cases');
}

const CASES = loadCases();

function expandCodes(name: string): readonly string[] {
  if (name !== 'other') return [name];
  return Object.values(Code).filter((code) => code !== Code.MAIL_NEEDS_REVIEW);
}

it('states and moves match the contract', () => {
  expect(CASES.contract).toBe('mail-events-v1');
  expect([...CASES.states].sort()).toEqual(Object.values(EventState).sort());
  expect([...CASES.terminal].sort()).toEqual([...TERMINAL_STATES].sort());
  expect([...CASES.attention].sort()).toEqual([...ALWAYS_ATTENTION_STATES].sort());
  expect(Object.keys(CASES.moves).sort()).toEqual([Reconcile.DISMISS, Reconcile.RETRY_SUMMARY].sort());
});

it('offers exactly the contract actions on every case', () => {
  const wrong: string[] = [];
  for (const item of CASES.cases) {
    for (const code of expandCodes(item.code)) {
      const offered = [...allowedActions(item.state, code, item.canary)];
      if (JSON.stringify(offered) !== JSON.stringify(item.actions)) {
        wrong.push(`${item.state} ${JSON.stringify(code)} canary=${String(item.canary)}: ${JSON.stringify(offered)}`);
      }
    }
  }
  expect(wrong).toEqual([]);
  expect(CASES.cases.length).toBe(CASES.states.length * 3 * 2);
});
