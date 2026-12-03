import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const result = spawnSync(
  process.execPath,
  [
    resolve(dirname(require.resolve("wrangler/package.json")), "bin/wrangler.js"),
    "deploy",
    "--dry-run",
    "--config",
    "relay/wrangler.toml",
    "--outdir",
    resolve("relay_bundle"),
  ],
  { stdio: "inherit", env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" } },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
// Wrangler dates a README.md in its outdir; without it one code tree builds one relay archive.
rmSync(resolve("relay_bundle", "README.md"), { force: true });
