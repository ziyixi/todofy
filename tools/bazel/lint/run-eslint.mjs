// Runs a package's ESLint over the files its lint test declares (the manifest eslint_test writes), then checks that
// Prettier (the root .prettierrc.yaml) leaves each of them unchanged.
//
// Old findings are frozen in the package's eslint-suppressions.json (ESLint's bulk suppressions): ESLint reads it from
// the package directory, a rule's count rising in a file fails, a count falling passes (two branches that each fix one
// finding then merge green). Write or shrink the file from the source tree with `bazel run`:
//
//   ESLINT_SUPPRESSIONS=prune bazel run //<package>:lint   drop counts that fell (after fixing findings)
//   ESLINT_SUPPRESSIONS=all bazel run //<package>:lint     freeze every current finding (turning a rule on)
//
// `PRETTIER=write bazel run //<package>:lint` formats the package's files in the source tree (as `pnpm format` does for
// the whole repository).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const SUPPRESSIONS = 'eslint-suppressions.json';
const FORMATTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const mode = process.env.ESLINT_SUPPRESSIONS ?? '';
const write = process.env.PRETTIER ?? '';
const workspace = process.env.BUILD_WORKSPACE_DIRECTORY;
if (mode !== '' && (workspace === undefined || !['all', 'prune'].includes(mode))) {
  throw new Error('ESLINT_SUPPRESSIONS is `all` or `prune`, under `bazel run`');
}
if (write !== '' && (workspace === undefined || write !== 'write')) {
  throw new Error('PRETTIER is `write`, under `bazel run`');
}

const root = process.env.TEST_SRCDIR
  ? resolve(process.env.TEST_SRCDIR, process.env.TEST_WORKSPACE)
  : resolve(process.env.JS_BINARY__RUNFILES ?? process.env.RUNFILES_DIR ?? `${process.argv[1]}.runfiles`, '_main');
const [manifest, binary] = process.argv.slice(2);
const { args, files, format, source: directory } = JSON.parse(readFileSync(resolve(root, manifest), 'utf8'));
if ((mode !== '' || write !== '') && directory === null) {
  throw new Error(
    "this package's repository is not in the source tree: its eslint_test names its directory (source_root)",
  );
}
// The test's working directory is the package (js_test chdir); files are relative to it. In the source tree it is
// the package's directory (`directory`, below the private checkout's for its packages).
const source = (file) => join(workspace, directory, file);
// Every file takes the root's options, the private checkout's too (its runfiles sit beside the main repository's).
const config = resolve(root, '.prettierrc.yaml');

/** The files Prettier would change; under PRETTIER=write, formats them in the source tree instead. */
async function unformatted() {
  const prettier = await import('prettier');
  // The root .prettierignore names the files a generator writes byte for byte.
  const ignorePath = resolve(root, '.prettierignore');
  const out = [];
  for (const file of files.filter((name) => FORMATTED.test(name))) {
    if ((await prettier.getFileInfo(resolve(file), { ignorePath })).ignored) continue;
    const options = await prettier.resolveConfig(resolve(file), { config, editorconfig: false });
    if (options === null) throw new Error(`no ${config}`);
    const text = readFileSync(write === '' ? file : source(file), 'utf8');
    const formatted = await prettier.format(text, { ...options, filepath: resolve(file) });
    if (formatted === text) continue;
    if (write === '') out.push(file);
    else writeFileSync(source(file), formatted);
  }
  return out;
}

if (write !== '') {
  await unformatted();
  process.exit(0);
}
const extra = [];
if (mode !== '') {
  // The file goes to the package in the source tree.
  const target = source(SUPPRESSIONS);
  if (mode === 'all') rmSync(target, { force: true });
  else if (!existsSync(target)) throw new Error(`no ${SUPPRESSIONS} to prune at ${target}`);
  extra.push(mode === 'all' ? '--suppress-all' : '--prune-suppressions', '--suppressions-location', target);
} else {
  // A warning fails too: a rule is either worth an error or off.
  extra.push('--pass-on-unpruned-suppressions', '--max-warnings=0');
}
const result = spawnSync(resolve(root, binary), [...args, ...extra, ...files], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (mode === '' && process.exitCode !== 0) {
  console.error(
    'ESLint findings: rule LINT-TS (and rule SIZE for complexity and the max-* limits) in tools/rules/rules.toml ' +
      'says how to fix them; the suppressions file only freezes findings older than a rule.',
  );
}
if (format && mode === '') {
  const changed = await unformatted();
  if (changed.length > 0) {
    console.error(
      `Prettier would reformat ${changed.length} file(s) (rule FORMAT-TS); run \`pnpm format\` (or ` +
        `\`PRETTIER=write bazel run\` on this lint):\n  ${changed.join('\n  ')}`,
    );
    process.exitCode = 1;
  }
}
