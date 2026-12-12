# Private name v1

When public text names the private application, and what a mask must leave. The repository and its Actions logs are
public and never spell the private submodule's application name ([AGENTS](../../AGENTS.md)). Several scanners look for
it, each with its own regular expression; before this contract they disagreed, and the handoff check's mask printed a
name joined to other text by `_` (or by a letter) into the public log. The rules and what they guarantee live in one
Lean file, [PrivateName.lean](PrivateName.lean). Nothing is generated from Lean: each scanner stays hand-written and
runs the cases Lean exports.

## Rules

- **`substring`**: the name in any ASCII case, anywhere, also inside a longer word.
- **`word`**: such an occurrence with no ASCII letter or digit right before or after it, so `_`, `-`, `.`, `/`,
  spaces, punctuation, line breaks and non-ASCII characters end it (the private repository's deny-list scan uses this
  level too).
- A scanner registered at a level flags a text exactly when its level says.
- A mask leaves no `substring` occurrence and returns a text without one unchanged.

`mentions_contains` proves a `word` occurrence is a `substring` one; `masked_passes_both` proves text a correct mask
wrote passes both levels, so masking at `substring` is enough for every scanner and for the public log.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `PrivateName.lean`) and 1,545 texts
written as pieces: `["lit", text]` (context characters), `["name", style]` (the whole name in lower, upper, title,
alternating or last-upper case), `["head", style]` and `["tail", style]` (the name without its last or first letter)
and `["split", style, sep]` (the name with `sep` after its first letter). Each text has its `word` and `substring`
answer. The name is never in this public contract or its cases: each test writes its implementation's own copy of the
name in, with `private_name_cases.py`, which refuses a name whose letters appear in a context piece (the answers would
no longer hold). The texts put every context (nothing, punctuation, `_`, a digit, ASCII letters, a non-ASCII letter,
a line break) on both sides of the name in every style, the broken forms in the same contexts, the name twice, and
texts without it.

Before writing the cases the exporter checks their answers on a stand-in name against the definitions, and that they
catch scanners that ignore case only for one case, treat `_` or non-ASCII letters as part of a word, use Python's `\w`
for word edges, flag substrings when claiming words (or only words when claiming substrings), drop separators before
matching, match the name without its last letter, or read only the first line; and masks that mask only whole words,
only the case they were given, only the first occurrence, the whole text, or the name without its last letter.

## Implementations

[implementations.json](implementations.json) lists every scanner and mask that runs the cases, with its level:

| id | Code | Level |
| --- | --- | --- |
| `docs-audit` | `.github/scripts/private_name_scan.py` `findings` (docs_audit.py's scan of all Markdown) | `substring` |
| `docs-audit-mask` | the same file's `shown` | mask |
| `handoff-check` | `tools/handoff/handoff_check.py` `privacy` (R8, lines and file names) | `word` |
| `handoff-mask` | the same file's `shown` | mask |
| `merged-log` | `tools/handoff/merged.py` `Message.annotation` (the merged-branch check's public log) | mask |

The private repository's deny-list scan of the parent's handoff files (rule P1, level `word`) and the mask of the
paths it prints into the public log run the same cases in its own `ci/test_private_name_contract.py`, with each name
of its deny-list the cases hold for (a name of ASCII letters none of whose letters is a context piece). They are not in
implementations.json because the parent's own checks run without the private checkout; the private test reads the
cases through `@personal_cloud//contracts/private-name-v1:cases`.

[.github/scripts/test_private_name_guards.py](../../.github/scripts/test_private_name_guards.py) finds every public
code file that builds the name from pieces and requires it to be one of these sources, a registered synthetic input
(a test that only writes the name into its data) or a waiver in [exceptions.toml](exceptions.toml). Waivers only
shrink: when a waived scanner runs the cases, register it and delete its waiver in the same commit.

## Check

    bazel test //contracts/private-name-v1:check //tools/handoff:check //.github/scripts:private_name_contract_test
