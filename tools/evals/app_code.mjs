/**
 * Reads an application's own code for an exam: prompts, schemas and reply readers come from the source that ships, so
 * an exam never holds a copy that could fall behind.
 *
 * stdin {"root", "calls": [{"file", "name", "args"?}]}: each call answers the export's value, or, with args, what the
 * function returns. A {"$set": [...]} argument becomes a Set. stdout: the answers in order.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let text = '';
for await (const part of process.stdin) text += part;
const { root, calls } = JSON.parse(text, (_name, value) => (Array.isArray(value?.$set) ? new Set(value.$set) : value));

const answers = [];
for (const { file, name, args } of calls) {
  const module = await import(pathToFileURL(join(root, file)).href);
  if (!(name in module)) throw new Error(`${file} exports no ${name}`);
  answers.push((args ? await module[name](...args) : module[name]) ?? null);
}
process.stdout.write(JSON.stringify(answers));
