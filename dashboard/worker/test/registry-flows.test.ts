import { describe, expect, it } from 'vitest';
import { FLOWS } from '../src/registry-flows.ts';

describe('the flows', () => {
  // A job's hour is in its app.toml and shown by 后台任务; a second one typed into a text goes stale unseen.
  it('name no clock time of their own', () => {
    for (const flow of FLOWS) expect(flow.description, flow.id).not.toMatch(/\d{1,2}[:：]\d{2}|\d+ ?[点时]/);
  });
});
