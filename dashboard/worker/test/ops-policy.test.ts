/**
 * Home's reader of the ops policy (src/ops-policy.ts) on synthetic policies only (test/ops-policy-fixture.ts): the
 * generator's exact serialization and hash, the closed shapes and generic bounds, the size, what a policy made before
 * the errors' cards still carries, the cross-check with the registry, the effective switch values, and what the inbox
 * takes from it. Every refusal is the one fixed code and carries no value.
 */
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  crossCheck,
  effectiveAgentMode,
  effectiveCommandSwitch,
  inboxPolicy,
  OPS_POLICY_ERROR,
  OPS_POLICY_MAX_BYTES,
  parseOpsPolicy,
  POLICY_INVALID,
  POLICY_INVALID_CODE,
  POLICY_MISSING,
  policyConditions,
  PROMPT_MAX,
  type AgentMode,
  type CommandSwitch,
  type OpsPolicy,
  type PolicyState,
} from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import { at, compile, content, edited, listAt, POLICY_RAW, type Json, type JsonObject } from './ops-policy-fixture.ts';

const DAY = 86_400_000;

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

/** The text of the synthetic policy with `count` planned operations more, of about 550 bytes each. */
const padded = (count: number): Promise<string> =>
  edited((value) => {
    const ops = listAt(value, 'ops');
    for (let n = 0; n < count; n++) {
      ops.push({
        app: 'synthetic-infra',
        op: `synthetic_padding_${String(n)}`,
        tier: 'T1',
        undo: 'idempotent',
        agent_per_day: 0,
        planned: true,
        effects: Array.from({ length: 9 }, (_, i) => `synthetic_effect_${String(i)}_${'x'.repeat(28)}`),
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
    expect(policy.policy.fix_run).toEqual({ item_lock_max_minutes: 95, merges_per_day: 1 });
    expect(policy.ops.map((entry) => [entry.app, entry.op, entry.until_max_hours, entry.planned])).toEqual([
      ['mail-hero', 'backup_now', null, false],
      ['mail-hero', 'shed', 36, false],
      ['storage', 'restore_trash', null, false],
      ['home', 'synthetic_refresh', null, true],
      ['synthetic-infra', 'synthetic_repair', null, true],
    ]);
    expect(policy.ops[1]?.expected_signals).toEqual([{ source: 'mail-hero', code: 'guard_shed' }]);
    // Python wrote 72.5 and 5e-05; Home writes both again the same way.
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
    const shorter = await edited(puts([[['policy', 'shelve_max_days'], 4]]));
    expect((await parsed(shorter)).policy.shelve_max_days).toBe(4);
    // The old hash on new content, a hash of other content, an upper-case or missing one.
    await refused(POLICY_RAW.replace('"shelve_max_days":6', '"shelve_max_days":4'));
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
      POLICY_RAW.replace('"shelve_max_days":6', '"shelve_max_days":6.0'),
      '',
      'null',
      '[]',
      '{}',
      'not json',
    ])
      await refused(text);
  });

  it('refuses a policy over the size bound, and reads one just under it', async () => {
    const fits = await padded(420);
    expect(bytes(fits)).toBeGreaterThan(OPS_POLICY_MAX_BYTES * 0.9);
    expect(bytes(fits)).toBeLessThanOrEqual(OPS_POLICY_MAX_BYTES);
    expect((await parsed(fits)).ops).toHaveLength(425);
    const over = await padded(500);
    expect(bytes(over)).toBeGreaterThan(OPS_POLICY_MAX_BYTES);
    await refused(over);
  });
});

describe('closed shapes and generic bounds', () => {
  it('refuses an unknown or a missing field at every level', async () => {
    const closed: Path[] = [
      [],
      ['policy'],
      ['policy', 'fix_run'],
      ['policy', 'health'],
      ['policy', 'owner_caps'],
      ['policy', 'agent_caps'],
      ['policy', 'home_only'],
      ['policy', 'ops_command', 'ops', 0],
      ['ops', 0],
      ['ops', 1, 'expected_signals', 0],
    ];
    await eachRefused(closed.map((path) => [[...path, 'synthetic_extra'], 1]));
    await eachRefused([
      [['ops']],
      [['reserved_apps']],
      [['policy', 'fix_run', 'merges_per_day']],
      [['policy', 'retention', 'audit_days']],
      [['policy', 'agent_caps', 't1_per_day']],
      [['ops', 0, 'agent_per_day']],
    ]);
  });

  it('refuses a value of the wrong type or format', async () => {
    await eachRefused([
      [['version'], 2],
      [['status'], 'live'],
      [['policy', 'time_zone'], 'Nowhere/Synthetic'],
      [['policy', 'time_zone'], '../etc'],
      [['policy', 'cap_day'], 'weekly'],
      [['policy', 'fix_run', 'item_lock_max_minutes'], 0],
      [['policy', 'fix_run', 'item_lock_max_minutes'], 1_000_001],
      [['policy', 'fix_run', 'item_lock_max_minutes'], 2.5],
      [['policy', 'fix_run', 'item_lock_max_minutes'], '17'],
      [['policy', 'owner_caps', 'total'], -1],
      [['policy', 'retention', 'closed_item_days'], 0],
      [['policy', 'shelve_max_days'], true],
      // A default never lets the agent or the commands act.
      [['policy', 'defaults', 'agent_mode'], 'allow_t1'],
      [['policy', 'defaults', 'mcp_command'], 'allow'],
      [['policy', 'auto_read_only', 'agent_mode', '+'], 'Synthetic Trigger'],
      [['policy', 'home_only', 'guarded_paths', '+'], '/absolute/path'],
      [['ops', 0, 'op'], 'Backup'],
      [['ops', 0, 'app'], 'Mail Hero'],
      [['ops', 0, 'tier'], 'T3'],
      [['ops', 0, 'undo'], 'never'],
      [['ops', 0, 'until_max_hours'], 4],
      [['ops', 1, 'until_max_hours']],
      [['ops', 3, 'planned'], false],
      [['ops', 1, 'expected_signals'], []],
    ]);
  });
});

describe("a policy made before the errors' cards", () => {
  /** What the generator writes today and Home reads no more, where the fixture lacks it. */
  const TODAY: Put[] = [
    [['policy', 'debounce'], { checks: 3, codes: [], window_hours: 5 }],
    [['policy', 'fix_run', 'auto_approve'], true],
    [['policy', 'fix_run', 'wake_task'], 'trig_0Synthetic0Task'],
    [['policy', 'health', 'grant_days'], 365],
    [['policy', 'health', 'connections_granted'], { main: '2026-11-10', ops: '2026-11-10', ops_owner: '2026-12-03' }],
    [['prompts'], { ops_round: '合成：巡检。', duet_full: '合成：早报。', duet_light: '合成：午报。' }],
  ];
  /** Every field of the rounds, the rules and the approvals: gone once the generator writes them no more. */
  const RETIRED: Path[] = [
    ['rules'],
    ['policy', 'windows'],
    ['policy', 'lease'],
    ['policy', 'decision_token_minutes'],
    ['policy', 'attempts'],
    ['policy', 'harmless_validity_days'],
    ['policy', 'debounce'],
    ['policy', 'speak'],
    ['policy', 'fix_run', 'ci_failures_max'],
    ['policy', 'fix_run', 'auto_approve'],
    ['policy', 'health', 'agent_missing_after_missed_rounds'],
    ['policy', 'health', 'brief_unread_after_hours'],
    ['policy', 'health', 'home_tick_stale_after_minutes'],
    ['policy', 'owner_caps', 'approve_t2'],
    ['policy', 'owner_caps', 'approve_code_fix'],
    ['policy', 'agent_caps', 'ops_per_round'],
    ['prompts'],
  ];

  it('still parses, and reads the same as one without its rules, windows, lease and round caps', async () => {
    const today = await parsedWith(...TODAY);
    const cards = await parsedWith(...TODAY, ...RETIRED.map((path): Put => [path]));
    expect(cards).toEqual({ ...today, sha256: cards.sha256 });
    expect(cards.sha256).not.toBe(today.sha256);
    // Nothing of the old fields reaches Home: only these are read.
    expect(Object.keys(today).sort()).toEqual([
      'ops',
      'policy',
      'prompts',
      'reserved_apps',
      'sha256',
      'status',
      'version',
    ]);
    expect(today.policy.owner_caps).toEqual({ total: 7, close_or_shelve: 4 });
    expect(today.policy.agent_caps).toEqual({ ops_per_app_per_day: 2, t1_per_day: 9 });
    expect(
      Object.keys(today.policy).filter((key) => RETIRED.some((path) => path.length === 2 && path[1] === key)),
    ).toEqual([]);
    expect(today.prompts).toBeNull();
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

describe('the task a repair wakes', () => {
  const task: (string | number)[] = ['policy', 'fix_run', 'wake_task'];

  it('is optional, and only an id that is safe in a URL', async () => {
    expect((await parsed()).policy.fix_run).not.toHaveProperty('wake_task');
    expect((await parsedWith([task, 'trig_0Synthetic0Task'])).policy.fix_run.wake_task).toBe('trig_0Synthetic0Task');
    const bad: Json[] = [
      '',
      'trig_',
      'trig_short',
      'trig_0Synthetic/fire',
      'task_0Synthetic0Task',
      'trig_é0000000',
      7,
      null,
    ];
    await eachRefused(bad.map((to): Put => [task, to]));
  });
});

describe("the daily report's instructions", () => {
  const brief = '## 步骤\n\n1. 调用 `ops_brief`。';

  it('are none in a policy without them, and the text of one with them', async () => {
    expect((await parsed()).prompts).toBeNull();
    expect((await parsedWith([['prompts'], {}])).prompts).toBeNull();
    expect((await parsedWith([['prompts'], { brief }])).prompts).toEqual({ brief });
  });

  it('are refused beside an unknown one, and when empty, too long, or with a control or invisible character', async () => {
    const bad: Json[] = ['', '字'.repeat(PROMPT_MAX + 1), 'a\u0007b', 'a\u200bb', 7, null];
    await eachRefused([[['prompts'], { brief, fix_run: 'x' }], ...bad.map((to): Put => [['prompts'], { brief: to }])]);
    const longest = await parsedWith([['prompts'], { brief: '字'.repeat(PROMPT_MAX) }]);
    expect(longest.prompts?.brief).toHaveLength(PROMPT_MAX);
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

  it("refuses an operation in the owner's or the Home-only list that is none of the policy's", async () => {
    await eachRefused([
      [['policy', 'ops_command', 'ops', '+'], { app: 'watch', op: 'shed' }],
      [['policy', 'home_only', 'ops', '+'], { app: 'storage', op: 'scan_sizes' }],
    ]);
  });

  it('reads the reserved apps, and refuses one that an operation names, a Home source, an app Home reaches or Home', async () => {
    expect((await parsed()).reserved_apps).toEqual(['synthetic-reserved']);
    expect((await parsedWith([['reserved_apps'], []])).reserved_apps).toEqual([]);
    const names = ['mail-hero', 'storage', 'synthetic-infra', 'dashboard', 'cloudflare', 'home', 'watch', '*'];
    await eachRefused([
      ...names.map((name): Put => [['reserved_apps'], [name]]),
      [['reserved_apps'], ['synthetic-reserved', 'synthetic-reserved']],
      [['reserved_apps'], 'synthetic-reserved'],
    ]);
  });

  it('checks the same way as a function of the parsed policy, against the registry it is given', async () => {
    const policy = await parsed();
    expect(() => {
      crossCheck(policy, REGISTRY);
    }).not.toThrow();
    const without = REGISTRY.entries.filter((entry) => entry.id !== 'mail-hero');
    for (const registry of [
      { ...REGISTRY, entries: without },
      { ...REGISTRY, operations: [] },
    ])
      expect(() => {
        crossCheck(policy, registry);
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

  it('gives the inbox its bounds, and none without a valid policy', async () => {
    const { draft, approved, missing, invalid } = await states();
    expect(inboxPolicy(missing)).toBeNull();
    expect(inboxPolicy(invalid)).toBeNull();
    const bounds = { closed_item_ms: 190 * DAY, audit_ms: 210 * DAY, shelve_max_ms: 6 * DAY };
    expect(inboxPolicy(approved)).toEqual(bounds);
    expect(inboxPolicy(draft)).toEqual(bounds);
  });

  it('opens its own item for a missing or invalid policy only', async () => {
    const { draft, missing, invalid } = await states();
    expect(policyConditions(missing)).toEqual([
      { source: 'dashboard', code: POLICY_INVALID_CODE, metrics: { missing: 1 } },
    ]);
    expect(policyConditions(invalid)).toEqual([
      { source: 'dashboard', code: POLICY_INVALID_CODE, metrics: { missing: 0 } },
    ]);
    expect(policyConditions(draft)).toEqual([]);
  });
});

describe('the compiled fixture', () => {
  it('is what compile() writes for its own content', async () => {
    expect(await compile(content())).toBe(POLICY_RAW);
  });

  it('names only synthetic triggers and effects, and only synthetic operations in the owner lists', () => {
    // Those names are the private policy's own: the public parser checks them as codes only, so none is ever copied here.
    const value = content();
    const names = [
      ...listAt(value, 'policy', 'auto_read_only', 'agent_mode'),
      ...listAt(value, 'policy', 'auto_read_only', 'mcp_command'),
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
