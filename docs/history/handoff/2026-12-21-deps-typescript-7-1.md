Branch: claude/deps-typescript-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: tools

## Done

- TypeScript 7 moved from 7.0.2 to 7.1.2 in the pnpm catalog, `pnpm-lock.yaml` and `typescript.deps`.
- rules_ts 3.10.1 is patched for it (`tools/bazel/rules_ts_typescript_7_1_2.patch`): the platform packages' integrity,
  and the options validator's resolver from the rules_ts main branch. Delete the patch with the first release that has
  both.
- The mini timer's Document Picture-in-Picture declaration now equals the one TypeScript 7.1 ships.
- The peer rule for typescript-eslint's optional native backend is gone: its range accepts 7.1.2.

## Verification

- Every type-check target of the repository, the private part included, built locally with 7.1.2.
- CI: `CI gate`.

## Not done

- typescript-eslint and Next.js still read the TypeScript 6.0 API; the alias stays.
