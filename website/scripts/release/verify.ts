import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { defaultSleep } from "./live-identity";

/** Runs a command, inheriting output; resolves with its exit code. */
export function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * The route contract (tests/e2e/deployment.spec.ts): every recorded route, asset hash, redirect,
 * 404, the segment payloads and a browser pass without console errors.
 */
export async function runDeploymentTests(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseUrl: string;
  expectedBuildInfoPath: string;
  contractPath?: string;
}): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    DEPLOYMENT_BASE_URL: options.baseUrl,
    EXPECTED_BUILD_INFO_PATH: options.expectedBuildInfoPath,
  };
  delete env.DEPLOYMENT_CONTRACT_PATH;
  if (options.contractPath) env.DEPLOYMENT_CONTRACT_PATH = options.contractPath;
  // Credentials are never needed by the route checks.
  delete env.CLOUDFLARE_API_TOKEN;
  delete env.GITHUB_TOKEN;
  const code = await run("pnpm", ["test:deployment"], { cwd: options.cwd, env });
  if (code !== 0) throw new Error(`Deployment route tests failed against ${options.baseUrl}.`);
}

/**
 * `wrangler dev` serving out/ with wrangler.toml (what `pnpm start` runs) until `stop()` is called.
 * The binary is started directly so stopping it does not make a package-manager wrapper log a failure.
 */
export async function startLocalServer(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  origin?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ origin: string; stop: () => Promise<void> }> {
  const origin = options.origin ?? "http://127.0.0.1:4173";
  const env: NodeJS.ProcessEnv = { ...options.env, WRANGLER_SEND_METRICS: "false" };
  delete env.CLOUDFLARE_API_TOKEN;
  const { hostname, port } = new URL(origin);
  const wrangler = path.join(options.cwd, "node_modules", ".bin", "wrangler");
  const args = ["dev", "--config", "wrangler.toml", "--ip", hostname, "--port", port];
  const child: ChildProcess = spawn(wrangler, args, {
    cwd: options.cwd,
    env,
    stdio: ["ignore", "inherit", "inherit"],
    detached: true,
  });
  const stop = async () => {
    if (child.exitCode !== null || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    await new Promise((resolve) => child.once("close", resolve));
  };
  const fetchImpl = options.fetchImpl ?? fetch;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error("The local asset server exited early.");
    try {
      const response = await fetchImpl(`${origin}/build-info.json`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return { origin, stop };
    } catch {
      // Not listening yet.
    }
    await defaultSleep(1_000);
  }
  await stop();
  throw new Error("The local asset server did not become ready.");
}
