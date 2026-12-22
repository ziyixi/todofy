import { sha256 } from "../../src/lib/content/hash";
import {
  CONTENT_SCHEMA_VERSION,
  type ContentSnapshot,
  type Post,
} from "../../src/lib/content/schema";

export interface SegmentPayloadContract {
  contentType: string | undefined;
  requestUrl: string;
  responseUrl: string;
  status: number;
}

export interface FixtureDeploymentPolicy {
  allowFixture: boolean;
  baseUrl: string;
  sourceMode: "empty" | "fixture" | "notion";
}

export function makePost(slug = "published-note", overrides: Partial<Post> = {}): Post {
  const sourceKey = overrides.sourceKey ?? sha256(slug);
  return {
    sourceKey,
    feedGuid: `urn:ziyixi:post:${sourceKey}`,
    slug,
    title: "A published note",
    summary: "Public article metadata.",
    language: "en",
    publishedAt: "2026-01-01T00:00:00.000Z",
    tags: [],
    blocks: [
      {
        id: "public-paragraph",
        type: "paragraph",
        richText: [{ text: "Public article body." }],
        children: [],
      },
    ],
    toc: [],
    media: [],
    ...overrides,
  };
}

export function makeSnapshot(
  posts: Post[] = [],
  overrides: Partial<ContentSnapshot> = {},
): ContentSnapshot {
  return {
    schemaVersion: CONTENT_SCHEMA_VERSION,
    sourceMode: posts.length ? "fixture" : "empty",
    posts,
    media: [],
    redirects: [],
    ...overrides,
  };
}

export function makeNotionPage(index: number, value: Post, status = "Published") {
  const richText = (text: string) => ({ type: "rich_text", rich_text: [{ plain_text: text }] });
  return {
    id: index.toString(16).padStart(32, "0"),
    last_edited_time: "2025-02-01T00:00:00.000Z",
    properties: {
      Title: { type: "title", title: [{ plain_text: value.title }] },
      Slug: richText(value.slug),
      Summary: richText(value.summary),
      Status: { type: "status", status: { name: status } },
      PublishedAt: { type: "date", date: { start: value.publishedAt } },
      Language: { type: "select", select: { name: value.language } },
      Tags: { type: "multi_select", multi_select: [] },
      ...(value.translationKey !== undefined
        ? { TranslationKey: richText(value.translationKey) }
        : {}),
    },
  };
}

function parseHttpUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is not an absolute URL: ${value}`);
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`${label} must be an HTTP(S) URL without credentials: ${value}`);
  }
  return parsed;
}

export function assertEquivalentCanonical(actual: string, expected: string): void {
  const actualUrl = parseHttpUrl(actual, "canonical URL");
  const expectedUrl = parseHttpUrl(expected, "expected canonical URL");
  const actualParts = [actualUrl.origin, actualUrl.pathname, actualUrl.search, actualUrl.hash];
  const expectedParts = [
    expectedUrl.origin,
    expectedUrl.pathname,
    expectedUrl.search,
    expectedUrl.hash,
  ];
  if (actualParts.some((part, index) => part !== expectedParts[index])) {
    throw new Error(
      `canonical URL mismatch: expected ${expectedUrl.href}, received ${actualUrl.href}`,
    );
  }
}

export function assertFixtureDeploymentPolicy(policy: FixtureDeploymentPolicy): void {
  if (policy.sourceMode !== "fixture") return;
  if (!policy.allowFixture) {
    throw new Error("fixture deployment contracts require an explicit local-test opt-in");
  }
  const baseUrl = parseHttpUrl(policy.baseUrl, "fixture deployment base URL");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname)) {
    throw new Error("fixture deployment contracts are allowed only for a local server");
  }
}

/**
 * The static export stores each route's React Server Component payloads as files next to its HTML
 * (Next 16 segment prefetching): `<route>/__next._tree.txt` is requested before every client-side
 * navigation to that route. The old `?_rsc=` + `RSC: 1` contract belonged to a Next.js server.
 */
export function makeSegmentTreePath(pathname: string): string {
  const url = new URL(pathname, "https://deployment-contract.invalid");
  if (url.origin !== "https://deployment-contract.invalid" || url.hash || url.search) {
    throw new Error(`Route must be a root-relative path without query or fragment: ${pathname}`);
  }
  const base = url.pathname.replace(/\/+$/, "");
  return `${base}/__next._tree.txt`;
}

export function assertSegmentPayloadResponse(contract: SegmentPayloadContract): void {
  if (contract.status !== 200) {
    throw new Error(`Segment payload must be 200, received ${contract.status}`);
  }
  const mediaType = contract.contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "text/plain") {
    throw new Error(`Segment payload must use text/plain, received ${mediaType ?? "missing"}`);
  }
  const requestUrl = parseHttpUrl(contract.requestUrl, "segment payload request URL");
  const responseUrl = parseHttpUrl(contract.responseUrl, "segment payload response URL");
  if (
    requestUrl.origin !== responseUrl.origin ||
    requestUrl.pathname !== responseUrl.pathname ||
    requestUrl.search !== responseUrl.search
  ) {
    throw new Error(
      `Segment payload changed origin or route: requested ${requestUrl.href}, received ${responseUrl.href}`,
    );
  }
}

/** Notion's own file hosts and bucket, and any signed (temporary) storage link. */
const PRIVATE_FILE_URL =
  /https:\/\/[^\s"'<>]*(?:file\.notion\.so|notion-static\.com|prod-files-secure|X-Amz-Signature=)/i;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Refuses private source material in a served page. `publishedContent` is the prepared snapshot:
 * a UUID an article itself shows is public (the Notion adapter keeps Notion's own IDs out of it).
 * Without it (a recorded release, checked against its snapshot when it was built) UUIDs are not judged.
 */
export function assertNoPrivateSourceMaterial(
  pathname: string,
  text: string,
  options: { secrets: string[]; publishedContent?: string },
): void {
  if (options.secrets.some((secret) => text.includes(secret))) {
    throw new Error(`${pathname} contains a release credential or data source ID.`);
  }
  if (PRIVATE_FILE_URL.test(text)) {
    throw new Error(`${pathname} contains a Notion file link or a signed storage link.`);
  }
  if (options.publishedContent === undefined) return;
  const published = options.publishedContent.toLowerCase();
  if ((text.match(UUID) ?? []).some((id) => !published.includes(id.toLowerCase()))) {
    throw new Error(`${pathname} contains a UUID that is not part of its published content.`);
  }
}
