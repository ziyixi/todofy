/** The test of one compiled AI feature (defs.bzl): its model may be called, and it has passed its exam. No model call. */
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * What keeps a feature from being released; empty when nothing does. `unexamined`, the reason for having no exam yet,
 * excuses a missing one but not a failed one, and is gone once an exam is there.
 */
export function problems(feature, callers, scorecards, unexamined = '') {
  const found = [];
  if (!callers[feature.caller]?.generate.includes(feature.model))
    found.push(`${feature.caller} may not call ${feature.model} (packages/model-router-client/src/caller-models.json)`);
  const own = scorecards.filter((card) => card.feature === feature.exam && card.prompt_sha256 === feature.digest);
  const card = own.find(({ model, effort }) => model === feature.model && effort === feature.effort);
  const tried = `${feature.model} at effort ${feature.effort}`;
  if (card !== undefined && !card.passed) found.push(`${tried} did not pass its exam`);
  else if (card !== undefined && unexamined) found.push(`${tried} has an exam: take out unexamined`);
  else if (card === undefined && !unexamined)
    found.push(`no exam of ${own.length === 0 ? `this prompt and output format (digest ${feature.digest})` : tried}`);
  return found;
}

function main([featurePath, callersPath, scorecardsPath]) {
  const feature = read(featurePath);
  const unexamined = process.env.UNEXAMINED;
  const found = problems(feature, read(callersPath), scorecardsPath ? read(scorecardsPath) : [], unexamined);
  if (unexamined) console.log(`${feature.name} has no exam of its default model: ${unexamined}`);
  for (const problem of found) console.error(`${feature.name}: ${problem}`);
  if (found.length) {
    console.error(`Run python3 tools/evals/run.py ${feature.exam} and commit its scorecard.`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
