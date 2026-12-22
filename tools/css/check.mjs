// Every CSS file outside the website keeps one layout and draws its colours from the shared tokens.
//
// Layout: Prettier with the root .prettierrc.yaml leaves each file unchanged (what the root .prettierignore names
// aside), as the lint tests hold TypeScript and JavaScript to it.
//
// Rules: stylelint's recommended rules (mistakes: unknown properties, duplicate selectors, a later selector that an
// earlier one overrides), plus the design system's: a colour is a token, so a raw colour (hex, a named colour, rgb(),
// hsl(), oklch() and the other colour functions) belongs only in packages/ui-tokens/src/tokens.css, and `!important`
// is not how a rule wins; and every page is light, so no file asks for prefers-color-scheme. Findings in files older
// than these rules are frozen per file and rule in stylelint_baseline.json: a count that rises fails, one that falls
// passes and says so.
//
//   bazel test //tools/css:check
//   CSS_CHECK=format bazel run //tools/css:check     format every CSS file in the source tree (pnpm format does too)
//   CSS_CHECK=baseline bazel run //tools/css:check   rewrite the counts whole with today's (only after a fix with
//                                                    nothing new found, or when a rule is first added)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import recommended from 'stylelint-config-recommended';
import prettier from 'prettier';
import stylelint from 'stylelint';

/** The only files that may spell a colour out: the shared token definitions. */
export const TOKEN_FILES = new Set(['packages/ui-tokens/src/tokens.css']);

const COLOUR_FUNCTIONS = ['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'];

/** The stylelint rules for one file. */
export function rules(file) {
  const tokens = TOKEN_FILES.has(file);
  return {
    ...recommended.rules,
    'color-no-hex': tokens ? null : true,
    'color-named': tokens ? null : 'never',
    'function-disallowed-list': tokens ? null : COLOUR_FUNCTIONS,
    'declaration-no-important': true,
    'media-feature-name-disallowed-list': ['prefers-color-scheme'],
  };
}

/** Counts above the baseline (fail) and below it (pass, say so); both keyed "file rule". */
export function compare(counts, baseline) {
  const up = [];
  const down = [];
  const keys = new Set([...Object.keys(counts), ...Object.keys(baseline)]);
  for (const key of [...keys].sort()) {
    const now = counts[key] ?? 0;
    const frozen = baseline[key] ?? 0;
    if (now > frozen) up.push(`${key}: ${String(frozen)} -> ${String(now)}`);
    if (now < frozen) down.push(`${key}: ${String(frozen)} -> ${String(now)}`);
  }
  return { up, down };
}

function flatten(baseline) {
  const out = {};
  for (const [file, perRule] of Object.entries(baseline)) {
    for (const [rule, count] of Object.entries(perRule)) out[`${file} ${rule}`] = count;
  }
  return out;
}

function nest(counts) {
  const out = {};
  for (const [key, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
    const [file, rule] = key.split(' ');
    out[file] = { ...out[file], [rule]: count };
  }
  return out;
}

async function lint(root, files, fileRoot = root) {
  const counts = {};
  const unformatted = [];
  const config = resolve(root, '.prettierrc.yaml');
  const ignorePath = resolve(root, '.prettierignore');
  for (const file of files) {
    const path = resolve(fileRoot, file);
    const code = readFileSync(path, 'utf8');
    if (!(await prettier.getFileInfo(path, { ignorePath })).ignored) {
      const options = await prettier.resolveConfig(path, { config, editorconfig: false });
      if (options === null) throw new Error(`no ${config}`);
      if ((await prettier.format(code, { ...options, filepath: path })) !== code) unformatted.push(file);
    }
    const { results } = await stylelint.lint({ code, codeFilename: path, config: { rules: rules(file) } });
    for (const warning of results.flatMap((result) => result.warnings)) {
      const key = `${file} ${warning.rule}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return { counts, unformatted };
}

async function formatFiles(workspace, sourceRoot, files) {
  const config = join(workspace, '.prettierrc.yaml');
  const ignorePath = join(workspace, '.prettierignore');
  const base = sourceRoot ? join(workspace, sourceRoot) : workspace;
  for (const file of files) {
    const path = join(base, file);
    if (!sourceRoot && (await prettier.getFileInfo(path, { ignorePath })).ignored) continue;
    const options = await prettier.resolveConfig(path, { config, editorconfig: false });
    const code = readFileSync(path, 'utf8');
    const formatted = await prettier.format(code, { ...options, filepath: path });
    if (formatted !== code) writeFileSync(path, formatted);
  }
}

async function main() {
  const mode = process.env.CSS_CHECK ?? '';
  const workspace = process.env.BUILD_WORKSPACE_DIRECTORY;
  const sourceRoot = process.env.CSS_SOURCE_ROOT ?? '';
  if (mode !== '' && (workspace === undefined || !['format', 'baseline'].includes(mode))) {
    throw new Error('CSS_CHECK is `format` or `baseline`, under `bazel run`');
  }
  const root = process.env.TEST_SRCDIR
    ? resolve(process.env.TEST_SRCDIR, process.env.TEST_WORKSPACE)
    : resolve(process.env.JS_BINARY__RUNFILES ?? `${process.argv[1]}.runfiles`, '_main');
  const files = JSON.parse(readFileSync(resolve(root, process.argv[2]), 'utf8'));
  const baselineArg = process.argv[3] ?? 'tools/css/stylelint_baseline.json';
  const resolvedBaseline = resolve(root, baselineArg);
  const fileRoot = sourceRoot ? dirname(resolvedBaseline) : root;

  if (mode === 'format') {
    await formatFiles(workspace, sourceRoot, files);
    return;
  }

  const { counts, unformatted } = await lint(root, files, fileRoot);
  if (mode === 'baseline') {
    const target = sourceRoot ? join(workspace, sourceRoot, 'stylelint_baseline.json') : join(workspace, baselineArg);
    writeFileSync(target, `${JSON.stringify(nest(counts), null, 2)}\n`);
    console.log(`stylelint: froze ${String(Object.values(counts).reduce((a, b) => a + b, 0))} findings`);
    return;
  }
  const { up, down } = compare(counts, flatten(JSON.parse(readFileSync(resolvedBaseline, 'utf8'))));
  if (down.length > 0) {
    console.log('stylelint: counts fell; record them with `CSS_CHECK=baseline bazel run` on this target:');
    for (const line of down) console.log(`  ${line}`);
  }
  if (unformatted.length > 0) {
    console.error(
      'Prettier would reformat these CSS files (rule CSS); run `pnpm format` (or `CSS_CHECK=format bazel run`):',
    );
    for (const file of unformatted) console.error(`  ${file}`);
    process.exitCode = 1;
  }
  if (up.length > 0) {
    console.error(
      'New stylelint findings (rule CSS in tools/rules/rules.toml: use a token from @ziyixi/ui-tokens; the baseline ' +
        'only freezes old CSS):',
    );
    for (const line of up) console.error(`  ${line}`);
    process.exitCode = 1;
  }
  console.log(`CSS: ${String(files.length)} files checked`);
}

await main();
