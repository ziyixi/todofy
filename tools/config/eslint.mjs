// The repository's lint presets. Every app's eslint.config.js is one call of a preset with its own directory, so a rule
// added here reaches every app at once and a new app starts at the same bar (tools/new-app's template calls
// `worker`). The Bazel lint (`eslint_test`, tools/bazel/lint/defs.bzl) puts this file and its packages in every lint's
// inputs; the packages resolve from the root package.json, like the file itself.
//
//   worker(dir, ...extra)   strict type-checked TypeScript: Workers, packages, Node tools.
//   web(dir, ...extra)      type-checked TypeScript for a browser UI, plus its Node build scripts.
//   scripts(dir, ...extra)  deploy scripts and owner tools outside every tsconfig: strict rules without types.
//
// `extra` are further flat-config objects for the app's own rules (a restricted API, a test-only exception); keep
// them few, and move a rule that two apps need into a preset instead.
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { noHardcodedMcpVersion } from './mcp-version.mjs';
import { noSharedPromise } from './shared-promise.mjs';

export { defineConfig, globals, tseslint };

/** Type information from the nearest tsconfig of each file (test/runtime/tsconfig.json for workerd suites). */
function typed(dir) {
  return { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: dir } } };
}

/** The config file itself, and a page's list for its build (tools/bundle-size), are plain ESM outside every project. */
const configFiles = {
  files: ['eslint.config.js', 'eslint.config.mjs', 'dist-rules.js'],
  extends: [tseslint.configs.disableTypeChecked],
};

/** Node scripts (build, install, deploy and their tests): plain JavaScript outside every TypeScript project. */
const nodeScripts = {
  files: ['**/*.mjs', '**/*.cjs'],
  extends: [tseslint.configs.disableTypeChecked],
  languageOptions: { globals: globals.node },
};

/** What both presets add to the typescript-eslint configs. */
const house = {
  // A disable comment that no longer suppresses anything fails, so stale exceptions do not pile up.
  linterOptions: { reportUnusedDisableDirectives: 'error' },
  rules: {
    // Destructuring a field away is how a copy without it is written: `const { secret: _secret, ...rest } = value`.
    '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
  },
};

/**
 * Ceilings on size and nesting, so a file or function stays readable however many changes it collects. Findings in
 * code older than these rules are frozen in each package's eslint-suppressions.json; new code stays under them. Tests
 * may run long (a describe block is one function) and nest callbacks, so only those two are off for test files.
 */
const size = [
  {
    rules: {
      complexity: ['error', 20],
      'max-depth': ['error', 4],
      'max-lines': ['error', { max: 1000, skipBlankLines: true, skipComments: true }],
      'max-lines-per-function': ['error', { max: 120, skipBlankLines: true, skipComments: true }],
      'max-nested-callbacks': ['error', 4],
      'max-params': ['error', 5],
    },
  },
  {
    files: ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**'],
    rules: { 'max-lines-per-function': 'off', 'max-nested-callbacks': 'off' },
  },
];

/** The strict config refuses numbers in templates too; a number prints the same everywhere, so it may. */
const numberTemplates = {
  rules: {
    '@typescript-eslint/restrict-template-expressions': [
      'error',
      {
        allowAny: false,
        allowBoolean: false,
        allowNullish: false,
        allowNumber: true,
        allowRegExp: false,
        allowNever: false,
      },
    ],
  },
};

/** Worker-specific house rules: no shared request promises (shared-promise.mjs) and no hardcoded MCP versions (mcp-version.mjs). */
const sharedPromises = [
  {
    plugins: {
      house: {
        rules: {
          'no-shared-promise': noSharedPromise,
          'no-hardcoded-mcp-version': noHardcodedMcpVersion,
        },
      },
    },
    rules: {
      'house/no-shared-promise': 'error',
      'house/no-hardcoded-mcp-version': 'error',
    },
  },
  {
    files: ['**/*.test.*', '**/test/**', '**/tests/**'],
    rules: {
      'house/no-shared-promise': 'off',
      'house/no-hardcoded-mcp-version': 'off',
    },
  },
];

/** Strict type-checked rules (Workers, packages and tools). */
export function worker(dir, ...extra) {
  return defineConfig(
    { ignores: ['node_modules/', '.wrangler/', 'dist/'] },
    js.configs.recommended,
    tseslint.configs.strictTypeChecked,
    typed(dir),
    house,
    ...size,
    numberTemplates,
    ...sharedPromises,
    configFiles,
    nodeScripts,
    ...extra,
  );
}

/** Text from mail, feeds, pages and models is untrusted: a UI renders it as text, never as raw HTML. */
const noRawHtml = {
  rules: {
    'no-restricted-syntax': [
      'error',
      {
        selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
        message: 'Render untrusted text as text; show mail HTML only in a sandboxed frame.',
      },
      {
        selector: 'AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]',
        message: 'Build DOM nodes and set textContent; never assign HTML strings.',
      },
    ],
  },
};

/**
 * React's rules of hooks with the React Compiler's checks (render purity, refs, effects), and accessible JSX (labels,
 * roles, keyboard). Both only look at components, hooks and JSX, so a UI without React passes them untouched.
 */
const react = [
  reactHooks.configs.flat['recommended-latest'],
  jsxA11y.flatConfigs.recommended,
  // A warning is a finding nobody fixes: a missing dependency fails like every other rule.
  { rules: { 'react-hooks/exhaustive-deps': 'error' } },
  // A box that scrolls must take focus so a keyboard can scroll it (axe scrollable-region-focusable, which ui_check
  // runs): the pattern is a labelled `role="region"` with tabIndex 0, so that role may take focus too.
  {
    rules: {
      'jsx-a11y/no-noninteractive-tabindex': [
        'error',
        { tags: [], roles: ['tabpanel', 'region'], allowExpressionValues: true },
      ],
    },
  },
];

/**
 * TanStack Query's own useMutation applies a render's options in a passive effect, so a mutate() between a commit and
 * that effect runs the previous render's mutationFn and callbacks. Every UI imports the one from @ziyixi/query-kit,
 * which always runs the latest committed render (its module is the one exception, by a disable comment).
 */
const mutations = {
  rules: {
    'no-restricted-imports': [
      'error',
      {
        paths: [
          {
            name: '@tanstack/react-query',
            importNames: ['useMutation'],
            message: "Import useMutation from '@ziyixi/query-kit': TanStack's may run the previous render's options.",
          },
        ],
      },
    ],
  },
};

/** Type-checked rules for a browser UI and its build scripts. */
export function web(dir, ...extra) {
  return defineConfig(
    { ignores: ['node_modules/', 'dist/', 'test-results/', 'playwright-report/'] },
    js.configs.recommended,
    tseslint.configs.recommendedTypeChecked,
    typed(dir),
    house,
    ...size,
    noRawHtml,
    ...react,
    mutations,
    configFiles,
    nodeScripts,
    ...extra,
  );
}

/**
 * Deploy scripts, owner tools and their tests (Node ESM, `.mts` run by tsx): the strict rules that need no type
 * information, with Node's globals. A directory that gains a tsconfig moves to `worker`.
 */
export function scripts(dir, ...extra) {
  return defineConfig(
    { ignores: ['node_modules/'] },
    js.configs.recommended,
    tseslint.configs.strict,
    house,
    ...size,
    { languageOptions: { globals: globals.node } },
    ...extra,
  );
}
