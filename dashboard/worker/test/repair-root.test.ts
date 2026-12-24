/** Where a repair starts (src/repair-root.ts), for the registry's apps, a private app and Home's workflows. */
import { describe, expect, it } from 'vitest';
import { REGISTRY } from '../src/registry.ts';
import { ACTIONS_WORKFLOWS } from '../src/github-actions.ts';
import { repairRoot } from '../src/repair-root.ts';

const root = (app: string, code = 'synthetic_slow', roots: Readonly<Record<string, string>> = {}) =>
  repairRoot({ app, code }, roots);

describe('where a change for an item belongs', () => {
  it('is its app’s directory, by the name the repository gives it', () => {
    expect(root('mail-hero')).toBe('mail-hero');
    expect(root('dashboard')).toBe('dashboard');
    expect(root('notion-publish')).toBe('website-relay');
    expect(root('platform-runtime')).toBe('platform');
    // Every source with a card has one but the account itself.
    const sources = [...new Set(REGISTRY.signals.map((card) => card.source))].filter((source) => source !== '*');
    expect(sources.filter((source) => root(source) === null)).toEqual(['cloudflare']);
  });

  it('is a private app’s directory where the private registration says so, and only there', () => {
    const roots = { 'synthetic-private': 'private/synthetic' };
    expect(root('synthetic-private', 'synthetic_slow', roots)).toBe('private/synthetic');
    expect(root('synthetic-private')).toBe('synthetic-private');
    // No registration moves an app this repository has under another name, nor gives the account one.
    expect(root('notion-publish', 'synthetic_slow', { 'notion-publish': 'private/synthetic' })).toBe('website-relay');
    expect(root('cloudflare', 'synthetic_slow', { cloudflare: 'private/synthetic' })).toBeNull();
  });

  it('is the workflow that failed, or the workflows where several do', () => {
    expect(ACTIONS_WORKFLOWS.length).toBeGreaterThan(0);
    for (const { code, file } of ACTIONS_WORKFLOWS) expect(root('dashboard', code)).toBe(`.github/workflows/${file}`);
    for (const code of ['actions_no_runner', 'actions_schedule_missed', 'actions_workflow_disabled'])
      expect(root('dashboard', code), code).toBe('.github/workflows');
    // Another app's code of the same name is that app's.
    expect(root('mail-hero', ACTIONS_WORKFLOWS[0]?.code)).toBe('mail-hero');
  });
});
