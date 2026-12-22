/** The test of one compiled AI feature (defs.bzl): its model may be called, and it has passed its exam. No model call. */
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** What keeps a feature from being released; empty when nothing does. */
export function problems(feature, callers, scorecards) {
  const found = [];
  if (!callers[feature.caller]?.generate.includes(feature.model))
    found.push(`${feature.caller} may not call ${feature.model} (packages/model-router-client/src/caller-models.json)`);
  if (scorecards === null) return found;
  const own = scorecards.filter((card) => card.feature === feature.exam && card.prompt_sha256 === feature.digest);
  const card = own.find(({ model, effort }) => model === feature.model && effort === feature.effort);
  if (own.length === 0) found.push(`no exam of this prompt and output format (digest ${feature.digest})`);
  else if (card === undefined) found.push(`no exam of ${feature.model} at effort ${feature.effort}`);
  else if (!card.passed) found.push(`${feature.model} at effort ${feature.effort} did not pass its exam`);
  return found;
}

function main([featurePath, callersPath, scorecardsPath]) {
  const feature = read(featurePath);
  const found = problems(feature, read(callersPath), scorecardsPath === undefined ? null : read(scorecardsPath));
  if (scorecardsPath === undefined) console.log(`${feature.name} has no exam: ${process.env.UNEXAMINED}`);
  for (const problem of found) console.error(`${feature.name}: ${problem}`);
  if (found.length) {
    console.error(`Run python3 tools/evals/run.py ${feature.exam} and commit its scorecard.`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
