import http from "node:http";
import https from "node:https";
import { buffer } from "node:stream/consumers";

import { PublicationIdentitySchema } from "../../src/lib/content/publication-state";
import { sameIdentity, type BuildIdentity } from "./payload";

/** One GET that follows no redirect; `fetch` fits, `freshGet` is what a check of a live host needs. */
export type Get = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

export interface IdentityWaitOptions {
  get?: Get;
  sleep?: (milliseconds: number) => Promise<void>;
  log?: (message: string) => void;
  /** Tries while the host cannot be reached yet (a new Custom Domain's DNS and certificate, a new route). */
  reachAttempts?: number;
  reachDelayMs?: number;
  /** Rounds of reads once reachable; in `consecutive` rounds in a row every read must match. */
  attempts?: number;
  consecutive?: number;
  delayMs?: number;
  /** Reads of one round, at the same time and each over a connection of its own. */
  connections?: number;
}

/**
 * A live host, for about a minute. The servers behind it take a new version one after another: on 2026-12-24 three
 * reads in a row were right, and another connection still got the old build 16 seconds after the activation.
 */
export const LIVE_IDENTITY: IdentityWaitOptions = {
  attempts: 12,
  consecutive: 3,
  delayMs: 5_000,
  connections: 4,
};

/** How long the deployment test waits at `origin`: a local server (http) has one version from its start. */
export function identityWait(origin: string): IdentityWaitOptions {
  return origin.startsWith("https:") ? LIVE_IDENTITY : {};
}

/** Every read on a new connection: a kept one stays with one server, whose answers say nothing about the others. */
export const freshGet: Get = async (url, { headers, signal }) => {
  const { get } = url.startsWith("https:") ? https : http;
  const answer = await new Promise<http.IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, headers, signal }, resolve).on("error", reject);
  });
  const body = await buffer(answer);
  return new Response(body.byteLength === 0 ? null : body, {
    status: answer.statusCode ?? 0,
    headers: { "Cache-Control": answer.headers["cache-control"] ?? "" },
  });
};

type Read = { kind: "unreachable"; detail: string } | { kind: "answer"; identity: BuildIdentity };

async function readIdentity(origin: string, get: Get): Promise<Read> {
  let response: Response;
  try {
    response = await get(`${origin}/build-info.json`, {
      // Cloudflare may refuse a request that names no agent.
      headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": "node" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { kind: "unreachable", detail: "no connection" };
  }
  if (response.status >= 500) {
    // 5xx (e.g. 522/526 while a new Custom Domain's DNS and certificate settle) is retried;
    // anything else is an answer that must be correct.
    return { kind: "unreachable", detail: `HTTP ${response.status}` };
  }
  if (response.status !== 200) throw new Error(`build-info.json answered HTTP ${response.status}.`);
  const cacheControl = response.headers.get("cache-control") ?? "";
  if (!/(^|,)\s*no-store\s*(,|$)/i.test(cacheControl)) {
    throw new Error("build-info.json did not carry an explicit no-store cache policy.");
  }
  const body = (await response.json()) as unknown;
  return { kind: "answer", identity: PublicationIdentitySchema.parse(body) };
}

export const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Waits until every read of `consecutive` rounds in a row gets `expected` from `origin`. Logs commit identifiers
 * only, never response bodies.
 */
export async function waitForIdentity(
  origin: string,
  expected: BuildIdentity,
  options: IdentityWaitOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? ((message: string) => console.error(message));
  const { reachAttempts = 1, attempts = 1, consecutive = 1, connections = 1 } = options;
  const round = () =>
    Promise.all(
      Array.from({ length: connections }, () => readIdentity(origin, options.get ?? freshGet)),
    );

  let reads: Read[] = [];
  for (let attempt = 1; attempt <= reachAttempts; attempt += 1) {
    reads = await round();
    if (reads.some((read) => read.kind === "answer")) break;
    const detail = reads[0]?.kind === "unreachable" ? reads[0].detail : "";
    log(`${origin} not reachable yet (${detail}), attempt ${attempt}/${reachAttempts}`);
    if (attempt < reachAttempts) await sleep(options.reachDelayMs ?? 15_000);
  }
  if (!reads.some((read) => read.kind === "answer")) {
    throw new Error(`${origin} never became reachable.`);
  }

  let matches = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      await sleep(options.delayMs ?? 5_000);
      reads = await round();
    }
    const wrong = reads.filter(
      (read) => read.kind !== "answer" || !sameIdentity(read.identity, expected),
    );
    if (wrong.length === 0) {
      matches += 1;
      if (matches >= consecutive) return;
      continue;
    }
    matches = 0;
    const got = wrong.map((read) => (read.kind === "answer" ? read.identity.codeSha : read.detail));
    log(
      `identity mismatch on attempt ${attempt}/${attempts}: expected codeSha=${expected.codeSha}, got ${[...new Set(got)].join(", ")} in ${wrong.length} of ${reads.length} reads`,
    );
  }
  throw new Error(
    matches === 0
      ? `${origin} does not serve the expected build identity.`
      : `${origin} did not serve the expected identity ${consecutive} times in a row.`,
  );
}
