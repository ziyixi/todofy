// Runs a package's ESLint over the files its lint test declares (the manifest eslint_test writes).
//
// Old findings are frozen in the package's eslint-suppressions.json (ESLint's bulk suppressions): ESLint reads it from
// the package directory, a rule's count rising in a file fails, a count falling passes (two branches that each fix one
// finding then merge green). Write or shrink the file from the source tree with `bazel run`:
//
//   ESLINT_SUPPRESSIONS=prune bazel run //<package>:lint   drop counts that fell (after fixing findings)
//   ESLINT_SUPPRESSIONS=all bazel run //<package>:lint     freeze every current finding (turning a rule on)
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const SUPPRESSIONS = 'eslint-suppressions.json';
const mode = process.env.ESLINT_SUPPRESSIONS ?? '';
const workspace = process.env.BUILD_WORKSPACE_DIRECTORY;
if (mode !== '' && (workspace === undefined || !['all', 'prune'].includes(mode))) {
  throw new Error('ESLINT_SUPPRESSIONS is `all` or `prune`, under `bazel run`');
}

const root = process.env.TEST_SRCDIR
  ? resolve(process.env.TEST_SRCDIR, process.env.TEST_WORKSPACE)
  : resolve(process.env.JS_BINARY__RUNFILES ?? process.env.RUNFILES_DIR ?? `${process.argv[1]}.runfiles`, '_main');
const [manifest, binary] = process.argv.slice(2);
const { args, files } = JSON.parse(readFileSync(resolve(root, manifest), 'utf8'));
const extra = [];
if (mode !== '') {
  // The test's working directory is the package (js_test chdir); the file goes to the package in the source tree.
  const target = join(workspace, relative(root, process.cwd()), SUPPRESSIONS);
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
