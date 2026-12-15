// The shared deploy-vars core (../worker-deploy.mjs) on its own: each app's deploy/test keeps proving its wrapper end
// to end (with the shared cases of deploy-vars-cases.mjs); these tests pin the declarations, including combinations no
// single app uses (every guard rule, several identifiers). Synthetic values and scratch app folders only; the stub in place of wrangler only records its arguments.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILD_SHA, BUILD_TREE, SettingError, workerDeploy } from '../worker-deploy.mjs';

const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;

const CORE = new URL('../worker-deploy.mjs', import.meta.url).href;
const AUD = 'a'.repeat(64);
const ZERO_AUD = '0'.repeat(64);
const D1 = '12345678-abcd-4def-8123-456789abcdef';
const ZERO_D1 = '00000000-0000-0000-0000-000000000000';

// A scratch app folder: <dir>/wrangler.toml with `config`, <dir>/worker/, and a wrapper at <dir>/deploy/deploy-vars.mjs.
function scratch(check, config = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'worker-deploy-test-')));
  try {
    mkdirSync(join(dir, 'deploy'));
    mkdirSync(join(dir, 'worker'));
    writeFileSync(join(dir, 'wrangler.toml'), config);
    check(dir, pathToFileURL(join(dir, 'deploy', 'deploy-vars.mjs')).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const standard = (url, options = {}) =>
  workerDeploy(url, {
    worker: 'watch',
    injected: [BUILD_SHA],
    owner: 'WATCH_ACCESS_OWNER',
    guard: { ACCESS_AUDIENCE: 'zeros' },
    ...options,
  });
const owner = { GITHUB_SHA: 'c'.repeat(40), WATCH_ACCESS_OWNER: 'owner@example.org', WATCH_ACCESS_OWNER_ALIASES: '' };

test('the wrapper reads the wrangler.toml beside its deploy/ folder and refuses an unknown guard', () => {
  scratch((dir, url) => {
    assert.equal(standard(url).CONFIG, join(dir, 'wrangler.toml'));
    for (const guard of [{ ACCESS_AUDIENCE: 'loose' }, { account_id: 'zeros' }, { toString: 'zeros' }]) {
      assert.throws(() => standard(url, { guard }), /Unknown deploy guard/);
    }
  });
});

test('injected rows become --var flags in their order; the commit may come from a repair source', () => {
  scratch((_, url) => {
    const toggle = { name: 'MODE', from: 'APP_MODE', kind: 'toggle', pattern: /^(?:on|off)$/ };
    const deploy = standard(url, { injected: [toggle, BUILD_SHA] });
    assert.deepEqual(deploy.INJECTED, [toggle, BUILD_SHA]);
    assert.deepEqual(deploy.wranglerArgs({ ...owner, APP_MODE: 'off' }), [
      '--var',
      'MODE:off',
      '--var',
      `BUILD_SHA:${'c'.repeat(40)}`,
    ]);
    assert.equal(
      deploy.injectedVars({ ...owner, APP_MODE: 'on', BUILD_SOURCE_SHA: 'e'.repeat(40) }).BUILD_SHA,
      'e'.repeat(40),
    );
    for (const [name, env] of [
      ['APP_MODE', { ...owner }],
      ['APP_MODE', { ...owner, APP_MODE: 'ON' }],
      ['BUILD_SOURCE_SHA', { ...owner, APP_MODE: 'on', BUILD_SOURCE_SHA: 'E'.repeat(40) }],
    ]) {
      assert.throws(
        () => deploy.injectedVars(env),
        (error) => error instanceof SettingError && error.setting === name,
      );
    }
  });
});

test('the code tree row comes only from BUILD_SOURCE_TREE, never from a commit', () => {
  scratch((_, url) => {
    assert.deepEqual(BUILD_TREE, {
      name: 'BUILD_TREE',
      from: 'BUILD_SOURCE_TREE',
      kind: 'build',
      pattern: /^[0-9a-f]{40}$/,
    });
    const deploy = standard(url, { injected: [BUILD_SHA, BUILD_TREE] });
    const tree = 'd'.repeat(40);
    assert.deepEqual(deploy.wranglerArgs({ ...owner, BUILD_SOURCE_TREE: tree }), [
      '--var',
      `BUILD_SHA:${'c'.repeat(40)}`,
      '--var',
      `BUILD_TREE:${tree}`,
    ]);
    assert.deepEqual(deploy.injectedVars({ ...owner, BUILD_SOURCE_SHA: 'e'.repeat(40), BUILD_SOURCE_TREE: tree }), {
      BUILD_SHA: 'e'.repeat(40),
      BUILD_TREE: tree,
    });
    for (const env of [
      { ...owner },
      { ...owner, BUILD_SOURCE_TREE: '' },
      { ...owner, BUILD_SOURCE_TREE: 'D'.repeat(40) },
      { ...owner, BUILD_SOURCE_TREE: tree + '0' },
    ]) {
      assert.throws(
        () => deploy.injectedVars(env),
        (error) => error instanceof SettingError && error.setting === 'BUILD_SOURCE_TREE',
      );
    }
    // An app that does not declare the row never needs the input.
    assert.deepEqual(standard(url).injectedVars(owner), { BUILD_SHA: 'c'.repeat(40) });
  });
});

test('the owner inputs overlay the map: the aliases are checked first, then the owner, each refusal naming its input', () => {
  scratch((_, url) => {
    const deploy = standard(url);
    const env = {
      WATCH_ACCESS_OWNER: 'owner@example.org',
      WATCH_ACCESS_OWNER_ALIASES: ' b@example.org , c@example.org',
    };
    assert.deepEqual(deploy.generateSecrets(env), {
      ACCESS_OWNER: 'owner@example.org',
      ACCESS_OWNER_ALIASES: 'b@example.org,c@example.org',
    });
    assert.deepEqual(
      deploy.generateSecrets({ ...env, WATCH_WORKER_SECRETS: JSON.stringify({ ACCESS_OWNER: 'other@example.org' }) })
        .ACCESS_OWNER,
      'owner@example.org',
    );
    assert.throws(() => deploy.generateSecrets({ ...env, WATCH_ACCESS_OWNER: 'x', WATCH_ACCESS_OWNER_ALIASES: 'x' }), {
      setting: 'WATCH_ACCESS_OWNER_ALIASES',
    });
    assert.throws(() => deploy.generateSecrets({ ...env, WATCH_ACCESS_OWNER: 'x' }), { setting: 'WATCH_ACCESS_OWNER' });
    assert.throws(() => deploy.generateSecrets({ ...env, WATCH_WORKER_SECRETS: JSON.stringify({ UNDECLARED: 'x' }) }), {
      setting: 'WATCH_WORKER_SECRETS',
    });
    // A Worker reads only its own manifest (../secrets/<worker>.json): an unknown name, or one that is not a plain
    // Worker name, reads nothing.
    for (const worker of [
      'no-such-worker',
      'ziyixi-website',
      '../worker-secrets',
      'secrets/watch',
      'watch.json',
      'WATCH',
    ]) {
      assert.throws(() => standard(url, { worker }), /Unknown Worker secret declaration/, worker);
    }
  });
});

test('a personal secret row is checked after the owner and lands beside the owner values, over the map', () => {
  scratch((_, url) => {
    const deploy = standard(url, {
      worker: 'fleet',
      owner: 'FLEET_ACCESS_OWNER',
      secrets: [{ name: 'REPORT_HMAC_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-f]{64}$/ }],
    });
    const env = {
      FLEET_ACCESS_OWNER: 'owner@example.org',
      FLEET_ACCESS_OWNER_ALIASES: '',
      FLEET_REPORT_HMAC_KEY: 'd'.repeat(64),
    };
    assert.deepEqual(deploy.generateSecrets(env), {
      ACCESS_OWNER: 'owner@example.org',
      ACCESS_OWNER_ALIASES: ' ',
      REPORT_HMAC_KEY: 'd'.repeat(64),
    });
    const map = { FLEET_WORKER_SECRETS: JSON.stringify({ REPORT_HMAC_KEY: 'e'.repeat(64) }) };
    assert.equal(deploy.generateSecrets({ ...env, ...map }).REPORT_HMAC_KEY, 'd'.repeat(64));
    assert.throws(() => deploy.generateSecrets({ ...env, FLEET_ACCESS_OWNER: 'x', FLEET_REPORT_HMAC_KEY: 'x' }), {
      setting: 'FLEET_ACCESS_OWNER',
    });
    for (const value of [undefined, 'd'.repeat(63), 'D'.repeat(64)]) {
      assert.throws(
        () => deploy.generateSecrets({ ...env, FLEET_REPORT_HMAC_KEY: value }),
        (error) => error instanceof SettingError && error.setting === 'FLEET_REPORT_HMAC_KEY',
        String(value),
      );
    }
  });
});

test('a derived row writes only its derivation, also for a borrowed identity, and never one a map holds', () => {
  scratch((_, url) => {
    const derive = (value) => 'derived-' + value.slice(0, 4);
    const deploy = standard(url, {
      worker: 'storage',
      owner: 'STORAGE_ACCESS_OWNER',
      derived: [{ name: 'DERIVED_KEY', from: 'ROOT_KEY', pattern: /^[0-9a-f]{64}$/, derive }],
    });
    const env = {
      STORAGE_ACCESS_OWNER: 'owner@example.org',
      STORAGE_ACCESS_OWNER_ALIASES: '',
      ROOT_KEY: 'd'.repeat(64),
    };
    assert.deepEqual(deploy.generateSecrets(env), {
      ACCESS_OWNER: 'owner@example.org',
      ACCESS_OWNER_ALIASES: ' ',
      DERIVED_KEY: 'derived-dddd',
    });
    for (const value of [undefined, 'd'.repeat(63)]) {
      assert.throws(
        () => deploy.generateSecrets({ ...env, ROOT_KEY: value }),
        (error) => error instanceof SettingError && error.setting === 'ROOT_KEY',
        String(value),
      );
    }
    const owned = standard(url, {
      worker: 'fleet',
      owner: 'FLEET_ACCESS_OWNER',
      derived: [{ name: 'REPORT_HMAC_KEY', from: 'ROOT_KEY', pattern: /^[0-9a-f]{64}$/, derive }],
    });
    const map = { FLEET_WORKER_SECRETS: JSON.stringify({ REPORT_HMAC_KEY: 'e'.repeat(64) }) };
    assert.throws(
      () =>
        owned.generateSecrets({
          FLEET_ACCESS_OWNER: 'owner@example.org',
          FLEET_ACCESS_OWNER_ALIASES: '',
          ROOT_KEY: 'd'.repeat(64),
          ...map,
        }),
      (error) => error instanceof SettingError && error.setting === 'FLEET_WORKER_SECRETS',
    );
  });
});

test('a clear row (a previous key slot) is sent while set and as one space once unset, derived or not', () => {
  scratch((dir, url) => {
    const derive = (value) => 'derived-' + value.slice(0, 4);
    const deploy = standard(url, {
      worker: 'fleet',
      owner: 'FLEET_ACCESS_OWNER',
      secrets: [
        { name: 'REPORT_HMAC_KEY', from: 'FLEET_KEY', pattern: /^[0-9a-f]{64}$/ },
        { name: 'REPORT_HMAC_KEY_PREVIOUS', from: 'FLEET_KEY_PREVIOUS', pattern: /^[0-9a-f]{64}$/, clear: true },
      ],
      derived: [
        { name: 'DERIVED_PREVIOUS', from: 'FLEET_KEY_PREVIOUS', pattern: /^[0-9a-f]{64}$/, derive, clear: true },
      ],
    });
    const env = { FLEET_ACCESS_OWNER: 'owner@example.org', FLEET_ACCESS_OWNER_ALIASES: '', FLEET_KEY: 'd'.repeat(64) };
    const base = { ACCESS_OWNER: 'owner@example.org', ACCESS_OWNER_ALIASES: ' ', REPORT_HMAC_KEY: 'd'.repeat(64) };
    for (const unset of [env, { ...env, FLEET_KEY_PREVIOUS: '' }]) {
      assert.deepEqual(deploy.generateSecrets(unset), {
        ...base,
        REPORT_HMAC_KEY_PREVIOUS: ' ',
        DERIVED_PREVIOUS: ' ',
      });
    }
    assert.deepEqual(deploy.generateSecrets({ ...env, FLEET_KEY_PREVIOUS: 'e'.repeat(64) }), {
      ...base,
      REPORT_HMAC_KEY_PREVIOUS: 'e'.repeat(64),
      DERIVED_PREVIOUS: 'derived-eeee',
    });
    assert.throws(
      () => deploy.generateSecrets({ ...env, FLEET_KEY_PREVIOUS: 'nope' }),
      (error) => error instanceof SettingError && error.setting === 'FLEET_KEY_PREVIOUS',
    );
    // A map entry of the same name is replaced by the cleared value, so a replaced key never outlives its slot.
    const map = {
      FLEET_WORKER_SECRETS: JSON.stringify({
        ACCESS_OWNER: 'x@example.org',
        REPORT_HMAC_KEY: 'd'.repeat(64),
        REPORT_HMAC_KEY_PREVIOUS: 'f'.repeat(64),
      }),
    };
    assert.equal(deploy.generateSecrets({ ...env, ...map }).REPORT_HMAC_KEY_PREVIOUS, ' ');
    // The report names the clear rows, which every secrets file holds.
    const path = join(dir, 'secrets.json');
    const log = [];
    const original = console.log;
    console.log = (line) => log.push(line);
    try {
      deploy.run(['secrets', path], env);
    } finally {
      console.log = original;
    }
    assert.deepEqual(log, [
      'Wrote the secrets file: ACCESS_OWNER, ACCESS_OWNER_ALIASES, REPORT_HMAC_KEY, REPORT_HMAC_KEY_PREVIOUS, ' +
        'DERIVED_PREVIOUS (values not printed).',
    ]);
  });
});

test('a null owner takes the owner and optional aliases from the complete map, which is then required', () => {
  scratch((_, url) => {
    const deploy = standard(url, { worker: 'tasks', owner: null });
    const map = (value) => ({ TASKS_WORKER_SECRETS: JSON.stringify(value) });
    assert.deepEqual(deploy.generateSecrets(map({ ACCESS_OWNER: 'owner@example.org' })), {
      ACCESS_OWNER: 'owner@example.org',
      ACCESS_OWNER_ALIASES: ' ',
    });
    assert.equal(
      deploy.generateSecrets(
        map({ ACCESS_OWNER: 'owner@example.org', ACCESS_OWNER_ALIASES: 'a@example.org, b@example.org' }),
      ).ACCESS_OWNER_ALIASES,
      'a@example.org,b@example.org',
    );
    for (const [setting, env] of [
      ['TASKS_WORKER_SECRETS', {}],
      ['TASKS_WORKER_SECRETS', { TASKS_WORKER_SECRETS: '' }],
      ['ACCESS_OWNER', map({ ACCESS_OWNER: 'not-an-email' })],
      ['TASKS_WORKER_SECRETS', map({ ACCESS_OWNER_ALIASES: 'a@example.org' })],
      [
        'ACCESS_OWNER_ALIASES',
        map({ ACCESS_OWNER: 'owner@example.org', ACCESS_OWNER_ALIASES: 'a@example.org,a@example.org' }),
      ],
      ['TASKS_WORKER_SECRETS', map({ ACCESS_OWNER: 'owner@example.org', UNDECLARED: 'x' })],
    ]) {
      assert.throws(
        () => deploy.generateSecrets(env),
        (error) => error instanceof SettingError && error.setting === setting,
        setting,
      );
    }
  });
});

test('a map that names an owner-only secret is refused by the map name', () => {
  scratch((_, url) => {
    // An owner-only secret is never a declared binding (its secrets/<worker>.json), so a map naming one is refused as
    // undeclared first; this check is the second line. A declared name stands in for one here.
    const deploy = standard(url, {
      worker: 'recall',
      owner: 'RECALL_ACCESS_OWNER',
      ownerOnly: ['ACCESS_OWNER_ALIASES'],
    });
    assert.deepEqual(deploy.OWNER_ONLY_SECRETS, ['ACCESS_OWNER_ALIASES']);
    assert.deepEqual(standard(url).OWNER_ONLY_SECRETS, []);
    assert.throws(
      () => deploy.generateSecrets({ RECALL_ACCESS_OWNER: 'owner@example.org', RECALL_ACCESS_OWNER_ALIASES: '' }),
      (error) => error instanceof SettingError && error.setting === 'RECALL_WORKER_SECRETS',
    );
  });
});

test('each guard rule: what refuses a real deploy and what refuses a dry run', () => {
  scratch((dir, url) => {
    const real = ['wrangler', 'deploy', '--config', '../wrangler.toml'];
    const dry = [...real, '--dry-run'];
    const worker = join(dir, 'worker');
    const texts = {
      absent: '# ACCESS_AUDIENCE = "' + AUD + '"\n',
      real: `ACCESS_AUDIENCE = "${AUD}"\n`,
      zeros: `ACCESS_AUDIENCE = "${ZERO_AUD}"\n`,
      malformed: 'ACCESS_AUDIENCE = "invalid"\n',
    };
    // [rule, text]: [placeholderIn, real deploy refused, dry run refused]
    const expected = {
      zeros: {
        absent: [null, false, false],
        real: [null, false, false],
        zeros: ['ACCESS_AUDIENCE', true, false],
        malformed: [null, false, false],
      },
      required: {
        absent: ['ACCESS_AUDIENCE', true, false],
        real: [null, false, false],
        zeros: ['ACCESS_AUDIENCE', true, false],
        malformed: ['ACCESS_AUDIENCE', true, false],
      },
      strict: {
        absent: ['ACCESS_AUDIENCE', true, false],
        real: [null, false, false],
        zeros: ['ACCESS_AUDIENCE', true, true],
        malformed: ['ACCESS_AUDIENCE', true, true],
      },
    };
    for (const [rule, cases] of Object.entries(expected)) {
      const deploy = standard(url, { guard: { ACCESS_AUDIENCE: rule } });
      for (const [label, [placeholder, realRefused, dryRefused]] of Object.entries(cases)) {
        const text = texts[label];
        assert.equal(deploy.placeholderIn(text), placeholder, `${rule} ${label}`);
        assert.equal(deploy.refusal(real, worker, () => text) !== null, realRefused, `${rule} ${label} real`);
        assert.equal(deploy.refusal(dry, worker, () => text) !== null, dryRefused, `${rule} ${label} dry`);
      }
    }
    assert.match(
      standard(url).refusal(real, worker, () => texts.zeros),
      /^ACCESS_AUDIENCE in the committed config is the all-zeros placeholder/,
    );
    assert.match(
      standard(url, { guard: { ACCESS_AUDIENCE: 'required' } }).refusal(real, worker, () => texts.absent),
      /^ACCESS_AUDIENCE is missing/,
    );

    // Several identifiers are checked in the declared order; a strict one later in the list still refuses a dry run.
    const both = standard(url, { guard: { database_id: 'zeros', ACCESS_AUDIENCE: 'strict' } });
    const zeroBoth = `database_id = "${ZERO_D1}"\nACCESS_AUDIENCE = "${ZERO_AUD}"\n`;
    assert.equal(both.placeholderIn(zeroBoth), 'database_id');
    assert.match(
      both.refusal(dry, worker, () => zeroBoth),
      /^ACCESS_AUDIENCE /,
    );
    assert.equal(both.placeholderIn(`database_id = "${D1}"\nACCESS_AUDIENCE = "${AUD}"\n`), null);
    assert.equal(
      both.refusal(dry, worker, () => `database_id = "${ZERO_D1}"\n`),
      null,
    );
  });
});

test("a further connection's audience guards a deploy as ACCESS_AUDIENCE does, empty until it is recorded", () => {
  scratch((dir, url) => {
    const real = ['wrangler', 'deploy', '--config', '../wrangler.toml'];
    const dry = [...real, '--dry-run'];
    const worker = join(dir, 'worker');
    const deploy = standard(url, { guard: { ACCESS_AUDIENCE: 'strict', OPS_ACCESS_AUDIENCE: 'required' } });
    const own = `ACCESS_AUDIENCE = "${AUD}"\n`;
    // Its audience recorded: both deploys run. Empty (before the Infra apply that creates its application records it),
    // malformed or zeros: the real deploy is refused, naming the connection's field, and the dry run still runs.
    for (const [value, refused] of [
      [AUD, false],
      ['', true],
      ['invalid', true],
      [ZERO_AUD, true],
    ]) {
      const text = `${own}OPS_ACCESS_AUDIENCE = "${value}"\n`;
      assert.equal(deploy.placeholderIn(text), refused ? 'OPS_ACCESS_AUDIENCE' : null, value);
      assert.equal(deploy.refusal(real, worker, () => text) !== null, refused, value);
      assert.equal(
        deploy.refusal(dry, worker, () => text),
        null,
        value,
      );
    }
    assert.match(
      deploy.refusal(real, worker, () => `${own}OPS_ACCESS_AUDIENCE = ""\n`),
      /^OPS_ACCESS_AUDIENCE is missing/,
    );
    // ACCESS_AUDIENCE's own line never stands in for the connection's, nor the connection's for it.
    assert.equal(deploy.placeholderIn(own), 'OPS_ACCESS_AUDIENCE');
    assert.equal(deploy.placeholderIn(`OPS_ACCESS_AUDIENCE = "${AUD}"\n`), 'ACCESS_AUDIENCE');
    // Only an upper-case <NAME>_ACCESS_AUDIENCE is a connection's audience.
    for (const key of ['ops_ACCESS_AUDIENCE', '_ACCESS_AUDIENCE', 'OPS_ACCESS_AUDIENCE_X', 'OPS__ACCESS_AUDIENCE']) {
      assert.throws(() => standard(url, { guard: { [key]: 'required' } }), /Unknown deploy guard/, key);
    }
  });
});

test('only a deploy of the committed config, without --env, --keep-vars or its own --var, runs through the wrapper', () => {
  scratch((dir, url) => {
    const deploy = standard(url);
    const worker = join(dir, 'worker');
    const ok = ['wrangler', 'deploy', '--dry-run', '--config', '../wrangler.toml'];
    assert.equal(deploy.refusal(ok, worker), null);
    assert.equal(deploy.refusal(['wrangler', 'deploy', `--config=${join(dir, 'wrangler.toml')}`], worker), null);
    for (const argv of [
      [],
      ['wrangler', 'deploy'],
      ['wrangler', 'secret', 'put', 'X', '--config', '../wrangler.toml'],
      ['wrangler', 'deploy', '--config', 'missing.toml'],
      ['wrangler', 'deploy', '-c'],
      ...['--env', '-e', '--env=x', '-ex', '--keep-vars', '--keep-vars=true', '--var', '--var=A:b'].map((flag) => [
        ...ok,
        flag,
      ]),
    ]) {
      assert.notEqual(deploy.refusal(argv, worker), null, argv.join(' '));
    }
  }, `ACCESS_AUDIENCE = "${AUD}"\n`);
});

test('an owner must be declared: an input, null (from the map) or false (a Worker without an owner login)', () => {
  scratch((dir, url) => {
    assert.throws(() => workerDeploy(url, { worker: 'watch', injected: [BUILD_SHA] }), /owner/);
    assert.throws(
      () => workerDeploy(url, { worker: 'watch', injected: [BUILD_SHA], owner: null, secretsFile: true }),
      /secretsFile/,
    );
    const relay = workerDeploy(url, { worker: 'ziyixi-notion-publish', injected: [BUILD_SHA], owner: false });
    assert.deepEqual(relay.generateSecrets({}), {});
    const map = { WEBSITE_RELAY_WORKER_SECRETS: JSON.stringify({ GITHUB_DISPATCH_TOKEN: 'synthetic-token' }) };
    assert.deepEqual(relay.generateSecrets(map), { GITHUB_DISPATCH_TOKEN: 'synthetic-token' });
  });
});

test('a read row gets the deploy time and decides its own value', () => {
  scratch((dir, url) => {
    const read = (value, now) => {
      if (value === undefined || value === '') return 'closed';
      if (value !== 'soon') throw new SettingError('APP_WINDOW');
      return String(now + 1);
    };
    const deploy = standard(url, {
      injected: [{ name: 'WINDOW', from: 'APP_WINDOW', kind: 'window', read }, BUILD_SHA],
    });
    assert.deepEqual(deploy.injectedVars(owner, 5), { WINDOW: 'closed', BUILD_SHA: 'c'.repeat(40) });
    assert.deepEqual(deploy.wranglerArgs({ ...owner, APP_WINDOW: 'soon' }, 5), [
      '--var',
      'WINDOW:6',
      '--var',
      `BUILD_SHA:${'c'.repeat(40)}`,
    ]);
    assert.throws(
      () => deploy.injectedVars({ ...owner, APP_WINDOW: 'later' }, 5),
      (error) => error.setting === 'APP_WINDOW',
    );
  });
});

test('an optional secret row is sent only when set; a group is sent all or none; fits bounds every value', () => {
  scratch((dir, url) => {
    const home = {
      GITHUB_SHA: 'c'.repeat(40),
      HOME_OWNER: 'owner@example.org',
      HOME_OWNER_ALIASES: '',
      HOME_TOKEN: 't'.repeat(20),
    };
    const deploy = workerDeploy(url, {
      worker: 'home',
      injected: [BUILD_SHA],
      owner: 'HOME_OWNER',
      fits: (value) => value.length <= 40,
      secrets: [
        { name: 'CF_ANALYTICS_TOKEN', from: 'HOME_TOKEN', pattern: /^t{20,}$/ },
        { name: 'GITHUB_ACTIONS_TOKEN', from: 'HOME_GITHUB', pattern: /^g{20}$/, optional: true },
        { name: 'ALERT_MAIL_API_KEY', from: 'HOME_MAIL_KEY', pattern: /^re_k+$/, optional: true, group: 'mail' },
        {
          name: 'ALERT_MAIL_FROM',
          from: 'HOME_MAIL_FROM',
          pattern: /^[a-z]+@example\.org$/,
          optional: true,
          group: 'mail',
        },
      ],
    });
    const base = { ACCESS_OWNER: 'owner@example.org', ACCESS_OWNER_ALIASES: ' ', CF_ANALYTICS_TOKEN: 't'.repeat(20) };
    assert.deepEqual(deploy.generateSecrets(home), base);
    assert.deepEqual(deploy.generateSecrets({ ...home, HOME_GITHUB: '', HOME_MAIL_KEY: '', HOME_MAIL_FROM: '' }), base);
    assert.deepEqual(deploy.generateSecrets({ ...home, HOME_GITHUB: 'g'.repeat(20) }), {
      ...base,
      GITHUB_ACTIONS_TOKEN: 'g'.repeat(20),
    });
    assert.deepEqual(deploy.generateSecrets({ ...home, HOME_MAIL_KEY: 're_kk', HOME_MAIL_FROM: 'me@example.org' }), {
      ...base,
      ALERT_MAIL_API_KEY: 're_kk',
      ALERT_MAIL_FROM: 'me@example.org',
    });
    for (const [input, extra] of [
      ['HOME_GITHUB', { HOME_GITHUB: 'nope' }],
      ['HOME_MAIL_FROM', { HOME_MAIL_KEY: 're_kk' }],
      ['HOME_MAIL_KEY', { HOME_MAIL_FROM: 'me@example.org' }],
      ['HOME_TOKEN', { HOME_TOKEN: '' }],
    ]) {
      assert.throws(
        () => deploy.generateSecrets({ ...home, ...extra }),
        (error) => error.setting === input,
        input,
      );
    }
    assert.throws(
      () => deploy.generateSecrets({ ...home, HOME_TOKEN: 't'.repeat(41) }),
      (error) => error.setting === 'DASHBOARD_WORKER_SECRETS',
    );
    // The report names the rows always written, never an optional one.
    const notes = workerDeploy(url, {
      worker: 'home',
      injected: [BUILD_SHA],
      owner: 'HOME_OWNER',
      notes: (env) => (env.WARN ? ['::warning::careful'] : []),
      secrets: [
        { name: 'CF_ANALYTICS_TOKEN', from: 'HOME_TOKEN', pattern: /^t{20,}$/ },
        { name: 'GITHUB_ACTIONS_TOKEN', from: 'HOME_GITHUB', pattern: /^g{20}$/, optional: true },
      ],
    });
    const path = join(dir, 'secrets.json');
    const log = [];
    const original = console.log;
    console.log = (line) => log.push(line);
    try {
      notes.run(['secrets', path], { ...home, WARN: '1' });
    } finally {
      console.log = original;
    }
    assert.deepEqual(log, [
      'Wrote the secrets file: ACCESS_OWNER, ACCESS_OWNER_ALIASES, CF_ANALYTICS_TOKEN (values not printed).',
      '::warning::careful',
    ]);
  });
});

test('with secretsFile, exec needs exactly one --secrets-file holding the owner values and every required row, valid', () => {
  scratch((dir, url) => {
    const deploy = workerDeploy(url, {
      worker: 'mail-hero',
      injected: [BUILD_SHA],
      owner: 'HERO_OWNER',
      secretsFile: true,
      secrets: [{ name: 'RECEIVE_ADDRESS', from: 'HERO_RECEIVE', pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }],
    });
    const env = {
      GITHUB_SHA: 'c'.repeat(40),
      HERO_OWNER: 'owner@example.org',
      HERO_OWNER_ALIASES: 'b@example.org, a@example.org',
      HERO_RECEIVE: 'in@example.org',
    };
    const path = join(dir, 'secrets.json');
    deploy.writeSecrets(path, env);
    assert.equal(deploy.secretsFileProblem(path), null);
    const argv = ['wrangler', 'deploy', '--config', '../wrangler.toml'];
    const worker = join(dir, 'worker');
    assert.equal(deploy.refusal([...argv, '--secrets-file', path], worker), null);
    assert.equal(deploy.refusal([...argv, `--secrets-file=${path}`, '--dry-run'], worker), null);
    for (const extra of [
      [],
      ['--secrets-file'],
      ['--secrets-file', path, '--secrets-file', path],
      ['--secrets-file', join(dir, 'absent.json')],
    ]) {
      assert.notEqual(deploy.refusal([...argv, ...extra], worker), null, extra.join(' '));
    }
    const good = JSON.parse(readFileSync(path, 'utf8'));
    const problem = (content) => {
      writeFileSync(path, JSON.stringify(content));
      return deploy.secretsFileProblem(path);
    };
    assert.equal(problem({ ...good, ACCESS_OWNER_ALIASES: ' ' }), null);
    for (const content of [
      { ...good, RECEIVE_ADDRESS: 'nobody' },
      { ACCESS_OWNER: good.ACCESS_OWNER, RECEIVE_ADDRESS: good.RECEIVE_ADDRESS },
      { ...good, UNKNOWN: 'x' },
      { ...good, ACCESS_OWNER_ALIASES: 'a@example.org,a@example.org' },
      { ...good, ACCESS_OWNER_ALIASES: ' a@example.org' },
    ]) {
      assert.notEqual(problem(content), null, JSON.stringify(content));
    }
    assert.match(
      problem({ ...good, RECEIVE_ADDRESS: 'secret-looking-value' }),
      /^RECEIVE_ADDRESS in the --secrets-file is invalid$/,
    );
  });
});

test('on a runner the secrets file values are masked before the file is written', () => {
  scratch((dir, url) => {
    const deploy = workerDeploy(url, {
      worker: 'mail-hero',
      injected: [BUILD_SHA],
      owner: 'HERO_OWNER',
      secretsFile: true,
      secrets: [{ name: 'RECEIVE_ADDRESS', from: 'HERO_RECEIVE', pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }],
    });
    const env = {
      GITHUB_SHA: 'c'.repeat(40),
      HERO_OWNER: 'owner@example.org',
      HERO_OWNER_ALIASES: '',
      HERO_RECEIVE: 'in@example.org',
      GITHUB_ACTIONS: 'true',
      GITHUB_RUN_ID: '1',
      RUNNER_TEMP: dir,
    };
    const printed = [];
    const write = process.stdout.write;
    process.stdout.write = (text) => printed.push(String(text)) > 0;
    try {
      deploy.writeSecrets(join(dir, 'secrets.json'), env);
    } finally {
      process.stdout.write = write;
    }
    assert.deepEqual(printed.join('').split('\n').filter(Boolean).sort(), [
      '::add-mask::in@example.org',
      '::add-mask::owner@example.org',
    ]);
  });
});

test('as a script the wrapper runs its commands, printing names only; imported, it runs nothing', () => {
  scratch((dir) => {
    const wrapper = join(dir, 'deploy', 'deploy-vars.mjs');
    writeFileSync(
      wrapper,
      `import { BUILD_SHA, workerDeploy } from ${JSON.stringify(CORE)}\n` +
        "const deploy = workerDeploy(import.meta.url, { worker: 'fleet', injected: [BUILD_SHA], owner: 'FLEET_ACCESS_OWNER',\n" +
        "  secrets: [{ name: 'REPORT_HMAC_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-f]{64}$/ }], guard: { ACCESS_AUDIENCE: 'strict' } })\n" +
        'export const { run } = deploy\ndeploy.main()\n',
    );
    const stub = join(dir, 'stub.mjs');
    const recorded = join(dir, 'argv.json');
    writeFileSync(
      stub,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)))\n`,
    );
    const env = {
      PATH: process.env.PATH,
      GITHUB_SHA: 'c'.repeat(40),
      FLEET_ACCESS_OWNER: 'owner@example.org',
      FLEET_ACCESS_OWNER_ALIASES: '',
      FLEET_REPORT_HMAC_KEY: 'd'.repeat(64),
    };
    const invoke = (args, extra = {}) =>
      spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', wrapper, ...args], {
        cwd: join(dir, 'worker'),
        env: { ...env, ...extra },
        encoding: 'utf8',
      });

    const secrets = join(dir, 'secrets.json');
    const written = invoke(['secrets', secrets]);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(
      written.stdout,
      'Wrote the secrets file: ACCESS_OWNER, ACCESS_OWNER_ALIASES, REPORT_HMAC_KEY (values not printed).\n',
    );
    const again = invoke(['secrets', secrets]);
    assert.deepEqual([again.status, again.stderr], [1, 'The secrets file already exists; nothing was overwritten.\n']);
    const invalid = invoke(['check'], { FLEET_REPORT_HMAC_KEY: 'secret-looking-value' });
    assert.deepEqual(
      [invalid.status, invalid.stderr],
      [1, 'Invalid or missing deploy setting: FLEET_REPORT_HMAC_KEY\n'],
    );
    // The config has no AUD yet: a dry run runs the stub with the flag added, a real deploy is refused before it.
    const dry = invoke(['exec', '--', NODE_EXECUTABLE, stub, 'deploy', '--dry-run', '--config', '../wrangler.toml']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(JSON.parse(readFileSync(recorded, 'utf8')), [
      'deploy',
      '--dry-run',
      '--config',
      '../wrangler.toml',
      '--var',
      `BUILD_SHA:${'c'.repeat(40)}`,
    ]);
    rmSync(recorded);
    const refused = invoke(['exec', '--', NODE_EXECUTABLE, stub, 'deploy', '--config', '../wrangler.toml']);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /^Refused: ACCESS_AUDIENCE is missing/);
    assert.ok(!existsSync(recorded));
    assert.equal(invoke(['nonsense']).status, 2);
    for (const result of [written, again, invalid, dry, refused]) {
      for (const value of ['owner@example.org', 'd'.repeat(64), 'c'.repeat(40), 'secret-looking-value']) {
        assert.ok(!(result.stdout + result.stderr).includes(value), 'printed a value');
      }
    }

    // Imported (as a test or drift_desired.py imports a wrapper), the same file runs no command.
    const imported = spawnSync(
      NODE_EXECUTABLE,
      [
        '--preserve-symlinks-main',
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(pathToFileURL(wrapper).href)})`,
      ],
      { cwd: join(dir, 'worker'), env, encoding: 'utf8' },
    );
    assert.deepEqual([imported.status, imported.stdout, imported.stderr], [0, '', '']);
  });
});

test('exec starts no deploy while an injected var is missing or invalid, since wrangler would delete it', () => {
  scratch((dir) => {
    const wrapper = join(dir, 'deploy', 'deploy-vars.mjs');
    writeFileSync(
      wrapper,
      `import { BUILD_SHA, workerDeploy } from ${JSON.stringify(CORE)}\n` +
        "const MODE = { name: 'MAINTENANCE_MODE', from: 'APP_MAINTENANCE_MODE', kind: 'toggle', pattern: /^(?:true|false)$/ }\n" +
        "const deploy = workerDeploy(import.meta.url, { worker: 'watch', injected: [MODE, BUILD_SHA], owner: 'WATCH_ACCESS_OWNER',\n" +
        "  guard: { ACCESS_AUDIENCE: 'zeros' } })\n" +
        'export const { run } = deploy\ndeploy.main()\n',
    );
    const stub = join(dir, 'stub.mjs');
    const recorded = join(dir, 'argv.json');
    writeFileSync(
      stub,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)))\n`,
    );
    const env = { PATH: process.env.PATH, GITHUB_SHA: 'c'.repeat(40), APP_MAINTENANCE_MODE: 'false' };
    const deploy = (overrides) =>
      spawnSync(
        NODE_EXECUTABLE,
        [
          '--preserve-symlinks-main',
          wrapper,
          'exec',
          '--',
          NODE_EXECUTABLE,
          stub,
          'deploy',
          '--config',
          '../wrangler.toml',
        ],
        {
          cwd: join(dir, 'worker'),
          env: Object.fromEntries(Object.entries({ ...env, ...overrides }).filter(([, value]) => value !== undefined)),
          encoding: 'utf8',
        },
      );

    // Every value present and valid: the real deploy runs with both vars, in the declared order.
    const ok = deploy({});
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(readFileSync(recorded, 'utf8')).slice(-4), [
      '--var',
      'MAINTENANCE_MODE:false',
      '--var',
      `BUILD_SHA:${'c'.repeat(40)}`,
    ]);
    rmSync(recorded);

    for (const [overrides, setting] of [
      [{ GITHUB_SHA: undefined }, 'GITHUB_SHA'],
      [{ GITHUB_SHA: '' }, 'GITHUB_SHA'],
      [{ GITHUB_SHA: 'C'.repeat(40) }, 'GITHUB_SHA'],
      [{ GITHUB_SHA: 'c'.repeat(39) }, 'GITHUB_SHA'],
      // A repair's source, once set, is the only commit used: an invalid one never falls back to GITHUB_SHA.
      [{ BUILD_SOURCE_SHA: 'main' }, 'BUILD_SOURCE_SHA'],
      [{ BUILD_SOURCE_SHA: `${'d'.repeat(40)}\n` }, 'BUILD_SOURCE_SHA'],
      [{ APP_MAINTENANCE_MODE: undefined }, 'APP_MAINTENANCE_MODE'],
      [{ APP_MAINTENANCE_MODE: '' }, 'APP_MAINTENANCE_MODE'],
      [{ APP_MAINTENANCE_MODE: 'secret-looking-value' }, 'APP_MAINTENANCE_MODE'],
    ]) {
      const refused = deploy(overrides);
      const label = JSON.stringify(overrides);
      assert.equal(refused.status, 1, label);
      assert.equal(refused.stderr, `Invalid or missing deploy setting: ${setting}\n`, label);
      assert.ok(!existsSync(recorded), `${label} started the deploy`);
      for (const value of ['c'.repeat(39), 'C'.repeat(40), 'd'.repeat(40), 'secret-looking-value']) {
        assert.ok(!(refused.stdout + refused.stderr).includes(value), `${label} printed a value`);
      }
    }
  }, `ACCESS_AUDIENCE = "${AUD}"\n`);
});
