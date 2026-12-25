import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { parse } from "smol-toml";
import { describe, expect, it, vi } from "vitest";

import { CloudflareApi, WranglerCli } from "../../scripts/release/cloudflare";
import { identityWait, waitForIdentity } from "../../scripts/release/live-identity";
import { liveOrigin, otherOrigins, parseWorkerConfig } from "../../scripts/release/worker-config";

const expected = {
  codeSha: "a".repeat(40),
  contentHash: "c".repeat(64),
  configHash: "b".repeat(64),
  schemaVersion: 1 as const,
};
const old = { ...expected, codeSha: "d".repeat(40) };

function answer(body: unknown, init: { status?: number; cacheControl?: string } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": init.cacheControl ?? "no-store, max-age=0",
    },
  });
}

function scripted(...responses: (Response | Error)[]) {
  const queue = [...responses];
  return vi.fn(async () => {
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof fetch;
}

const quiet = { sleep: async () => undefined, log: () => undefined };

describe("live identity verification", () => {
  it("needs the configured number of consecutive matches", async () => {
    const get = scripted(answer(old), answer(expected), answer(old), answer(expected));
    await expect(
      waitForIdentity("https://example.test", expected, {
        ...quiet,
        get,
        attempts: 6,
        consecutive: 3,
      }),
    ).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(6);
  });

  it("waits while some connections still reach a server with the old build", async () => {
    const waits: number[] = [];
    const live = { ...identityWait("https://example.test"), log: () => undefined };
    const sleep = async (milliseconds: number) => void waits.push(milliseconds);
    // Each round of four reads gets old, new, old, new; from the third round on every server has the new build.
    const mixed = [answer(old), answer(expected), answer(old), answer(expected)];
    const get = scripted(...mixed, ...mixed, answer(expected));
    await waitForIdentity("https://example.test", expected, { ...live, sleep, get });
    expect(get).toHaveBeenCalledTimes(5 * 4);
    expect(waits).toEqual([5_000, 5_000, 5_000, 5_000]);
  });

  it("fails after about a minute when one server never gets the build, or none does", async () => {
    let turn = 0;
    const alternating = async () => answer((turn += 1) % 2 === 1 ? old : expected);
    for (const get of [alternating, scripted(answer(old))]) {
      const waits: number[] = [];
      await expect(
        waitForIdentity("https://example.test", expected, {
          ...identityWait("https://example.test"),
          log: () => undefined,
          sleep: async (milliseconds) => void waits.push(milliseconds),
          get,
        }),
      ).rejects.toThrow(/does not serve the expected build identity/);
      expect(waits.reduce((sum, wait) => sum + wait, 0)).toBe(55_000);
    }
  });

  it("reads each time over a new connection, as a browser that comes later does", async () => {
    let connections = 0;
    const builds = new WeakMap<Socket, typeof expected>();
    const server = createServer(({ socket }, response) => {
      response.writeHead(200, { "Cache-Control": "no-store, max-age=0" });
      response.end(JSON.stringify(builds.get(socket)));
    });
    // The first and the third connection reach a server with the old build.
    server.on("connection", (socket) => {
      connections += 1;
      builds.set(socket, connections === 1 || connections === 3 ? old : expected);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await waitForIdentity(`http://127.0.0.1:${port}`, expected, {
        ...quiet,
        attempts: 6,
        consecutive: 3,
      });
      expect(connections).toBe(6);
    } finally {
      server.close();
    }
  });

  it("asks a local server once: it has one build from its start", async () => {
    const get = scripted(answer(old));
    const origin = "http://127.0.0.1:4173";
    await expect(
      waitForIdentity(origin, expected, { ...quiet, ...identityWait(origin), get }),
    ).rejects.toThrow(/does not serve the expected build identity/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("waits for a new hostname to become reachable, then checks the answer", async () => {
    const get = scripted(
      new Error("connect ECONNREFUSED"),
      answer({}, { status: 526 }),
      answer(expected),
    );
    await expect(
      waitForIdentity("https://example.test", expected, { ...quiet, get, reachAttempts: 3 }),
    ).resolves.toBeUndefined();
    await expect(
      waitForIdentity("https://example.test", expected, {
        ...quiet,
        get: scripted(new Error("no route")),
        reachAttempts: 2,
      }),
    ).rejects.toThrow(/never became reachable/);
  });

  it("refuses a cacheable, redirected or malformed identity", async () => {
    for (const response of [
      answer(expected, { cacheControl: "public, max-age=14400" }),
      answer(expected, { status: 308 }),
      answer({ codeSha: "x" }),
    ]) {
      await expect(
        waitForIdentity("https://example.test", expected, { ...quiet, get: scripted(response) }),
      ).rejects.toThrow();
    }
  });
});

describe("website wrangler.toml", () => {
  it("is an assets-only Worker without workers.dev or previews, on the Custom Domains www and the apex", async () => {
    const text = await readFile("wrangler.toml", "utf8");
    const config = parseWorkerConfig(text);
    expect(config.name).toBe("ziyixi-website");
    // The account's id, generated from config/resources.toml (its generated check holds the two equal).
    expect(config.accountId).toMatch(/^[0-9a-f]{32}$/);
    // Exactly the live state (docs/architecture.md "Hostnames"): wrangler replaces the Worker's Custom
    // Domains with this list at every release, so anything else would attach or detach a hostname.
    // No zone route and no preview host.
    expect(config.hostnames).toEqual(["www.ziyixi.science", "ziyixi.science"]);
    expect((parse(text) as { routes: unknown }).routes).toEqual([
      { pattern: "www.ziyixi.science", custom_domain: true },
      { pattern: "ziyixi.science", custom_domain: true },
    ]);
    expect(text).not.toMatch(/zone_name|website-preview/);
    // The full route contract runs on www; the apex must serve the same identity.
    expect(liveOrigin(config, "https://www.ziyixi.science")).toBe("https://www.ziyixi.science");
    expect(otherOrigins(config, "https://www.ziyixi.science")).toEqual(["https://ziyixi.science"]);
    expect(text).toContain('html_handling = "auto-trailing-slash"');
    expect(text).toContain('not_found_handling = "404-page"');
  });

  const base = `name = "ziyixi-website"\naccount_id = "${"f".repeat(32)}"\nworkers_dev = false\npreview_urls = false\n`;

  it("documents Custom Domain replacement and runs WranglerCli via output file", async () => {
    const config = await readFile("wrangler.toml", "utf8");
    expect(config).toContain("complete set of Custom Domains");
    expect(config).toMatch(/Removing a\s+(#\s+)?line detaches that hostname/);

    const dir = await mkdtemp(path.join(tmpdir(), "wrangler-cli-test-"));
    const argsLog = path.join(dir, "args.jsonl");
    const pnpmScript = path.join(dir, "fake-pnpm.cjs");
    const pnpmBin = path.join(dir, "pnpm");
    const version = "11111111-1111-4111-8111-111111111111";
    try {
      await writeFile(
        pnpmScript,
        [
          'const fs = require("node:fs");',
          `const logPath = ${JSON.stringify(argsLog)};`,
          'fs.appendFileSync(logPath, JSON.stringify(process.argv.slice(2)) + "\\n");',
          "const exitCode = Number(process.env.FAKE_WRANGLER_EXIT || 0);",
          "if (exitCode) process.exit(exitCode);",
          "const outPath = process.env.WRANGLER_OUTPUT_FILE_PATH;",
          "if (process.env.FAKE_WRANGLER_OUTPUT && outPath) {",
          "  fs.writeFileSync(outPath, process.env.FAKE_WRANGLER_OUTPUT);",
          "}",
        ].join("\n"),
      );
      await writeFile(
        pnpmBin,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(pnpmScript)} "$@"\n`,
        { mode: 0o755 },
      );
      const makeCli = (extraEnv: Record<string, string> = {}) =>
        new WranglerCli({
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ""}`,
            ...extraEnv,
          },
        });

      await expect(
        makeCli({
          FAKE_WRANGLER_OUTPUT: `${JSON.stringify({ type: "deploy", version_id: version })}\n`,
        }).firstDeploy("bootstrap msg"),
      ).resolves.toEqual({ versionId: version });

      const uploadLine = JSON.stringify({ type: "version-upload", version_id: version });
      await expect(
        makeCli({ FAKE_WRANGLER_OUTPUT: `${uploadLine}\n` }).uploadVersion("upload msg"),
      ).resolves.toEqual({ versionId: version });

      await expect(makeCli().deployVersion(version, "deploy msg")).resolves.toBeUndefined();
      await expect(makeCli().deployTriggers()).resolves.toBeUndefined();

      const recorded = (await readFile(argsLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(recorded).toEqual([
        ["exec", "wrangler", "deploy", "--message", "bootstrap msg", "--config", "wrangler.toml"],
        [
          "exec",
          "wrangler",
          "versions",
          "upload",
          "--message",
          "upload msg",
          "--config",
          "wrangler.toml",
        ],
        [
          "exec",
          "wrangler",
          "versions",
          "deploy",
          `${version}@100%`,
          "--message",
          "deploy msg",
          "--yes",
          "--config",
          "wrangler.toml",
        ],
        ["exec", "wrangler", "triggers", "deploy", "--config", "wrangler.toml"],
      ]);

      await expect(makeCli().deployVersion("not-a-uuid", "bad")).rejects.toThrow();
      await expect(
        makeCli({ FAKE_WRANGLER_OUTPUT: `${JSON.stringify({ type: "deploy" })}\n` }).firstDeploy(
          "missing version",
        ),
      ).rejects.toThrow();
      await expect(makeCli({ FAKE_WRANGLER_EXIT: "2" }).deployTriggers()).rejects.toThrow(
        /wrangler triggers deploy exited with 2/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("verifies the canonical host once attached, otherwise the first hostname", () => {
    const none = parseWorkerConfig(base);
    expect(none.hostnames).toEqual([]);
    expect(liveOrigin(none, "https://www.ziyixi.science")).toBeNull();
    expect(otherOrigins(none, "https://www.ziyixi.science")).toEqual([]);
    const apex = parseWorkerConfig(
      `${base}routes = [{ pattern = "ziyixi.science", custom_domain = true }]\n`,
    );
    expect(liveOrigin(apex, "https://www.ziyixi.science")).toBe("https://ziyixi.science");
    expect(otherOrigins(apex, "https://www.ziyixi.science")).toEqual([]);
    // The file order does not matter: www is the live hostname whenever it is listed.
    const both = parseWorkerConfig(
      `${base}routes = [{ pattern = "ziyixi.science", custom_domain = true }, { pattern = "www.ziyixi.science", custom_domain = true }]\n`,
    );
    expect(liveOrigin(both, "https://www.ziyixi.science")).toBe("https://www.ziyixi.science");
    expect(otherOrigins(both, "https://www.ziyixi.science")).toEqual(["https://ziyixi.science"]);
  });

  it("reads a whole-host zone route as its hostname", () => {
    const route = parseWorkerConfig(
      `${base}routes = [{ pattern = "ziyixi.science", custom_domain = true }, { pattern = "www.ziyixi.science/*", zone_name = "ziyixi.science" }]\n`,
    );
    expect(route.hostnames).toEqual(["ziyixi.science", "www.ziyixi.science"]);
    expect(liveOrigin(route, "https://www.ziyixi.science")).toBe("https://www.ziyixi.science");
    expect(otherOrigins(route, "https://www.ziyixi.science")).toEqual(["https://ziyixi.science"]);
    const onlyRoute = parseWorkerConfig(
      `${base}routes = [{ pattern = "www.ziyixi.science/*", zone_name = "ziyixi.science" }]\n`,
    );
    expect(liveOrigin(onlyRoute, "https://www.ziyixi.science")).toBe("https://www.ziyixi.science");
    const apexZone = parseWorkerConfig(
      `${base}routes = [{ pattern = "ziyixi.science/*", zone_name = "ziyixi.science" }]\n`,
    );
    expect(apexZone.hostnames).toEqual(["ziyixi.science"]);
    expect(liveOrigin(apexZone, "https://www.ziyixi.science")).toBe("https://ziyixi.science");
  });

  it("refuses partial or wildcard routes, a script, or a workers.dev copy", () => {
    const head = `name = "ziyixi-website"\naccount_id = "${"f".repeat(32)}"\n`;
    expect(() => parseWorkerConfig(`${head}workers_dev = true\npreview_urls = false\n`)).toThrow();
    expect(() =>
      parseWorkerConfig(`${head}main = "x.js"\nworkers_dev = false\npreview_urls = false\n`),
    ).toThrow(/assets-only/);
    const refused: [string, RegExp][] = [
      ['"www.ziyixi.science/*"', /Custom Domains .* or whole-host zone routes/],
      ['{ pattern = "www.ziyixi.science/*" }', /whole-host zone routes/],
      ['{ pattern = "www.ziyixi.science/*", zone_id = "abc" }', /whole-host zone routes/],
      [
        '{ pattern = "www.ziyixi.science/*", zone_name = "ziyixi.science", custom_domain = false }',
        /whole-host zone routes/,
      ],
      ['{ pattern = "www.ziyixi.science", custom_domain = true, zone_name = "x" }', /zone routes/],
      ['{ pattern = "www.ziyixi.science/*", custom_domain = true }', /bare hostname/],
      ['{ pattern = "www.ziyixi.science", zone_name = "ziyixi.science" }', /"<host>\/\*"/],
      ['{ pattern = "www.ziyixi.science/blog/*", zone_name = "ziyixi.science" }', /"<host>\/\*"/],
      ['{ pattern = "*.ziyixi.science/*", zone_name = "ziyixi.science" }', /"<host>\/\*"/],
      ['{ pattern = "*ziyixi.science/*", zone_name = "ziyixi.science" }', /"<host>\/\*"/],
      [
        '{ pattern = "https://www.ziyixi.science/*", zone_name = "ziyixi.science" }',
        /"<host>\/\*"/,
      ],
      ['{ pattern = "www.example.com/*", zone_name = "ziyixi.science" }', /outside its zone/],
      ['{ pattern = "wwwziyixi.science/*", zone_name = "ziyixi.science" }', /outside its zone/],
      [
        '{ pattern = "www.ziyixi.science/*", zone_name = "ziyixi.science" }, { pattern = "www.ziyixi.science", custom_domain = true }',
        /twice/,
      ],
    ];
    for (const [routes, message] of refused) {
      expect(
        () =>
          parseWorkerConfig(
            `${head}workers_dev = false\npreview_urls = false\nroutes = [${routes}]\n`,
          ),
        routes,
      ).toThrow(message);
    }
  });
});

describe("Cloudflare production state", () => {
  const config = { name: "ziyixi-website", accountId: "f".repeat(32), hostnames: [] };
  const version = "11111111-1111-4111-8111-111111111111";

  it("reads the version serving all traffic, or null before the first deploy", async () => {
    const live = new CloudflareApi({
      config,
      token: "t",
      fetchImpl: scripted(
        answer({
          success: true,
          result: { deployments: [{ versions: [{ version_id: version, percentage: 100 }] }] },
        }),
      ),
    });
    await expect(live.activeVersion()).resolves.toBe(version);
    const missing = new CloudflareApi({
      config,
      token: "t",
      fetchImpl: scripted(answer({ success: false, errors: [{ code: 10007 }] }, { status: 404 })),
    });
    await expect(missing.activeVersion()).resolves.toBeNull();
  });

  it("refuses a split deployment and API failures", async () => {
    const split = new CloudflareApi({
      config,
      token: "t",
      fetchImpl: scripted(
        answer({
          success: true,
          result: {
            deployments: [
              {
                versions: [
                  { version_id: version, percentage: 50 },
                  { version_id: version, percentage: 50 },
                ],
              },
            ],
          },
        }),
      ),
    });
    await expect(split.activeVersion()).rejects.toThrow(/splits traffic/);
    const denied = new CloudflareApi({
      config,
      token: "t",
      fetchImpl: scripted(answer({ success: false, errors: [{ code: 10000 }] }, { status: 403 })),
    });
    await expect(denied.activeVersion()).rejects.toThrow(/HTTP 403/);
  });
});
