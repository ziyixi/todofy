/**
 * Reads an application's own code for an exam: prompts, schemas and reply readers come from the source that ships, so
 * an exam never holds a copy that could fall behind.
 *
 * stdin {"root", "calls": [{"file", "name", "args"?}]}: each call answers the export's value, or, with args, what the
 * function returns. A {"$set": [...]} argument becomes a Set. stdout: the answers in order.
 *
 * An AI feature's module (`feature.ts`, compiled from `feature.prompt` by Bazel) is not in the source tree, so it is
 * compiled here when the application's code imports it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Whole characters: a chunk may end inside one.
process.stdin.setEncoding('utf8');
let text = '';
for await (const part of process.stdin) text += part;
const { root, calls } = JSON.parse(text, (_name, value) => (Array.isArray(value?.$set) ? new Set(value.$set) : value));

const declaration = (url) => fileURLToPath(url).replace(/\.ts$/, '.prompt');
registerHooks({
  resolve(specifier, context, next) {
    const url = /^\..*\.ts$/.test(specifier) && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (url === null || existsSync(url) || !existsSync(declaration(url))) return next(specifier, context);
    return { url: `${url.href}?declared`, format: 'module', shortCircuit: true };
  },
  load(url, context, next) {
    if (!url.endsWith('?declared')) return next(url, context);
    const compile = join(root, 'tools/ai/compile.mjs');
    const { status, stdout, stderr } = spawnSync(process.execPath, [compile, declaration(url.slice(0, -9))], {
      encoding: 'utf8',
    });
    if (status !== 0) throw new Error(stderr);
    const name = JSON.parse(stdout)
      .name.split('.')[1]
      .replaceAll(/-(.)/g, (_, letter) => letter.toUpperCase());
    return { format: 'module', source: `export const ${name} = ${stdout};`, shortCircuit: true };
  },
});

const answers = [];
for (const { file, name, args } of calls) {
  const module = await import(pathToFileURL(join(root, file)).href);
  if (!(name in module)) throw new Error(`${file} exports no ${name}`);
  answers.push((args ? await module[name](...args) : module[name]) ?? null);
}
process.stdout.write(JSON.stringify(answers));
