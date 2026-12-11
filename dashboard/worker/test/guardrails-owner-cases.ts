/**
 * The guardrails tests of the owner on Home, Newsletter's Notion operations and the owner's commands. guardrails.test.ts
 * registers them, so its check that the guardrails answered every refusal code counts their answers too.
 */
import { describe, expect, it } from 'vitest';
import { cappedUntil, parseCommand } from '../src/guardrails/command.ts';
import { HOME_PATH } from '../src/guardrails/schema.ts';
import type { Item } from '../src/items/schema.ts';
import { OpQueue } from '../src/op-queue.ts';
import type { PasskeyPurpose } from '../src/passkeys.ts';
import { platformOps } from '../src/platform-ops-client.ts';
import { PlatformOpsKey } from '../src/platform-ops-key.ts';
import {
  audit,
  checkIn,
  draft,
  harness,
  HOUR,
  MINUTE,
  newItem,
  request,
  ROUND,
  setSwitches,
  switches,
  TEST_REGISTRY,
  type Harness,
} from './guardrails-fixture.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';
import { CONFIG, FakeDaemon } from './platform-daemon.ts';
import {
  policyOf,
  ready,
  code,
  run,
  fresh,
  queueStep,
  escalate,
  end,
  read,
  approve,
  planOf,
} from './guardrails-steps.ts';

/** The owner on Home, Newsletter's Notion operations and the owner's commands. */
export function ownerCases(): void {
  // ---- 4.2 #7: the owner on Home --------------------------------------------------------------------------------

  /** A Home request's passkey proof, if any, and its time when not the default. */
  interface Signed {
    proof?: string;
    now?: number;
  }

  describe('the owner on Home', () => {
    /** An item with a runtime proposal (synthetic_pause, 3 hours), its round ended. */
    async function proposed(h: Harness): Promise<Item> {
      const lease = await checkIn(h);
      const item = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_slow'),
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
        { rule: 'R-mail-hero-47' },
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      return item;
    }

    /** Home's decision on `item` with request `n` (its etag now) and `proof`. */
    const decide = (
      h: Harness,
      item: Item,
      n: number,
      decision: JsonObject,
      { proof, now = ROUND + HOUR }: Signed = {},
    ) =>
      h.guard.decide(
        'home',
        {
          request_id: request(n),
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          decision: decision as never,
          ...(proof === undefined ? {} : { proof }),
        },
        now,
      );
    const setSwitch = (
      h: Harness,
      n: number,
      setting: string,
      value: string,
      { proof, now = ROUND + HOUR }: Signed = {},
    ) =>
      h.guard.setSwitch(
        'home',
        { request_id: request(n), setting, value, ...(proof === undefined ? {} : { proof }) },
        now,
      );
    const clear = (h: Harness, n: number, incident: string, { proof, now = ROUND + HOUR }: Signed = {}) =>
      h.guard.clearIncident(
        'home',
        { request_id: request(n), incident, ...(proof === undefined ? {} : { proof }) },
        now,
      );

    it('approves with a passkey proof for exactly the option, spent only once every other check passed', async () => {
      const h = await ready();
      const item = await proposed(h);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      const approval = { kind: 'approve', plan_id, fingerprint };
      const purpose = { kind: 'approve' as const, item: item.id, plan_id, fingerprint };
      expect(code(await decide(h, item, 1, approval))).toBe('passkey_required');
      expect(code(await decide(h, item, 2, approval, { proof: 'not-a-proof' }))).toBe('proof_unknown');
      // A proof for another purpose does not fit and is spent by the check: it cannot be replayed for this one.
      const other = await h.proofs.issue({ ...purpose, kind: 'home_op' });
      expect(code(await decide(h, item, 3, approval, { proof: other }))).toBe('purpose_mismatch');
      expect(code(await decide(h, item, 4, approval, { proof: other }))).toBe('proof_used');
      const late = await h.proofs.issue(purpose, ROUND + HOUR);
      expect(code(await decide(h, item, 5, approval, { proof: late }))).toBe('proof_expired');
      // A refusal before the proof's turn leaves it unspent.
      const proof = await h.proofs.issue(purpose);
      const checks = h.proofs.checks.length;
      expect(code(await decide(h, item, 6, { ...approval, fingerprint: '0'.repeat(32) }, { proof }))).toBe(
        'plan_changed',
      );
      expect(h.proofs.checks).toHaveLength(checks);
      const input = {
        request_id: request(7),
        item_id: item.id,
        etag: fresh(h, item.number).etag,
        decision: approval as never,
        proof,
      };
      const approved = await h.guard.decide('home', input, ROUND + HOUR);
      expect(approved).toMatchObject({
        ok: true,
        item: { state: 'in_progress' },
        run_id: expect.stringMatching(/^op-/) as string,
      });
      expect(h.proofs.checks.at(-1)).toEqual(purpose);
      expect(h.readRows("SELECT via, request_id, op FROM ops_runs WHERE kind = 'run'")).toEqual([
        { via: 'home', request_id: request(7), op: 'synthetic_pause' },
      ]);
      // The same request answers its first result and runs nothing more; Home's writes count towards none of the owner's caps.
      expect(await h.guard.decide('home', input, ROUND + HOUR + MINUTE)).toEqual(approved);
      expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
      expect(h.readRows('SELECT class FROM ops_requests WHERE request_id = ?', request(7))).toEqual([
        { class: 'exempt' },
      ]);
      // What the inbox refuses (the item no longer needs the owner) is refused before a fresh proof is spent.
      const again = await h.proofs.issue(purpose);
      const before = h.proofs.checks.length;
      expect(code(await decide(h, item, 8, approval, { proof: again, now: ROUND + 2 * HOUR }))).toBe(
        'invalid_transition',
      );
      expect(h.proofs.checks).toHaveLength(before);
    });

    it('takes a proof only from Home, and any decision on a security item there', async () => {
      const h = await ready();
      const item = await proposed(h);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      const proof = await h.proofs.issue({ kind: 'approve', item: item.id, plan_id, fingerprint });
      expect(
        code(
          await h.guard.decide(
            'ops_owner',
            {
              request_id: request(1),
              item_id: item.id,
              etag: item.etag,
              decision: { kind: 'approve', plan_id, fingerprint, token: await read(h, item) },
              proof,
            },
            ROUND + HOUR,
          ),
        ),
      ).toBe('invalid_input');
      expect(code(await decide(h, item, 2, { kind: 'owner_done' }))).toBe('ok');
      expect(h.guard.homeItem(item.id)).toMatchObject({ ok: true, security: false, approvable: [], incidents: [] });
      expect(code(h.guard.homeItem('M-0'))).toBe('invalid_input');
      expect(code(h.guard.homeItem('M-999'))).toBe('item_not_found');
    });

    it('lowers a switch at once and raises one only with a proof for that switch and value', async () => {
      const h = await ready();
      expect(await setSwitch(h, 1, 'agent_mode', 'read_only')).toMatchObject({
        ok: true,
        switch: {
          name: 'agent_mode',
          value: 'read_only',
          stored: { value: 'read_only', via: 'home', reason: 'owner' },
          blocked_by: [],
        },
      });
      expect(code(await setSwitch(h, 2, 'agent_mode', 'allow_t1'))).toBe('passkey_required');
      const wrong = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'read_only' });
      expect(code(await setSwitch(h, 3, 'agent_mode', 'allow_t1', { proof: wrong }))).toBe('purpose_mismatch');
      const proof = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
      const raised = await setSwitch(h, 4, 'agent_mode', 'allow_t1', { proof });
      expect(raised).toMatchObject({
        ok: true,
        switch: { value: 'allow_t1', stored: { value: 'allow_t1', via: 'home' } },
      });
      expect(await setSwitch(h, 4, 'agent_mode', 'allow_t1', { proof })).toEqual(raised);
      expect(code(await setSwitch(h, 5, 'mcp_command', 'off'))).toBe('ok');
      expect(code(await setSwitch(h, 6, 'mcp_command', 'allow', { proof }))).toBe('proof_used');
      expect(code(await setSwitch(h, 7, 'agent_mode', 'allow'))).toBe('invalid_input');
      expect(
        code(
          await h.guard.setSwitch(
            'ops_owner',
            { request_id: request(8), setting: 'agent_mode', value: 'off' },
            ROUND + HOUR,
          ),
        ),
      ).toBe('connection_not_allowed');
      expect(
        audit(h)
          .filter((row) => row.via === 'home')
          .map((row) => [row.op, row.params, row.result]),
      ).toEqual([
        ['switch', '{"agent_mode":"read_only"}', 'ok'],
        ['switch', '{}', 'passkey_required'],
        ['switch', '{}', 'purpose_mismatch'],
        ['switch', '{"agent_mode":"allow_t1"}', 'ok'],
        ['switch', '{"mcp_command":"off"}', 'ok'],
        ['switch', '{}', 'proof_used'],
      ]);
    });

    it('keeps a switch down while an incident that lowered it is open, until the owner clears it with a proof', async () => {
      const h = await ready();
      expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 2 * HOUR))).toBe('out_of_window');
      expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 3 * HOUR))).toBe('out_of_window');
      expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', via: 'system' });
      const now = ROUND + 4 * HOUR;
      const up = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
      expect(code(await setSwitch(h, 1, 'agent_mode', 'allow_t1', { proof: up, now }))).toBe('incident_open');
      expect(h.guard.homeFacts(now).switches).toMatchObject([
        { name: 'agent_mode', value: 'read_only', blocked_by: ['out_of_window'] },
        { name: 'mcp_command', blocked_by: [] },
      ]);
      expect(code(await clear(h, 2, 'agent_cap', { now }))).toBe('incident_not_found');
      expect(code(await clear(h, 3, 'out_of_window', { now }))).toBe('passkey_required');
      expect(code(await clear(h, 4, 'elsewhere', { now }))).toBe('invalid_input');
      const proof = await h.proofs.issue({ kind: 'clear_incident', incident: 'out_of_window' });
      expect(await clear(h, 5, 'out_of_window', { proof, now })).toEqual({ ok: true, incident: 'out_of_window' });
      expect(h.guard.switches.incidents()).toEqual({});
      // The switch's proof was not spent by the incident's refusal.
      expect(await setSwitch(h, 6, 'agent_mode', 'allow_t1', { proof: up, now })).toMatchObject({
        ok: true,
        switch: { value: 'allow_t1' },
      });
      expect(code(await h.guard.clearIncident('ops', { request_id: request(7), incident: 'out_of_window' }, now))).toBe(
        'connection_not_allowed',
      );
    });

    it('tells the passkeys which of Home’s actions could take a proof now', async () => {
      const h = await ready();
      const item = await proposed(h);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      const open = (purpose: PasskeyPurpose, now = ROUND + HOUR) => h.guard.purposeOpen(purpose, now);
      expect(open({ kind: 'approve', item: item.id, plan_id, fingerprint })).toBe(true);
      expect(open({ kind: 'home_op', item: item.id, plan_id, fingerprint })).toBe(false);
      expect(open({ kind: 'approve', item: item.id, plan_id, fingerprint: '0'.repeat(32) })).toBe(false);
      expect(open({ kind: 'approve', item: 'M-999', plan_id, fingerprint })).toBe(false);
      // An item outside the security class whose condition is not critical closes without a proof.
      expect(h.guard.decideNeedsProof(fresh(h, item.number))).toBe(false);
      expect(open({ kind: 'decide', item: item.id, decision: 'close' })).toBe(false);
      expect(code(await setSwitch(h, 1, 'agent_mode', 'read_only'))).toBe('ok');
      expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' })).toBe(true);
      expect(open({ kind: 'switch', setting: 'agent_mode', value: 'read_only' })).toBe(false);
      expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow' })).toBe(false);
      expect(open({ kind: 'switch', setting: 'synthetic_switch', value: 'off' })).toBe(false);
      expect(open({ kind: 'clear_incident', incident: 'out_of_window' })).toBe(false);
      expect(open({ kind: 'undo', change: 'op-missing' })).toBe(false);
      // An incident open (a second late check-in opens it): it may be cleared, and the switch it holds down may not go up.
      expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 2 * HOUR))).toBe('out_of_window');
      expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 3 * HOUR))).toBe('out_of_window');
      expect(open({ kind: 'clear_incident', incident: 'out_of_window' }, ROUND + 4 * HOUR)).toBe(true);
      expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' }, ROUND + 4 * HOUR)).toBe(false);
      // Purposes that are not the guardrails' are not theirs to refuse.
      expect(open({ kind: 'quota_plan', value: 'paid' })).toBe(true);
    });

    it("undoes a change in effect, Home's own too, and lists what it can undo", async () => {
      const h = await ready();
      h.store.storage.sql.exec(
        `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
        VALUES ('op-home-made', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
        ROUND,
        request(90),
        ROUND + HOUR,
      );
      expect(h.guard.homeFacts(ROUND).changes).toMatchObject([
        { id: 'op-home-made', op: 'shed', undo: 'home', undoable: true },
      ]);
      const undo = (n: number, change_id: string, proof?: string) =>
        h.guard.undoChange('home', { request_id: request(n), change_id, ...(proof ? { proof } : {}) }, ROUND + MINUTE);
      // Undoing the shed relaxes the guard: the owner's passkey proof for exactly this change.
      expect(h.guard.purposeOpen({ kind: 'undo', change: 'op-home-made' }, ROUND + MINUTE)).toBe(true);
      expect(code(await undo(5, 'op-home-made'))).toBe('passkey_required');
      const other = await h.proofs.issue({ kind: 'undo', change: 'op-other' });
      expect(code(await undo(6, 'op-home-made', other))).toBe('purpose_mismatch');
      const proof = await h.proofs.issue({ kind: 'undo', change: 'op-home-made' });
      expect(await undo(1, 'op-home-made', proof)).toMatchObject({ ok: true, applied: 'undo' });
      expect(h.readRows("SELECT via, undo_of FROM ops_runs WHERE kind = 'undo'")).toEqual([
        { via: 'home', undo_of: 'op-home-made' },
      ]);
      expect(h.guard.purposeOpen({ kind: 'undo', change: 'op-home-made' }, ROUND + MINUTE)).toBe(false);
      expect(code(await undo(2, 'op-home-made'))).toBe('change_not_found');
      expect(code(await undo(3, 'not a change'))).toBe('invalid_input');
      expect(
        code(
          await h.guard.undoChange('ops_owner', { request_id: request(4), change_id: 'op-home-made' }, ROUND + MINUTE),
        ),
      ).toBe('connection_not_allowed');
    });
  });

  // ---- 4.2 #8: the owner's commands -----------------------------------------------------------------------------

  // ---- DESIGN 4.1: Newsletter's two Notion operations --------------------------------------------------------

  describe("Newsletter's Notion operations", () => {
    const SIGNAL = 'newsletter_side_effect_unknown';
    /** Unknown Notion writes alone, as Fleet reports them; one that has a delivery among them; one an older Fleet sent. */
    const NOTION_ONLY = { count: 3, delivery: 0, notion: 3 };
    const WITH_DELIVERY = { count: 3, delivery: 1, notion: 2 };
    const UNCLASSIFIED = { count: 3 };
    /** The synthetic policy with both operations and, for the item, the read-back (or the retry's proposal) before the owner's rule. */
    const notionPolicy =
      (proposal: boolean) =>
      (value: JsonObject): void => {
        listAt(value, 'ops').push(
          {
            agent_per_day: 5,
            app: 'newsletter',
            effects: [],
            op: 'newsletter_notion_reconcile',
            tier: 'T1',
            undo: 'idempotent',
          },
          {
            agent_per_day: 4,
            app: 'newsletter',
            effects: [],
            op: 'newsletter_notion_retry',
            tier: 'T2',
            undo: 'manual',
          },
        );
        const disposition = proposal
          ? {
              hint: 'Synthetic: retry the replica writes.',
              kind: 't2_proposal',
              max_attempts: 3,
              op: 'newsletter_notion_retry',
            }
          : {
              kind: 't1_op',
              max_attempts: 3,
              op: 'newsletter_notion_reconcile',
              then: { hint: 'Synthetic: read the replica.', plan: 'code_change' },
              verify: { expect: 'cleared' },
            };
        listAt(value, 'rules').push(
          {
            app: 'newsletter',
            disposition,
            id: 'R-newsletter-41',
            security: false,
            signals: [SIGNAL],
            source: 'newsletter',
          },
          {
            app: 'newsletter',
            disposition: { hint: 'Synthetic: the owner checks the records.', kind: 'needs_owner', plan: 'owner_only' },
            id: 'R-newsletter-42',
            security: false,
            signals: [SIGNAL],
            source: 'newsletter',
          },
        );
      };

    /** One step of the operation queue on `h`'s ledger through Home's real signed client to a fake daemon holding the key. */
    async function daemonOf(h: Harness): Promise<{ daemon: FakeDaemon; step: (now: number) => Promise<void> }> {
      let clock = ROUND;
      const daemon = new FakeDaemon(() => clock);
      const key = new PlatformOpsKey(h.store.storage);
      const made = await key.current(ROUND);
      await daemon.install(made.key_id, made.public_key);
      const none = () => Promise.reject(new Error('not in this test'));
      const queue = new OpQueue({
        storage: h.store.storage,
        readRows: h.readRows,
        registry: TEST_REGISTRY,
        env: {} as never,
        inbox: h.items,
        status: () => null,
        home: { start: none, resume: none, shed: none, unshed: none },
        policy: () => h.state,
        switches: h.guard.switches,
        platform: platformOps({ config: CONFIG, signer: key, registry: TEST_REGISTRY, fetcher: daemon.fetch }),
      });
      return {
        daemon,
        step: async (now) => {
          clock = now;
          await queue.step(now);
        },
      };
    }

    it('runs the read-back only on a batch of Notion writes alone, with no parameter, signed to the daemon', async () => {
      const h = await ready(notionPolicy(false));
      const lease = await checkIn(h);
      const notion = newItem(h, SIGNAL, { app: 'newsletter', metrics: NOTION_ONLY });
      const outcome = await run(h, lease, notion, { rule: 'R-newsletter-41', op: 'newsletter_notion_reconcile' });
      expect(outcome).toMatchObject({ ok: true, kind: 'run' });
      // No verdict, target or until: the engine settles each write by its sync key.
      expect(h.readRows('SELECT app, op, tier, target, until, params, state FROM ops_runs')).toEqual([
        {
          app: 'newsletter',
          op: 'newsletter_notion_reconcile',
          tier: 'T1',
          target: null,
          until: null,
          params: '{}',
          state: 'queued',
        },
      ]);
      const { daemon, step } = await daemonOf(h);
      await step(ROUND + 2 * MINUTE);
      expect(daemon.runs()).toMatchObject([{ op_id: 'newsletter_notion_reconcile', params: {} }]);
      expect(daemon.operations.size).toBe(1);
      // A batch with a delivery among it, or one that does not say, matches the owner's rule instead: no operation runs.
      for (const [object, metrics] of [
        ['with-delivery', WITH_DELIVERY],
        ['unclassified', UNCLASSIFIED],
      ] as const) {
        const other = newItem(h, SIGNAL, { app: 'newsletter', object, metrics });
        expect(
          code(await run(h, lease, other, { rule: 'R-newsletter-41', op: 'newsletter_notion_reconcile' })),
          object,
        ).toBe('rule_mismatch');
        expect(
          code(await run(h, lease, other, { rule: 'R-newsletter-42', op: 'newsletter_notion_reconcile' })),
          object,
        ).toBe('rule_mismatch');
      }
      expect(h.readRows<{ n: number }>('SELECT COUNT(*) AS n FROM ops_runs')[0]?.n).toBe(1);
    });

    it('runs the forced retry only once the owner approved its proposal, and never on a batch with a delivery', async () => {
      const h = await ready(notionPolicy(true));
      const lease = await checkIn(h);
      const notion = newItem(h, SIGNAL, { app: 'newsletter', metrics: NOTION_ONLY });
      const plan = draft({ type: 'runtime_op', op: 'newsletter_notion_retry', target: 'newsletter', params: {} }, [{}]);
      expect(
        await run(h, lease, notion, {
          rule: 'R-newsletter-41',
          op: 'newsletter_notion_retry',
          now: ROUND + MINUTE,
          plan,
        }),
      ).toMatchObject({ ok: true, kind: 'proposal' });
      const { daemon, step } = await daemonOf(h);
      await step(ROUND + 2 * MINUTE);
      expect(daemon.received).toEqual([]);
      const other = newItem(h, SIGNAL, { app: 'newsletter', object: 'with-delivery', metrics: WITH_DELIVERY });
      expect(
        code(
          await run(h, lease, other, {
            rule: 'R-newsletter-41',
            op: 'newsletter_notion_retry',
            now: ROUND + MINUTE,
            plan,
          }),
        ),
      ).toBe('rule_mismatch');
      await end(h, lease, ROUND + 3 * MINUTE);
      const proposed = fresh(h, notion.number);
      const { plan_id, fingerprint } = planOf(proposed).recommendation;
      expect(planOf(proposed).recommendation).toMatchObject({
        type: 'runtime_op',
        op: 'newsletter_notion_retry',
        target: 'newsletter',
        params: {},
      });
      expect(code(await approve(h, proposed, { plan_id, fingerprint }, 1))).toBe('ok');
      expect(h.readRows("SELECT via, op, tier, params, state FROM ops_runs WHERE kind = 'run'")).toEqual([
        { via: 'ops_owner', op: 'newsletter_notion_retry', tier: 'T2', params: '{}', state: 'queued' },
      ]);
      await step(ROUND + HOUR + MINUTE);
      expect(daemon.runs()).toMatchObject([{ op_id: 'newsletter_notion_retry', params: {} }]);
    });
  });

  describe("the owner's commands", () => {
    const command = (h: Harness, n: number, value: JsonObject, now = ROUND) =>
      h.guard.command('ops_owner', { request_id: request(n), command: value }, now);

    it('answers a replayed command that made a run with that run, records it once, and the queue sends it once', async () => {
      const h = await ready();
      const input = { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 };
      const first = await command(h, 1, input);
      expect(first).toMatchObject({
        ok: true,
        applied: 'synthetic_hold',
        run_id: expect.stringMatching(/^op-/) as string,
      });
      expect(await command(h, 1, input, ROUND + MINUTE)).toEqual(first);
      expect(h.readRows('SELECT count(*) AS n FROM ops_runs WHERE request_id = ?', request(1))).toEqual([{ n: 1 }]);
      expect(audit(h).filter((row) => row.op === 'synthetic_hold')).toHaveLength(1);
      expect(await queueStep(h, ROUND + 2 * MINUTE)).toEqual([first.ok ? first.run_id : null]);
    });

    it("runs a whitelisted pause until an absolute time, capped by the lower of the operation's bound and the pause cap", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'ops_command').pause_max_hours = 9;
      });
      expect(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 40 })).toMatchObject(
        {
          ok: true,
          until: ROUND + 9 * HOUR,
        },
      );
      const wide = await ready((value) => {
        at(policyOf(value), 'ops_command').pause_max_hours = 30;
      });
      expect(
        await command(wide, 1, {
          kind: 'tighten',
          app: 'mail-hero',
          op: 'synthetic_pause',
          until: '2026-12-30T00:00:00Z',
        }),
      ).toMatchObject({ ok: true, until: ROUND + 20 * HOUR });
      expect(
        await command(wide, 2, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 }, ROUND + MINUTE),
      ).toMatchObject({ ok: true, until: ROUND + MINUTE + 2 * HOUR });
      expect(
        code(
          await command(
            wide,
            3,
            { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', until: '2026-11-28T09:00:00Z' },
            ROUND + MINUTE,
          ),
        ),
      ).toBe('invalid_input');
      expect(
        wide.guard.briefFacts(ROUND + MINUTE).changes.map((change) => [change.op, change.until, change.undo]),
      ).toEqual([
        ['synthetic_pause', ROUND + 20 * HOUR, 'expires'],
        ['synthetic_hold', ROUND + MINUTE + 2 * HOUR, 'expires'],
      ]);
    });

    it('never shortens the pause in force: a sooner end of the same operation is refused, a later one replaces it', async () => {
      const h = await ready();
      const hold = (n: number, hours: number, now: number) =>
        command(h, n, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours }, now);
      const first = await hold(1, 9, ROUND);
      expect(first).toMatchObject({ ok: true, until: ROUND + 9 * HOUR });
      // Queued: the app would take the sooner end in place of the pause, a loosening only Home's undo makes.
      expect(code(await hold(2, 2, ROUND + MINUTE))).toBe('pause_in_force');
      // Ended at the app, which answered its own end of the pause: in force until then.
      h.guard.ledger.dispatch(first.ok ? (first.run_id ?? '') : '', {
        state: 'succeeded',
        next_at: null,
        calls: 1,
        sends: 1,
        code: null,
        started_at: ROUND + 2 * MINUTE,
        finished_at: ROUND + 2 * MINUTE,
        effect_until: ROUND + 9 * HOUR,
        counters: {},
      });
      expect(code(await hold(3, 2, ROUND + HOUR))).toBe('pause_in_force');
      expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
      // A later end of the same operation lengthens it.
      expect(await hold(4, 12, ROUND + HOUR)).toMatchObject({ ok: true, until: ROUND + 13 * HOUR });
      // Once no pause of it is in force, any end tightens again (on the next UTC day: the app's cap is spent).
      const next = Date.parse('2026-11-29T00:10:00Z');
      expect(await hold(5, 1, next)).toMatchObject({ ok: true, until: next + HOUR });
      expect(
        audit(h)
          .filter((row) => row.op === 'synthetic_hold')
          .map((row) => row.result),
      ).toEqual(['ok', 'pause_in_force', 'pause_in_force', 'ok', 'ok']);
    });

    it("refuses an approval or an agent's run that would end a pause in force sooner", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_app_per_day = 6;
        listAt(value, 'rules').push({
          app: 'mail-hero',
          disposition: {
            hours: 3,
            kind: 't1_op',
            max_attempts: 2,
            op: 'synthetic_hold',
            then: { hint: 'Synthetic: read the step that failed.', plan: 'code_change' },
            verify: { expect: 'cleared' },
          },
          id: 'R-mail-hero-48',
          security: false,
          signals: ['synthetic_lag'],
          source: 'mail-hero',
        });
      });
      const lease = await checkIn(h);
      const slow = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_slow'),
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
        { rule: 'R-mail-hero-47' },
      );
      // The owner already paused both operations for longer through the connection.
      for (const [n, op] of [
        [1, 'synthetic_pause'],
        [2, 'synthetic_hold'],
      ] as const) {
        const paused = await command(h, n, { kind: 'tighten', app: 'mail-hero', op, hours: 8 }, ROUND + 2 * MINUTE);
        expect(paused).toMatchObject({ ok: true });
      }
      // The agent's three-hour hold would end the owner's eight-hour one early.
      const lag = newItem(h, 'synthetic_lag');
      expect(
        code(await run(h, lease, lag, { rule: 'R-mail-hero-48', op: 'synthetic_hold', now: ROUND + 3 * MINUTE })),
      ).toBe('pause_in_force');
      expect(fresh(h, lag.number).state).toBe('new');
      await end(h, lease, ROUND + 4 * MINUTE);
      // So would the approved three-hour pause: the approval is not recorded and the item still needs the owner.
      const { plan_id, fingerprint } = planOf(slow).recommendation;
      expect(code(await approve(h, slow, { plan_id, fingerprint }, 3))).toBe('pause_in_force');
      expect(fresh(h, slow.number).state).toBe('needs_owner');
      expect(h.readRows("SELECT op, until FROM ops_runs WHERE kind = 'run' ORDER BY op")).toEqual([
        { op: 'synthetic_hold', until: ROUND + 2 * MINUTE + 8 * HOUR },
        { op: 'synthetic_pause', until: ROUND + 2 * MINUTE + 8 * HOUR },
      ]);
    });

    it('refuses an operation outside the whitelist, one not yet offered, one only Home takes and one outside the catalog', async () => {
      const h = await ready();
      expect(code(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'backup_now', hours: 1 }))).toBe(
        'not_whitelisted',
      );
      expect(code(await command(h, 2, { kind: 'tighten', app: 'dashboard', op: 'synthetic_refresh', hours: 1 }))).toBe(
        'not_yet_available',
      );
      // A usage window takes its end, as any tightening.
      expect(code(await command(h, 3, { kind: 'usage_window' }))).toBe('invalid_input');
      expect(await command(h, 4, { kind: 'tighten', app: 'dashboard', op: 'synthetic_switch', hours: 1 })).toEqual({
        ok: false,
        code: 'home_only',
        home_path: HOME_PATH,
      });
      // That request lowered the command switch; as the owner raised it again on Home:
      expect(switches(h).mcp_command?.value).toBe('read_only');
      setSwitches(h, 'allow_t1', 'allow');
      expect(code(await command(h, 5, { kind: 'tighten', app: 'mail-hero', op: 'drop_everything', hours: 1 }))).toBe(
        'op_unknown',
      );
    });

    it("registers Home's window of expected usage by its own kind, capped like a tightening, while the policy offers it", async () => {
      const window = (value: JsonObject): void => {
        listAt(value, 'ops').push({
          agent_per_day: 1,
          app: 'home',
          effects: [],
          op: 'usage_window',
          tier: 'T1',
          undo: 'expires',
          until_max_hours: 72,
        });
        listAt(at(at(value, 'policy'), 'ops_command'), 'ops').push({ app: 'home', op: 'usage_window' });
      };
      const h = await ready(window);
      expect(await command(h, 1, { kind: 'usage_window', hours: 2 })).toMatchObject({
        ok: true,
        applied: 'usage_window',
        until: ROUND + 2 * HOUR,
      });
      // Capped at the lower of the operation's 72 hours and the policy's pause cap.
      expect(await command(h, 2, { kind: 'usage_window', hours: 100 }, ROUND + MINUTE)).toMatchObject({
        ok: true,
        until: ROUND + MINUTE + 20 * HOUR,
      });
      expect(
        h.readRows("SELECT app, op, via, item, until FROM ops_runs WHERE op = 'usage_window' ORDER BY at"),
      ).toEqual([
        { app: 'home', op: 'usage_window', via: 'ops_owner', item: null, until: ROUND + 2 * HOUR },
        { app: 'home', op: 'usage_window', via: 'ops_owner', item: null, until: ROUND + MINUTE + 20 * HOUR },
      ]);
      expect(code(await command(h, 3, { kind: 'usage_window', hours: 2, app: 'dashboard' }))).toBe('invalid_input');
      // Planned in the policy, it is not offered yet.
      const planned = await ready((value) => {
        window(value);
        Object.assign(listAt(value, 'ops').at(-1) as JsonObject, { planned: true });
      });
      expect(code(await command(planned, 1, { kind: 'usage_window', hours: 2 }))).toBe('not_yet_available');
    });

    it('undoes a change made through a connection, never one made on Home, and only a shed so far', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      expect(
        code(await run(h, lease, newItem(h, 'synthetic_load'), { rule: 'R-mail-hero-44', op: 'shed', now: ROUND })),
      ).toBe('ok');
      const [change] = h.guard.briefFacts(ROUND).changes;
      const undone = await command(h, 2, { kind: 'undo', change_id: change?.id ?? '' }, ROUND + MINUTE);
      expect(undone).toMatchObject({ ok: true, applied: 'undo' });
      expect(h.guard.briefFacts(ROUND + MINUTE).changes).toEqual([]);
      expect(h.readRows("SELECT kind, undo_of, state, next_at FROM ops_runs WHERE kind = 'undo'")).toEqual([
        { kind: 'undo', undo_of: change?.id, state: 'queued', next_at: ROUND + MINUTE },
      ]);
      expect(code(await command(h, 3, { kind: 'undo', change_id: change?.id ?? '' }, ROUND + 2 * MINUTE))).toBe(
        'change_not_found',
      );
      // An ops.catalog.v1 pause has no undo the queue can run yet: it stays in effect, and says so.
      expect(
        code(
          await command(
            h,
            1,
            { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 },
            ROUND + 2 * MINUTE,
          ),
        ),
      ).toBe('ok');
      const [pause] = h.guard.briefFacts(ROUND + 2 * MINUTE).changes;
      expect(code(await command(h, 5, { kind: 'undo', change_id: pause?.id ?? '' }, ROUND + 3 * MINUTE))).toBe(
        'not_yet_available',
      );
      expect(h.guard.briefFacts(ROUND + 3 * MINUTE).changes.map((entry) => entry.op)).toEqual(['synthetic_hold']);
      h.store.storage.sql.exec(
        `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
        VALUES ('op-home-made', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
        ROUND,
        request(90),
        ROUND + HOUR,
      );
      expect(await command(h, 4, { kind: 'undo', change_id: 'op-home-made' }, ROUND + 3 * MINUTE)).toEqual({
        ok: false,
        code: 'home_only',
        home_path: HOME_PATH,
      });
    });

    it('takes only lowering a switch while the command switch is read-only, and nothing while it is off', async () => {
      const h = await ready();
      setSwitches(h, 'allow_t1', 'read_only');
      expect(code(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 }))).toBe(
        'switch_read_only',
      );
      expect(code(await command(h, 2, { kind: 'switch', switch: 'agent_mode', to: 'off' }))).toBe('ok');
      expect(switches(h).agent_mode).toMatchObject({ value: 'off', via: 'ops_owner' });
      expect(code(await command(h, 3, { kind: 'switch', switch: 'mcp_command', to: 'off' }))).toBe('ok');
      expect(code(await command(h, 4, { kind: 'switch', switch: 'agent_mode', to: 'off' }))).toBe('switch_off');
      expect(code(await h.guard.ownerItem('ops_owner', 'M-1', ROUND))).toBe('switch_off');
    });

    it('never raises a switch through a connection', async () => {
      const h = await harness();
      setSwitches(h, 'read_only', 'allow');
      expect(await command(h, 1, { kind: 'switch', switch: 'agent_mode', to: 'allow_t1' })).toEqual({
        ok: false,
        code: 'home_only',
        home_path: HOME_PATH,
      });
      expect(switches(h).agent_mode?.value).toBe('read_only');
      expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    });

    it("names only synthetic operations in the harness's whitelist and Home-only list", async () => {
      const section = (await harness()).state.policy?.policy;
      const named = [...(section?.ops_command.ops ?? []), ...(section?.home_only.ops ?? [])];
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((entry) => !entry.op.startsWith('synthetic_'))).toEqual([]);
    });

    it('parses only the closed commands and caps an end', () => {
      expect(parseCommand({ kind: 'switch', switch: 'agent_mode', to: 'allow' })).toBeNull();
      expect(
        parseCommand({ kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 2, until: '2026-11-28T00:00:00Z' }),
      ).toBeNull();
      expect(parseCommand({ kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 1.5 })).toBeNull();
      expect(parseCommand({ kind: 'owner_question', app: 'mail-hero', note: 'a​b' })).toBeNull();
      expect(parseCommand({ kind: 'undo', change_id: 'op-1', extra: 1 })).toBeNull();
      expect(cappedUntil({ hours: 5 }, 3, 0)).toBe(3 * HOUR);
      expect(cappedUntil({ at: -1 }, 3, 0)).toBeNull();
    });
  });
}
