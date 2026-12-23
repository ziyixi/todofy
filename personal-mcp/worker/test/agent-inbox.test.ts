import { expect, it } from 'vitest';
import { AgentInboxStore, MAX_INBOX_ITEMS, registerAgentInboxTools, type InboxItem } from '../src/agent-inbox.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';

function setup(role: 'owner' | 'automation' = 'owner') {
  const store = new AgentInboxStore(createTestWorkStorage());
  const call = createToolCaller('agent-inbox', (server) => {
    registerAgentInboxTools(server, store, role);
  });
  return { store, call };
}

it('records items idempotently by dedupe_key, lists with filters/counts, and resolves as owner', async () => {
  const { store, call } = setup('owner');
  const first = await call('inbox_add', {
    kind: 'rule_proposal',
    source: 'rules_audit',
    title: 'Add lint check for synthetic rule',
    detail: 'Propose adding a machine check based on two recent CI regressions.',
    evidence: 'PR #101, PR #102',
    dedupe_key: 'rules-audit:2026-W51:lint-rule',
  });
  expect(first.result?.isError).toBeUndefined();
  const added = first.result?.structuredContent as { item: InboxItem; created: boolean };
  expect(added.created).toBe(true);
  expect(added.item.status).toBe('open');
  expect(added.item.evidence).toBe('PR #101, PR #102');

  // Repeating the same dedupe_key returns the original row unchanged.
  const replay = (
    await call('inbox_add', {
      kind: 'rule_proposal',
      source: 'rules_audit',
      title: 'Different title ignored on replay',
      detail: 'Ignored detail',
      dedupe_key: 'rules-audit:2026-W51:lint-rule',
    })
  ).result?.structuredContent as { item: InboxItem; created: boolean };
  expect(replay.created).toBe(false);
  expect(replay.item.id).toBe(added.item.id);
  expect(replay.item.title).toBe('Add lint check for synthetic rule');

  // Add a second item of another kind/source.
  const second = (
    await call('inbox_add', {
      kind: 'owner_action',
      source: 'security_recheck',
      title: 'Rotate synthetic external token',
      detail: 'Schedule rotation before expiry.',
    })
  ).result?.structuredContent as { item: InboxItem; created: boolean };
  expect(second.created).toBe(true);

  const openList = (await call('inbox_list', {})).result?.structuredContent as {
    items: InboxItem[];
    counts: Record<string, number>;
    truncated: boolean;
  };
  expect(openList.items).toHaveLength(2);
  expect(openList.counts.open).toBe(2);
  expect(openList.truncated).toBe(false);

  const filtered = (await call('inbox_list', { kind: 'rule_proposal', source: 'rules_audit', limit: 1 })).result
    ?.structuredContent as { items: InboxItem[]; truncated: boolean };
  expect(filtered.items.map((item) => item.id)).toEqual([added.item.id]);
  expect(filtered.truncated).toBe(false);

  // Owner approves the proposal.
  const resolved = (
    await call('inbox_resolve', {
      id: added.item.id,
      status: 'approved',
      note: 'Approved for next maintenance cycle.',
    })
  ).result?.structuredContent as { item: InboxItem; updated: boolean };
  expect(resolved.updated).toBe(true);
  expect(resolved.item.status).toBe('approved');
  expect(resolved.item.note).toBe('Approved for next maintenance cycle.');
  expect(resolved.item.resolved_at).not.toBeNull();

  // Exact repeat is idempotent (updated: false).
  const repeat = (
    await call('inbox_resolve', {
      id: added.item.id,
      status: 'approved',
      note: 'Approved for next maintenance cycle.',
    })
  ).result?.structuredContent as { item: InboxItem; updated: boolean };
  expect(repeat.updated).toBe(false);

  // Approved items show up under status='approved' and drop from briefSummary().
  const approvedList = (await call('inbox_list', { status: 'approved' })).result?.structuredContent as {
    items: InboxItem[];
    counts: Record<string, number>;
  };
  expect(approvedList.items.map((item) => item.id)).toEqual([added.item.id]);
  expect(approvedList.counts).toMatchObject({ open: 1, approved: 1 });
  expect(store.briefSummary(second.item.created_at)).toEqual({
    open_count: 1,
    by_kind: { suggestion: 0, rule_candidate: 0, rule_proposal: 0, owner_action: 1 },
    items: [
      {
        id: second.item.id,
        kind: 'owner_action',
        source: 'security_recheck',
        title: 'Rotate synthetic external token',
        created_at: second.item.created_at,
      },
    ],
  });
});

it('tells the brief a suggestion once, and what waits for the owner until it is settled', () => {
  const { store } = setup();
  const [monday, tuesday] = [new Date('2026-12-21T16:00:00Z'), new Date('2026-12-22T16:00:00Z')];
  const add = (kind: InboxItem['kind'], at: Date) =>
    store.add({ kind, source: 'ci_health', title: `Synthetic ${kind}`, detail: 'Synthetic.', evidence: '' }, at).item;
  const suggestion = add('suggestion', monday);
  const action = add('owner_action', monday);
  add('rule_candidate', tuesday);
  const titles = (since: Date) => store.briefSummary(since.toISOString()).items.map(({ id }) => id);
  expect(titles(monday).sort()).toEqual([suggestion.id, action.id].sort());
  expect(titles(tuesday)).toEqual([action.id]);
  expect(store.briefSummary(tuesday.toISOString())).toMatchObject({
    open_count: 1,
    by_kind: { suggestion: 0, rule_candidate: 0, rule_proposal: 0, owner_action: 1 },
  });
  // The suggestion stays open for the runs that follow it up.
  expect(store.list({ status: 'open', kind: 'suggestion', limit: 20 }).items.map(({ id }) => id)).toEqual([
    suggestion.id,
  ]);
});

it('restricts automation callers to triaged and done resolutions and refuses unknown ids', async () => {
  const { store, call } = setup('automation');
  const added = store.add({
    kind: 'rule_candidate',
    source: 'ci_health',
    title: 'Check repeated workflow error',
    detail: 'Candidate collected during CI health check.',
    evidence: 'run #42',
  }).item;

  // Automation cannot approve or dismiss via MCP schema or direct store call.
  const deniedApprove = await call('inbox_resolve', { id: added.id, status: 'approved' });
  expect(deniedApprove.error !== undefined || deniedApprove.result?.isError === true).toBe(true);
  expect(() => store.resolve({ id: added.id, status: 'dismissed' }, 'automation')).toThrow(/triaged or done/);

  // Automation CAN triage and mark done.
  const triaged = (
    await call('inbox_resolve', { id: added.id, status: 'triaged', note: 'Merged into weekly proposal.' })
  ).result?.structuredContent as { item: InboxItem; updated: boolean };
  expect(triaged.updated).toBe(true);
  expect(triaged.item.status).toBe('triaged');

  const done = (await call('inbox_resolve', { id: added.id, status: 'done' })).result?.structuredContent as {
    item: InboxItem;
    updated: boolean;
  };
  expect(done.updated).toBe(true);
  expect(done.item.status).toBe('done');

  const missing = await call('inbox_resolve', {
    id: '00000000-0000-4000-8000-000000000000',
    status: 'triaged',
  });
  expect(missing.result?.isError || missing.error !== undefined).toBe(true);
  expect(() => store.resolve({ id: '00000000-0000-4000-8000-000000000000', status: 'triaged' }, 'automation')).toThrow(
    'Inbox item not found.',
  );
});

it('prunes resolved rows before open rows when exceeding MAX_INBOX_ITEMS', () => {
  const store = new AgentInboxStore(createTestWorkStorage());
  const base = Date.parse('2026-10-01T00:00:00Z');
  const first = store.add(
    { kind: 'suggestion', source: 'doc_upkeep', title: 'Old resolved item', detail: 'd', evidence: '' },
    new Date(base),
  ).item;
  store.resolve({ id: first.id, status: 'done' }, 'owner', new Date(base + 1000));
  for (let i = 0; i < MAX_INBOX_ITEMS; i++) {
    store.add(
      { kind: 'suggestion', source: 'doc_upkeep', title: `Open item ${String(i)}`, detail: 'd', evidence: '' },
      new Date(base + (i + 2) * 1000),
    );
  }
  const all = store.list({ status: 'all', limit: 50 });
  expect(all.counts.open).toBe(MAX_INBOX_ITEMS);
  expect(all.counts.done).toBe(0);
  expect(all.truncated).toBe(true);
});
