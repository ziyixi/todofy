/**
 * Home's reader of OPS_POLICY (src/ops-policy.ts) on synthetic policies only (test/ops-policy-fixture.ts): the
 * generator's exact serialization and hash, the closed shapes and generic bounds, the size, the cross-check with the
 * registry, the effective switch values, and what the inbox and the brief take from it. Every refusal is the one fixed
 * code and carries no value.
 */
import { describe, expect, it } from 'vitest';
import { DispositionSchema, RuleSchema } from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import { fieldRules } from '@ziyixi/proto/wire-json';
import { SPEAK_REASONS } from '../src/items/brief.ts';
import { NO_EVIDENCE, type Item } from '../src/items/schema.ts';
import {
  applicableRule,
  briefPolicy,
  canonicalJson,
  crossCheck,
  decodeOpsPolicy,
  effectiveAgentMode,
  encodeOpsPolicy,
  effectiveCommandSwitch,
  inboxPolicy,
  joinOpsPolicy,
  loadOpsPolicy,
  loopOf,
  OPS_POLICY_CHUNK_BYTES,
  OPS_POLICY_CHUNK_NAMES,
  OPS_POLICY_ENCODED_MAX_BYTES,
  OPS_POLICY_ERROR,
  OPS_POLICY_MAX_BYTES,
  OPS_POLICY_UNUSED,
  parseOpsPolicy,
  POLICY_INVALID,
  POLICY_INVALID_CODE,
  POLICY_MISSING,
  policyConditions,
  PROMPT_MAX,
  rulesFor,
  securityOf,
  splitOpsPolicy,
  type AgentMode,
  type CommandSwitch,
  type OpsPolicy,
  type PolicyState,
} from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import { at, compile, content, edited, listAt, POLICY_RAW, type Json, type JsonObject } from './ops-policy-fixture.ts';

const DAY = 86_400_000;
const NONE: ReadonlySet<string> = new Set();

/** An inbox item of `app` and `code` with `metrics` as its evidence, as the inbox's policy reads it. */
function target(app: string, code: string, metrics: Record<string, number>): Pick<Item, 'app' | 'code' | 'evidence'> {
  return { app, code, evidence: { ...NO_EVIDENCE, metrics } };
}

async function parsed(raw = POLICY_RAW, registry: RegistryDef = REGISTRY): Promise<OpsPolicy> {
  return parseOpsPolicy(raw, registry);
}

const bytes = (text: string): number => new TextEncoder().encode(text).byteLength;

/** Refused with exactly the fixed code, whatever was wrong. */
async function refused(raw: string, registry: RegistryDef = REGISTRY, what?: string): Promise<void> {
  const error = await parseOpsPolicy(raw, registry).catch((caught: unknown) => caught);
  expect(error, what).toBeInstanceOf(Error);
  expect((error as Error).message, what).toBe(OPS_POLICY_ERROR);
  expect(Object.keys(error as Error), what).toEqual([]);
}

type Path = (string | number)[];
/** The value to put at a path; none removes what is there. A last key '+' appends to the list. */
type Put = [path: Path, to?: Json];

const puts =
  (list: Put[]) =>
  (value: JsonObject): void => {
    for (const [path, to] of list) {
      const key = path.at(-1);
      const above = path.slice(0, -1);
      if (key === '+') listAt(value, ...above).push(to ?? null);
      else if (typeof key === 'number') listAt(value, ...above)[key] = to ?? null;
      else if (to === undefined) Reflect.deleteProperty(at(value, ...above), key ?? '');
      else at(value, ...above)[key ?? ''] = to;
    }
  };
/** Every one of these alone is refused. */
async function eachRefused(list: Put[]): Promise<void> {
  for (const one of list) await refused(await edited(puts([one])), REGISTRY, JSON.stringify(one));
}
const parsedWith = async (...list: Put[]): Promise<OpsPolicy> => parsed(await edited(puts(list)));

const disposition = (index: number, key: string): Path => ['rules', index, 'disposition', key];

/** The text of the synthetic policy with `count` rules more, each with a hint of `length` letters. */
const padded = (count: number, length: number): Promise<string> =>
  edited((value) => {
    const rules = listAt(value, 'rules');
    for (let n = 0; n < count; n++) {
      rules.push({
        id: `R-mail-hero-${String(100 + n)}`,
        app: 'mail-hero',
        source: 'mail-hero',
        security: false,
        signals: [`synthetic_${String(n)}`],
        disposition: { kind: 'needs_owner', plan: 'code_change', hint: 'S'.repeat(length) },
      });
    }
  });

/** The registry with `change` applied to its operation `entry`/`id`. */
function registryWith(entry: string, id: string, change: Partial<OperationDef>): RegistryDef {
  return {
    ...REGISTRY,
    operations: REGISTRY.operations.map((operation) =>
      operation.entry === entry && operation.id === id ? { ...operation, ...change } : operation,
    ),
  };
}

describe('the compiled form', () => {
  it("reads the generator's own output of the synthetic documents", async () => {
    const policy = await parsed();
    expect(policy.status).toBe('draft');
    expect(policy.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(policy.policy.retention).toEqual({ audit_days: 210, closed_item_days: 190 });
    expect(policy.policy.speak.light).toEqual(['new_critical', 'home_tick_stale']);
    expect(policy.ops.map((entry) => [entry.app, entry.op, entry.until_max_hours, entry.planned])).toEqual([
      ['mail-hero', 'backup_now', null, false],
      ['mail-hero', 'shed', 36, false],
      ['storage', 'restore_trash', null, false],
      ['home', 'synthetic_refresh', null, true],
      ['synthetic-infra', 'synthetic_repair', null, true],
    ]);
    expect(policy.ops[1]?.expected_signals).toEqual([{ source: 'mail-hero', code: 'guard_shed' }]);
    expect(policy.rules.map((entry) => entry.id)).toEqual([
      'R-mail-hero-41',
      'R-mail-hero-42',
      'R-mail-hero-43',
      'R-home-41',
      'R-home-42',
      'R-home-43',
      'R-storage-41',
    ]);
    // Python wrote 72.5 and 5e-05; Home reads both, and writes them again the same way.
    expect(policy.rules[1]?.conditions).toEqual([
      { metric: 'percent', op: 'lt', value: 72.5 },
      { metric: 'ratio', op: 'gt', value: 0.00005 },
    ]);
    expect(policy.rules[0]?.disposition).toEqual({
      kind: 't1_op',
      op: 'backup_now',
      op_app: null,
      hours: null,
      verify: { expect: 'decreased', metric: 'synthetic_age' },
      expected_signals: [],
      max_attempts: 1,
      then: { plan: 'code_change', hint: "Synthetic: read the backup job's last step.", ops: [] },
    });
    expect(canonicalJson(JSON.parse(POLICY_RAW))).toBe(POLICY_RAW);
  });

  it("writes numbers as Python's json.dumps does, and refuses what it cannot write exactly", () => {
    const cases: [number, string][] = [
      [0, '0'],
      [-7, '-7'],
      [12, '12'],
      [0.5, '0.5'],
      [-0.25, '-0.25'],
      [72.5, '72.5'],
      [123.456, '123.456'],
      [0.0001, '0.0001'],
      [0.00005, '5e-05'],
      [1.5e-7, '1.5e-07'],
      [1e-10, '1e-10'],
      [1000000000000000.5, '1000000000000000.5'],
      [0.1 + 0.2, '0.30000000000000004'],
    ];
    for (const [value, written] of cases) expect(canonicalJson(value), String(value)).toBe(written);
    for (const value of [Number.NaN, Infinity, 2 ** 53, -(2 ** 60)])
      expect(() => canonicalJson(value), String(value)).toThrow(OPS_POLICY_ERROR);
    expect(canonicalJson({ b: [1, 'x'], a: { d: null, c: true } })).toBe('{"a":{"c":true,"d":null},"b":[1,"x"]}');
  });

  it('accepts an edit only with the hash of its content', async () => {
    const shorter = await edited(puts([[['policy', 'lease', 'max_minutes'], 9]]));
    expect((await parsed(shorter)).policy.lease.max_minutes).toBe(9);
    // The old hash on new content, a hash of other content, an upper-case or missing one.
    await refused(POLICY_RAW.replace('"max_minutes":17', '"max_minutes":9'));
    const other = JSON.parse(shorter) as JsonObject;
    await refused(canonicalJson({ ...(JSON.parse(POLICY_RAW) as JsonObject), sha256: other.sha256 ?? null }));
    const sha = (JSON.parse(POLICY_RAW) as JsonObject).sha256 as string;
    await refused(POLICY_RAW.replace(sha, sha.toUpperCase()));
    await refused(canonicalJson(content()));
  });

  it("refuses any text but the generator's serialization", async () => {
    const value = JSON.parse(POLICY_RAW) as JsonObject;
    for (const text of [
      JSON.stringify(value, null, 1),
      `${POLICY_RAW}\n`,
      ` ${POLICY_RAW}`,
      // Another key order, an escaped letter, a duplicate key JSON.parse would silently merge.
      JSON.stringify({ version: value.version, ...value }),
      POLICY_RAW.replace('"backup_now"', '"\\u0062ackup_now"'),
      POLICY_RAW.replace('{"ops":', '{"ops":[],"ops":'),
      POLICY_RAW.replace('"value":72.5', '"value":72.50'),
      POLICY_RAW.replace('"max_minutes":17', '"max_minutes":17.0'),
      '',
      'null',
      '[]',
      '{}',
      'not json',
    ])
      await refused(text);
  });

  it('refuses a policy over the size bound, and reads one just under it', async () => {
    // About 670 bytes a rule: this many fill all but a few KiB of the 256 KiB bound.
    const UNDER_COUNT = 380;
    const under = await padded(UNDER_COUNT, 500);
    expect(bytes(under)).toBeLessThanOrEqual(OPS_POLICY_MAX_BYTES);
    expect((await parsed(under)).rules).toHaveLength(UNDER_COUNT + 7);
    const over = await padded(UNDER_COUNT + 20, 500);
    expect(bytes(over)).toBeGreaterThan(OPS_POLICY_MAX_BYTES);
    await refused(over);
  });
});

describe('closed shapes and generic bounds', () => {
  it('refuses an unknown or a missing field at every level', async () => {
    const closed: Path[] = [
      [],
      ['policy'],
      ['policy', 'windows'],
      ['policy', 'windows', 'ops_round'],
      ['policy', 'health'],
      ['policy', 'home_only'],
      ['policy', 'ops_command', 'ops', 0],
      ['ops', 0],
      ['ops', 1, 'expected_signals', 0],
      ['rules', 0],
      ['rules', 0, 'disposition'],
      ['rules', 0, 'disposition', 'verify'],
      ['rules', 0, 'disposition', 'then'],
      ['rules', 1, 'conditions', 0],
    ];
    await eachRefused(closed.map((path) => [[...path, 'synthetic_extra'], 1]));
    await eachRefused([
      [['rules']],
      [['reserved_apps']],
      [['policy', 'speak']],
      [['policy', 'retention', 'audit_days']],
      [['ops', 0, 'agent_per_day']],
      [['rules', 2, 'security']],
      [disposition(2, 'hint')],
    ]);
  });

  it('refuses a value of the wrong type or format', async () => {
    await eachRefused([
      [['version'], 2],
      [['status'], 'live'],
      [['policy', 'time_zone'], 'Nowhere/Synthetic'],
      [['policy', 'time_zone'], '../etc'],
      [['policy', 'cap_day'], 'weekly'],
      [['policy', 'windows', 'ops_round', 'at', 0], '24:00'],
      [['policy', 'windows', 'duet_light', 'at', '+'], '13:15'],
      [['policy', 'lease', 'max_minutes'], 0],
      [['policy', 'lease', 'max_minutes'], 1_000_001],
      [['policy', 'lease', 'max_minutes'], 2.5],
      [['policy', 'lease', 'max_minutes'], '17'],
      [['policy', 'owner_caps', 'total'], -1],
      [['policy', 'retention', 'closed_item_days'], 0],
      [['policy', 'shelve_max_days'], true],
      // A default never lets the agent or the commands act.
      [['policy', 'defaults', 'agent_mode'], 'allow_t1'],
      [['policy', 'defaults', 'mcp_command'], 'allow'],
      [['policy', 'speak', 'full', '+'], 'synthetic_reason'],
      [['policy', 'speak', 'light'], []],
      [['policy', 'home_only', 'guarded_paths', '+'], '/absolute/path'],
      [['policy', 'home_only', 'effects', '+'], 'Synthetic Effect'],
      [['ops', 0, 'op'], 'Backup'],
      [['ops', 0, 'app'], 'Mail Hero'],
      [['ops', 0, 'tier'], 'T3'],
      [['ops', 0, 'undo'], 'never'],
      [['ops', 0, 'until_max_hours'], 4],
      [['ops', 1, 'until_max_hours']],
      [['ops', 3, 'planned'], false],
      [['ops', 1, 'expected_signals'], []],
      [['rules', 0, 'id'], 'R mail hero'],
      [['rules', 0, 'security'], 'no'],
      [['rules', 0, 'signals'], []],
      [['rules', 0, 'conditions'], []],
      [['rules', 0, 'source'], '**'],
      [disposition(0, 'kind'), 't3_op'],
      [['rules', 0, 'disposition', 'verify', 'expect'], 'cleared'],
      [['rules', 0, 'disposition', 'verify', 'metric']],
      [['rules', 0, 'disposition', 'then', 'ops'], ['backup_now']],
      [['rules', 0, 'disposition', 'then', 'hint'], 'two\nlines'],
      [disposition(2, 'plan'), 'runtime_op'],
      [['rules', 1, 'conditions', 0, 'op'], 'between'],
      [disposition(1, 'criteria'), []],
      [disposition(1, 'validity_days'), 0],
    ]);
  });
});

describe("the connections' grants", () => {
  it('reads the grant length and each dated connection as its UTC midnight, and none when absent', async () => {
    expect((await parsed()).policy.health).not.toHaveProperty('grant_days');
    expect((await parsed()).policy.health.connections_granted).toEqual({});
    const dated = await parsedWith(
      [['policy', 'health', 'grant_days'], 365],
      [['policy', 'health', 'connections_granted'], { main: '2026-11-10', ops_owner: '2026-12-03' }],
    );
    expect(dated.policy.health.grant_days).toBe(365);
    expect(dated.policy.health.connections_granted).toEqual({
      main: Date.parse('2026-11-10T00:00:00Z'),
      ops_owner: Date.parse('2026-12-03T00:00:00Z'),
    });
  });

  it('refuses an unknown connection, a date that does not exist, another shape or a grant of no days', async () => {
    const granted: Json[] = [
      { other: '2026-12-03' },
      { ops: '2026-02-31' },
      { ops: '2026-12-3' },
      { ops: '2026-12-03T00:00:00Z' },
      { ops: 20261203 },
      ['2026-12-03'],
      null,
    ];
    await eachRefused([
      ...granted.map((to): Put => [['policy', 'health', 'connections_granted'], to]),
      [['policy', 'health', 'grant_days'], 0],
    ]);
  });
});

describe("the scheduled runs' instructions", () => {
  const PROMPTS = {
    ops_round: '## 步骤\n\n1. 先签到。',
    duet_full: '1. 调用 `ops_brief`。',
    duet_light: '1. 调用 `ops_brief`，只读。',
  };

  it('reads none from a policy without them, and the three prompts from one with them', async () => {
    expect((await parsed()).prompts).toBeNull();
    expect((await parsedWith([['prompts'], PROMPTS])).prompts).toEqual(PROMPTS);
  });

  it('refuses a missing or an unknown prompt, and one that is empty, too long, or holds a control or invisible character', async () => {
    const bad: Record<string, Json>[] = [
      { ops_round: PROMPTS.ops_round, duet_full: PROMPTS.duet_full },
      { ...PROMPTS, fix_run: 'x' },
      { ...PROMPTS, ops_round: '' },
      { ...PROMPTS, ops_round: '字'.repeat(PROMPT_MAX + 1) },
      { ...PROMPTS, duet_full: 'a\u0007b' },
      { ...PROMPTS, duet_light: 'a\u200bb' },
      { ...PROMPTS, duet_light: 7 },
    ];
    await eachRefused(bad.map((prompts) => [['prompts'], prompts]));
    const longest = await parsedWith([['prompts'], { ...PROMPTS, ops_round: '字'.repeat(PROMPT_MAX) }]);
    expect(longest.prompts?.ops_round).toHaveLength(PROMPT_MAX);
  });
});

describe('the cross-check with the registry', () => {
  it("refuses a declared operation whose tier, undo or timed bound is not the app's, and a shed that is not the guard", async () => {
    await refused(POLICY_RAW, registryWith('mail-hero', 'backup_now', { tier: 'T2' }));
    await refused(POLICY_RAW, registryWith('mail-hero', 'backup_now', { undo: 'manual' }));
    await refused(POLICY_RAW, registryWith('mail-hero', 'shed', { until_max_hours: 12 }));
    await refused(POLICY_RAW, registryWith('mail-hero', 'shed', { method: 'run_op' }));
    await refused(POLICY_RAW, registryWith('mail-hero', 'backup_now', { method: 'set_guard' }));
    await eachRefused([[['ops', 2, 'tier'], 'T1']]);
    // A planned operation the registry declares is held to the declaration too.
    const planned: Put = [['ops', 0, 'planned'], true];
    await refused(await edited(puts([planned, [['ops', 0, 'tier'], 'T2']])));
    expect((await parsedWith(planned)).ops[0]?.planned).toBe(true);
  });

  it('refuses an operation the registry lacks unless it is planned, and an app without an entry for anything but a planned one', async () => {
    const typo = {
      app: 'mail-hero',
      op: 'synthetic_typo',
      tier: 'T1',
      undo: 'idempotent',
      agent_per_day: 1,
      effects: [],
    };
    await eachRefused([
      [['ops', 3, 'planned']],
      [['ops', 4, 'planned']],
      [['ops', '+'], typo],
      [['ops', '+'], at(content(), 'ops', 0)],
      [['ops', 1, 'expected_signals', 0, 'source'], 'synthetic-elsewhere'],
    ]);
  });

  it('refuses rules of unknown apps or sources, Home sources outside Home, and operations they cannot name', async () => {
    await eachRefused([
      [['rules', 0, 'app'], 'synthetic-unknown'],
      [['rules', 0, 'source'], 'synthetic-unknown'],
      [['rules', 0, 'source'], 'dashboard'],
      [['rules', 0, 'source'], '*'],
      [['rules', 1, 'id'], 'R-mail-hero-41'],
      [disposition(0, 'op'), 'synthetic_missing'],
      [disposition(0, 'expected_signals'), [{ source: 'synthetic-elsewhere', code: 'guard_shed' }]],
      [['policy', 'ops_command', 'ops', '+'], { app: 'watch', op: 'shed' }],
      [['policy', 'home_only', 'ops', '+'], { app: 'storage', op: 'scan_sizes' }],
    ]);
    // A T2 operation, an operation on another app, and a runtime plan of a T1 operation.
    for (const list of [
      [
        [disposition(0, 'op'), 'restore_trash'],
        [disposition(0, 'op_app'), 'storage'],
      ],
      [
        [disposition(6, 'op'), 'backup_now'],
        [disposition(6, 'op_app'), 'mail-hero'],
      ],
      [
        [['rules', 0, 'disposition', 'then', 'plan'], 'runtime_op'],
        [['rules', 0, 'disposition', 'then', 'ops'], ['backup_now']],
      ],
    ] as Put[][])
      await refused(await edited(puts(list)), REGISTRY, JSON.stringify(list));
    // A runtime plan may name a T2 operation of its own app.
    const runtime = { kind: 'needs_owner', plan: 'runtime_op', ops: ['restore_trash'] };
    const { hint = null } = at(content(), 'rules', 6, 'disposition');
    const plan = await parsedWith([['rules', 6, 'disposition'], { ...runtime, hint }]);
    expect(plan.rules[6]?.disposition).toMatchObject(runtime);
  });

  it('reads the reserved apps, and refuses one that an operation or a rule names, a Home source, an app Home reaches or Home', async () => {
    expect((await parsed()).reserved_apps).toEqual(['synthetic-reserved']);
    expect((await parsedWith([['reserved_apps'], []])).reserved_apps).toEqual([]);
    const names = ['mail-hero', 'storage', 'synthetic-infra', 'dashboard', 'cloudflare', 'home', 'watch', '*'];
    await eachRefused([
      ...names.map((name): Put => [['reserved_apps'], [name]]),
      [['reserved_apps'], ['synthetic-reserved', 'synthetic-reserved']],
      [['reserved_apps'], 'synthetic-reserved'],
    ]);
  });

  it("bounds a rule's lists by the agent's view of a rule in dashboard.ops.v1, so Home answers every rule it takes", async () => {
    const codes = (n: number): Json[] => Array.from({ length: n }, (_, i) => `synthetic_code_${String(i)}`);
    const conditions = (n: number): Json[] =>
      Array.from({ length: n }, (_, i) => ({ metric: 'percent', op: 'lt', value: i }));
    const lists: [Path, Parameters<typeof fieldRules>[0], (n: number) => Json[]][] = [
      [['rules', 0, 'signals'], RuleSchema.field.signals, codes],
      [['rules', 1, 'explained_by'], RuleSchema.field.explainedBy, codes],
      [['rules', 1, 'conditions'], RuleSchema.field.conditions, conditions],
      [disposition(1, 'criteria'), DispositionSchema.field.criteria, codes],
    ];
    for (const [path, field, make] of lists) {
      const max = fieldRules(field).maxItems;
      expect(max).toBeGreaterThan(0);
      await expect(parsedWith([path, make(max)])).resolves.toBeDefined();
      await eachRefused([[path, make(max + 1)]]);
    }
  });

  it('checks the same way as a function of the parsed policy, and needs a registry with Home in it', async () => {
    const policy = await parsed();
    expect(() => {
      crossCheck(policy, REGISTRY);
    }).not.toThrow();
    expect(() => {
      crossCheck(policy, { ...REGISTRY, entries: REGISTRY.entries.filter((entry) => entry.status.type !== 'self') });
    }).toThrow(OPS_POLICY_ERROR);
  });
});

describe('what Home takes from it', () => {
  const states = async (): Promise<Record<'missing' | 'invalid' | 'draft' | 'approved', PolicyState>> => {
    const draft = await parsed();
    const approved = await parsedWith([['status'], 'approved']);
    return {
      missing: POLICY_MISSING,
      invalid: POLICY_INVALID,
      draft: { status: 'draft', policy: draft },
      approved: { status: 'approved', policy: approved },
    };
  };

  it('caps the agent mode and the command switch by the state of the policy', async () => {
    const all = await states();
    const agent: [keyof typeof all, AgentMode | undefined, AgentMode][] = [
      ['missing', undefined, 'off'],
      ['missing', 'allow_t1', 'off'],
      ['invalid', 'read_only', 'off'],
      ['draft', undefined, 'off'],
      ['draft', 'allow_t1', 'read_only'],
      ['draft', 'read_only', 'read_only'],
      ['draft', 'off', 'off'],
      ['approved', undefined, 'off'],
      ['approved', 'allow_t1', 'allow_t1'],
      ['approved', 'read_only', 'read_only'],
    ];
    for (const [state, stored, effective] of agent)
      expect(effectiveAgentMode(all[state], stored), `${state} ${String(stored)}`).toBe(effective);
    const command: [keyof typeof all, CommandSwitch | undefined, CommandSwitch][] = [
      ['missing', undefined, 'read_only'],
      ['missing', 'allow', 'read_only'],
      ['invalid', 'off', 'off'],
      ['draft', undefined, 'off'],
      ['draft', 'allow', 'allow'],
      ['approved', 'allow', 'allow'],
      ['approved', 'read_only', 'read_only'],
    ];
    for (const [state, stored, effective] of command)
      expect(effectiveCommandSwitch(all[state], stored), `${state} ${String(stored)}`).toBe(effective);
    // A policy whose default is read-only lets the agent read until the owner raises it.
    const readOnly = await parsedWith([['policy', 'defaults', 'agent_mode'], 'read_only'], [['status'], 'approved']);
    expect(effectiveAgentMode({ status: 'approved', policy: readOnly })).toBe('read_only');
  });

  it("gives the inbox its bounds and each harmless rule's validity, and none without a valid policy", async () => {
    const { draft, approved, missing, invalid } = await states();
    expect(inboxPolicy(missing)).toBeNull();
    expect(inboxPolicy(invalid)).toBeNull();
    const bounds = inboxPolicy(approved);
    expect(bounds).toMatchObject({
      status: 'approved',
      closed_item_ms: 190 * DAY,
      audit_ms: 210 * DAY,
      attempt_window_ms: 9 * DAY,
      shelve_max_ms: 6 * DAY,
    });
    expect(inboxPolicy(draft)?.status).toBe('draft');
    // The synthetic capacity rule is harmless only while percent < 72.5 and ratio > 5e-05; else R-mail-hero-43 applies.
    const within = target('mail-hero', 'synthetic_capacity', { percent: 50, ratio: 0.001 });
    expect(bounds?.harmlessMs('R-mail-hero-42', within, NONE)).toBe(11 * DAY);
    expect(bounds?.harmlessMs('R-mail-hero-42', { ...within, code: 'synthetic_backup_late' }, NONE)).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-42', { ...within, app: 'watch' }, NONE)).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-43', within, NONE)).toBeNull();
    expect(bounds?.harmlessMs(undefined, within, NONE)).toBeNull();
  });

  it('applies the first rule whose conditions hold, so a harmless verdict needs its bound to hold on the item', async () => {
    const policy = await parsed();
    const bounds = inboxPolicy({ status: 'draft', policy });
    const capacity = (metrics: Record<string, number>) => target('mail-hero', 'synthetic_capacity', metrics);
    expect(applicableRule(policy, capacity({ percent: 50, ratio: 0.001 }), NONE)?.id).toBe('R-mail-hero-42');
    // The bound fails (either side, or at the bound itself), or a metric it reads is missing: the owner's rule applies.
    for (const metrics of [
      { percent: 95, ratio: 0.001 },
      { percent: 50, ratio: 0.00001 },
      { percent: 72.5, ratio: 0.001 },
      { percent: 50 },
      {},
    ]) {
      expect(applicableRule(policy, capacity(metrics), NONE)?.id, JSON.stringify(metrics)).toBe('R-mail-hero-43');
      expect(bounds?.harmlessMs('R-mail-hero-42', capacity(metrics), NONE), JSON.stringify(metrics)).toBeNull();
    }
    // A metric named like an object's own property is still only the item's.
    expect(applicableRule(policy, capacity({ ratio: 0.001, constructor: 1 }), NONE)?.id).toBe('R-mail-hero-43');
    expect(applicableRule(policy, target('mail-hero', 'synthetic_unknown', {}), NONE)).toBeNull();
    // An app's own rules first, then the any-app rules.
    expect(applicableRule(policy, target('watch', 'synthetic_unreachable', {}), NONE)?.id).toBe('R-home-41');
  });

  it('refuses explaining codes on a rule whose disposition is not a harmless verdict', async () => {
    // A rule the agent's verdict on another item could switch on or off would give the same operation a second budget.
    await eachRefused([0, 2, 6].map((index) => [['rules', index, 'explained_by'], ['synthetic_capacity']]));
    await expect(parsedWith([['rules', 1, 'explained_by'], ['synthetic_backup_late']])).resolves.toBeDefined();
  });

  it('applies a rule with explaining codes only while one of them is an open item of the same source', async () => {
    // Synthetic: the capacity signal is harmless for 4 days while a synthetic backup item is open, before the bounded rule.
    const policy = await parsed(
      await edited((value) => {
        listAt(value, 'rules').splice(1, 0, {
          id: 'R-mail-hero-44',
          app: 'mail-hero',
          source: 'mail-hero',
          security: false,
          signals: ['synthetic_capacity'],
          explained_by: ['synthetic_backup_late'],
          disposition: { kind: 'harmless', criteria: ['synthetic_explained'], validity_days: 4 },
        });
      }),
    );
    const bounds = inboxPolicy({ status: 'approved', policy });
    const over = target('mail-hero', 'synthetic_capacity', { percent: 95, ratio: 0.001 });
    expect(bounds?.harmlessMs('R-mail-hero-44', over, new Set(['synthetic_backup_late']))).toBe(4 * DAY);
    expect(bounds?.harmlessMs('R-mail-hero-44', over, NONE)).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-44', over, new Set(['synthetic_other']))).toBeNull();
    expect(applicableRule(policy, over, NONE)?.id).toBe('R-mail-hero-43');
    // While the explaining item is open the earlier rule wins, even where the bounded rule's bound holds too.
    const within = target('mail-hero', 'synthetic_capacity', { percent: 50, ratio: 0.001 });
    expect(bounds?.harmlessMs('R-mail-hero-42', within, new Set(['synthetic_backup_late']))).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-42', within, NONE)).toBe(11 * DAY);
  });

  it('refuses a harmless rule behind an earlier unconditional rule of the same signal', async () => {
    const policy = await parsed(
      await edited((value) => {
        listAt(value, 'rules').splice(1, 0, {
          id: 'R-mail-hero-45',
          app: 'mail-hero',
          source: 'mail-hero',
          security: false,
          signals: ['synthetic_backup_late'],
          disposition: { kind: 'harmless', criteria: ['synthetic_unreachable_rule'], validity_days: 3 },
        });
      }),
    );
    const late = target('mail-hero', 'synthetic_backup_late', {});
    expect(applicableRule(policy, late, NONE)?.id).toBe('R-mail-hero-41');
    expect(inboxPolicy({ status: 'approved', policy })?.harmlessMs('R-mail-hero-45', late, NONE)).toBeNull();
  });

  it('names the scheduled loop a harmless rule hands its items to, and refuses one on any other rule', async () => {
    // Synthetic: the capacity rule's items within its bound go to a loop of the owner's project.
    const policy = await parsedWith([disposition(1, 'handler'), 'synthetic_loop']);
    const within = target('mail-hero', 'synthetic_capacity', { percent: 50, ratio: 0.001 });
    const over = target('mail-hero', 'synthetic_capacity', { percent: 95, ratio: 0.001 });
    expect(applicableRule(policy, within, NONE)?.disposition).toEqual({
      kind: 'harmless',
      criteria: ['metric_bound'],
      validity_days: 11,
      handler: 'synthetic_loop',
    });
    expect(loopOf(policy, within, NONE)).toBe('synthetic_loop');
    // Outside the bound the owner's rule applies, which names no loop; nor does a harmless rule without one.
    expect(loopOf(policy, over, NONE)).toBeNull();
    expect(loopOf(await parsed(), within, NONE)).toBeNull();
    const brief = briefPolicy({ status: 'approved', policy }, 33 * 60_000);
    expect(brief.loop?.(within, NONE)).toBe('synthetic_loop');
    expect(brief.loop?.(over, NONE)).toBeNull();
    expect(briefPolicy(POLICY_MISSING, 33 * 60_000).loop?.(within, NONE)).toBeNull();
    // A handler is a harmless rule's alone, and a code.
    await eachRefused([0, 2, 3, 6].map((index) => [disposition(index, 'handler'), 'synthetic_loop']));
    await eachRefused([[disposition(1, 'handler'), 'Synthetic loop']]);
  });

  it("gives the brief its thresholds, lists and security class, and Home's fallbacks without a policy", async () => {
    const { approved, missing } = await states();
    const brief = briefPolicy(approved, 33 * 60_000);
    expect(brief).toMatchObject({
      home_tick_stale_ms: 70 * 60_000,
      brief_unread_ms: 19 * 3_600_000,
      speak: {
        light: ['new_critical', 'home_tick_stale'],
        full: ['owner_action_open', 'new_critical', 'fix_failed', 'home_tick_stale'],
      },
    });
    // By the rule: Home's synthetic gap is a security item, a code with no security words; the any-app rule covers app sources only.
    expect(brief.security('dashboard', 'synthetic_gap')).toBe(true);
    expect(brief.security('mail-hero', 'synthetic_backup_late')).toBe(false);
    expect(brief.security('mail-hero', 'access_token_expiring')).toBe(true);
    expect(securityOf(approved.policy as OpsPolicy, 'watch', 'synthetic_unreachable')).toBe(false);
    expect(securityOf(approved.policy as OpsPolicy, 'dashboard', 'synthetic_unreachable')).toBeNull();
    expect(rulesFor(approved.policy as OpsPolicy, 'mail-hero', 'synthetic_capacity').map((entry) => entry.id)).toEqual([
      'R-mail-hero-42',
      'R-mail-hero-43',
    ]);
    expect(rulesFor(approved.policy as OpsPolicy, 'watch', 'synthetic_unreachable').map((entry) => entry.id)).toEqual([
      'R-home-41',
    ]);
    // A private catalog's entry (or a reserved app) is no public registry entry: the any-app rules leave its items to the owner.
    expect(REGISTRY.entries.some((entry) => entry.id === 'demo-one')).toBe(false);
    expect(rulesFor(approved.policy as OpsPolicy, 'demo-one', 'synthetic_unreachable')).toEqual([]);
    expect(securityOf(approved.policy as OpsPolicy, 'demo-one', 'synthetic_unreachable')).toBeNull();
    const fallback = briefPolicy(missing, 33 * 60_000);
    expect(fallback).toMatchObject({ home_tick_stale_ms: 33 * 60_000, brief_unread_ms: null, speak: null });
    // Without the rules every item is of the security class: none shows more than the policy let it.
    for (const [source, code] of [
      ['dashboard', 'synthetic_gap'],
      ['mail-hero', 'synthetic_backup_late'],
      ['mail-hero', 'access_token_expiring'],
    ]) {
      expect(fallback.security(source ?? '', code ?? ''), code).toBe(true);
    }
    // The speak lists are Home's own reasons, name for name.
    expect(brief.speak?.full.every((reason) => SPEAK_REASONS.includes(reason))).toBe(true);
  });

  it('opens its own item for a missing or invalid policy only', async () => {
    const { draft, missing, invalid } = await states();
    expect(policyConditions(missing)).toEqual([
      { source: 'dashboard', code: POLICY_INVALID_CODE, severity: 'critical', metrics: { missing: 1 } },
    ]);
    expect(policyConditions(invalid)).toEqual([
      { source: 'dashboard', code: POLICY_INVALID_CODE, severity: 'critical', metrics: { missing: 0 } },
    ]);
    expect(policyConditions(draft)).toEqual([]);
  });

  it('loads the secrets into a state, once per value', async () => {
    expect(await loadOpsPolicy({}, REGISTRY)).toBe(POLICY_MISSING);
    expect(await loadOpsPolicy({ OPS_POLICY_00: '' }, REGISTRY)).toBe(POLICY_MISSING);
    expect(await loadOpsPolicy({ OPS_POLICY_00: OPS_POLICY_UNUSED, OPS_POLICY_01: OPS_POLICY_UNUSED }, REGISTRY)).toBe(
      POLICY_MISSING,
    );
    expect(await loadOpsPolicy({ OPS_POLICY_00: '{"synthetic":true}' }, REGISTRY)).toBe(POLICY_INVALID);
    expect(await loadOpsPolicy({ OPS_POLICY_01: POLICY_RAW }, REGISTRY)).toBe(POLICY_INVALID);
    const first = await loadOpsPolicy(splitOpsPolicy(POLICY_RAW), REGISTRY);
    expect(first.status).toBe('draft');
    expect(await loadOpsPolicy({ OPS_POLICY_00: POLICY_RAW }, REGISTRY)).toBe(first);
    expect(
      await loadOpsPolicy(splitOpsPolicy(POLICY_RAW), registryWith('mail-hero', 'backup_now', { tier: 'T2' })),
    ).toBe(POLICY_INVALID);
  });
});

describe('the secrets the policy is deployed as', () => {
  it("stays below Cloudflare's per-variable bound and within the Worker's variables, all parts together the deployed bound", () => {
    expect(OPS_POLICY_CHUNK_BYTES).toBeLessThan(5000);
    expect(OPS_POLICY_CHUNK_NAMES).toHaveLength(24);
    expect(new Set(OPS_POLICY_CHUNK_NAMES).size).toBe(24);
    expect(OPS_POLICY_CHUNK_NAMES.every((name, index) => name === `OPS_POLICY_${String(index).padStart(2, '0')}`)).toBe(
      true,
    );
    expect(OPS_POLICY_ENCODED_MAX_BYTES).toBe(OPS_POLICY_CHUNK_BYTES * OPS_POLICY_CHUNK_NAMES.length);
    expect(OPS_POLICY_MAX_BYTES).toBeGreaterThan(OPS_POLICY_ENCODED_MAX_BYTES);
  });

  it('compresses the compiled text into base64 that expands to it again, about a quarter of its size', async () => {
    const raw = await padded(20, 300);
    const encoded = await encodeOpsPolicy(raw);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(encoded.length).toBeLessThan(bytes(raw) / 2);
    expect(await decodeOpsPolicy(encoded)).toBe(raw);
    const text = `${POLICY_RAW}\u00e9\u5b57`;
    expect(await decodeOpsPolicy(await encodeOpsPolicy(text))).toBe(text);
    // The compiled text itself, as releases deployed it before they compressed it, is read as it is.
    expect(await decodeOpsPolicy(POLICY_RAW)).toBe(POLICY_RAW);
    await expect(encodeOpsPolicy('')).rejects.toThrow(OPS_POLICY_ERROR);
    await expect(encodeOpsPolicy('x'.repeat(OPS_POLICY_MAX_BYTES + 1))).rejects.toThrow(OPS_POLICY_ERROR);
  });

  it('refuses a deployed text that is no base64 of gzip, too long, or that expands past the size bound', async () => {
    const encoded = await encodeOpsPolicy(POLICY_RAW);
    const latin = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
    const gzip = async (data: Uint8Array): Promise<Uint8Array> =>
      new Uint8Array(
        await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(),
      );
    for (const text of [
      '',
      ' ',
      'not base64!',
      encoded.slice(0, -1),
      `${encoded} `,
      encoded.slice(0, 40),
      latin(new TextEncoder().encode('synthetic text, not gzip')),
      'A'.repeat(OPS_POLICY_ENCODED_MAX_BYTES + 4),
      // Not UTF-8 once expanded.
      latin(await gzip(new Uint8Array([0xff, 0xfe, 0x7b]))),
      // Zeros past the size bound, which gzip shrinks to almost nothing.
      latin(await gzip(new Uint8Array(OPS_POLICY_MAX_BYTES + 1))),
    ])
      await expect(decodeOpsPolicy(text)).rejects.toThrow(OPS_POLICY_ERROR);
    expect(await decodeOpsPolicy(latin(await gzip(new Uint8Array(16))))).toBe('\u0000'.repeat(16));
  });

  it('splits a deployed text over one secret into parts of at most the part bound, in order, that join and load again', async () => {
    const raw = await padded(20, 300);
    expect(bytes(raw)).toBeGreaterThan(5120);
    // The compiled text as earlier releases cut it, and compressed as releases cut it now.
    for (const text of [raw, await encodeOpsPolicy(raw)]) {
      const parts = splitOpsPolicy(text);
      expect(Object.keys(parts)).toEqual([...OPS_POLICY_CHUNK_NAMES]);
      const used = OPS_POLICY_CHUNK_NAMES.map((name) => parts[name]).filter((part) => part !== OPS_POLICY_UNUSED);
      expect(used.length).toBe(Math.ceil(bytes(text) / OPS_POLICY_CHUNK_BYTES));
      expect(used.every((part) => bytes(part) <= OPS_POLICY_CHUNK_BYTES)).toBe(true);
      expect(used.slice(0, -1).every((part) => bytes(part) === OPS_POLICY_CHUNK_BYTES)).toBe(true);
      expect(joinOpsPolicy(parts)).toBe(text);
      expect((await loadOpsPolicy(parts, REGISTRY)).policy?.rules).toHaveLength(27);
    }
    // The largest text the deployed bound allows takes every part.
    const largest = 'x'.repeat(OPS_POLICY_ENCODED_MAX_BYTES);
    expect(Object.values(splitOpsPolicy(largest)).every((part) => part.length === OPS_POLICY_CHUNK_BYTES)).toBe(true);
    expect(() => splitOpsPolicy(`${largest}x`)).toThrow(OPS_POLICY_ERROR);
    expect(() => splitOpsPolicy('')).toThrow(OPS_POLICY_ERROR);
  });

  it('cuts at code points, never inside one, counting UTF-8 bytes', () => {
    const text = `${'a'.repeat(OPS_POLICY_CHUNK_BYTES - 1)}\u00e9${'b'.repeat(10)}`;
    const parts = splitOpsPolicy(text);
    expect(parts.OPS_POLICY_00).toBe('a'.repeat(OPS_POLICY_CHUNK_BYTES - 1));
    expect(parts.OPS_POLICY_01).toBe(`\u00e9${'b'.repeat(10)}`);
    expect(joinOpsPolicy(parts)).toBe(text);
  });

  it('refuses a part after an unused one or over the part bound; a missing or stale part fails the policy itself', async () => {
    const raw = await padded(20, 300);
    const parts = splitOpsPolicy(raw);
    expect(() => joinOpsPolicy({ ...parts, OPS_POLICY_01: OPS_POLICY_UNUSED })).toThrow(OPS_POLICY_ERROR);
    expect(() => joinOpsPolicy({ ...parts, OPS_POLICY_01: '' })).toThrow(OPS_POLICY_ERROR);
    expect(() => joinOpsPolicy({ OPS_POLICY_00: 'x'.repeat(OPS_POLICY_CHUNK_BYTES + 1) })).toThrow(OPS_POLICY_ERROR);
    expect(() => joinOpsPolicy({ OPS_POLICY_00: '\u00e9'.repeat(OPS_POLICY_CHUNK_BYTES / 2 + 1) })).toThrow(
      OPS_POLICY_ERROR,
    );
    expect(await loadOpsPolicy({ ...parts, OPS_POLICY_01: OPS_POLICY_UNUSED }, REGISTRY)).toBe(POLICY_INVALID);
    // The last part dropped, a stale part left after it, two parts swapped.
    const last = OPS_POLICY_CHUNK_NAMES.filter((name) => parts[name] !== OPS_POLICY_UNUSED).length - 1;
    const lastName = OPS_POLICY_CHUNK_NAMES[last] ?? 'OPS_POLICY_00';
    const nextName = OPS_POLICY_CHUNK_NAMES[last + 1] ?? 'OPS_POLICY_23';
    for (const broken of [
      { ...parts, [lastName]: OPS_POLICY_UNUSED },
      { ...parts, [nextName]: 'synthetic-stale-part' },
      { ...parts, OPS_POLICY_00: parts.OPS_POLICY_01, OPS_POLICY_01: parts.OPS_POLICY_00 },
    ])
      expect(await loadOpsPolicy(broken, REGISTRY)).toBe(POLICY_INVALID);
  });
});

describe('the compiled fixture', () => {
  it('is what compile() writes for its own content', async () => {
    expect(await compile(content())).toBe(POLICY_RAW);
  });

  it('names only synthetic triggers, Home-only changes and effects, and only synthetic operations in the owner lists', () => {
    // Those names are the private policy's own: the public parser checks them as codes only, so none is ever copied here.
    const value = content();
    const names = [
      ...listAt(value, 'policy', 'auto_read_only', 'agent_mode'),
      ...listAt(value, 'policy', 'auto_read_only', 'mcp_command'),
      ...listAt(value, 'policy', 'home_only', 'changes'),
      ...listAt(value, 'policy', 'home_only', 'effects'),
      ...listAt(value, 'ops').flatMap((_, index) => listAt(value, 'ops', index, 'effects')),
    ];
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toEqual(expect.stringMatching(/^synthetic_/));
    for (const path of [
      ['policy', 'ops_command', 'ops'],
      ['policy', 'home_only', 'ops'],
    ] as const) {
      const refs = listAt(value, ...path);
      expect(refs.length).toBeGreaterThan(0);
      for (const index of refs.keys())
        expect(at(value, ...path, index).op).toEqual(expect.stringMatching(/^synthetic_/));
    }
  });
});
