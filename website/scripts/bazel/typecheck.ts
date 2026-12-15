import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
// TypeScript 7 exports no bin path, only its package.json; its `tsc` sits beside it.
const tsc = join(dirname(require.resolve("@typescript/native/package.json")), "bin", "tsc");
for (const [entry, args] of [
  [require.resolve("next/dist/bin/next"), ["typegen"]],
  [tsc, ["--noEmit"]],
] as const) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    stdio: "inherit",
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
