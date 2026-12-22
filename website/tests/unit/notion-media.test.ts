import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ContentError } from "../../src/lib/content/errors";
import {
  createMediaResolver,
  fetchMediaWithUrlRefresh,
  fetchWithRetry,
  isManagedNotionMediaUrl,
  readLimitedResponseBody,
} from "../../scripts/content/notion/media";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

/** A PNG body in `chunks`, and whether its reader cancelled it. */
function chunkedResponse(chunks: number[][]) {
  const state = { cancelled: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(Uint8Array.from(chunk));
      else controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, body };
}

let publicDirectory: string;
beforeEach(async () => {
  publicDirectory = await mkdtemp(path.join(tmpdir(), "notion-media-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(publicDirectory, { recursive: true, force: true });
});

/** Every fetch answers `body` as `type`. */
const answering = (body: BodyInit, type: string) =>
  vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(body, { headers: { "content-type": type } }));

describe("Notion media streaming limits", () => {
  it("recognizes only exact configured media host suffixes", () => {
    expect(isManagedNotionMediaUrl("https://file.notion.so/uploaded.pdf")).toBe(true);
    expect(isManagedNotionMediaUrl("https://evilfile.notion.so.example.com/file")).toBe(false);
  });

  it("downloads a Notion-hosted PDF with a stable content-addressed path", async () => {
    answering("%PDF-1.4", "application/pdf");
    const result = await createMediaResolver({ publicDirectory }).resolveFile({
      kind: "pdf",
      notionBlockId: "pdf-block",
      url: "https://file.notion.so/uploaded.pdf",
    });
    expect(result.kind).toBe("pdf");
    expect(result.asset.path).toMatch(/^\/media\/[a-f0-9]{64}\.pdf$/);
    expect(await readFile(path.join(publicDirectory, result.asset.path.slice(1)), "utf8")).toBe(
      "%PDF-1.4",
    );
  });

  it("rejects an uploaded HTML embed before writing it to the public directory", async () => {
    answering("<script>alert(1)</script>", "text/html");
    await expect(
      createMediaResolver({ publicDirectory }).resolveFile({
        kind: "embed",
        notionBlockId: "html-block",
        url: "https://file.notion.so/uploaded.html",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    expect(await readdir(publicDirectory)).toEqual([]);
  });

  it("enforces a separate video byte limit while streaming", async () => {
    const { body, state } = chunkedResponse([
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ]);
    answering(body, "video/mp4");
    await expect(
      createMediaResolver({ publicDirectory, maxVideoBytes: 5 }).resolveFile({
        kind: "video",
        notionBlockId: "large-video",
        url: "https://file.notion.so/video.mp4",
      }),
    ).rejects.toMatchObject({ code: "MEDIA_TOO_LARGE" });
    expect(state.cancelled).toBe(true);
    expect(await readdir(publicDirectory)).toEqual([]);
  });

  it("rejects HTTP media before fetching despite allowing HTTP hyperlinks", async () => {
    const fetchSpy = answering("unexpected", "image/png");
    await expect(
      createMediaResolver({ publicDirectory })({
        notionBlockId: "http-image",
        url: "http://file.notion.so/image.png",
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_MEDIA_URL" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("combines a legal chunked response without Content-Length", async () => {
    const { body } = chunkedResponse([
      [1, 2],
      [3, 4, 5],
    ]);
    await expect(
      readLimitedResponseBody(new Response(body), {
        maxImageBytes: 5,
        maxTotalRemainingBytes: 20,
        notionBlockId: "block-1",
      }),
    ).resolves.toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
  });

  it.each([
    ["the per-image limit", 5, 20, "MEDIA_TOO_LARGE"],
    ["the remaining total budget", 20, 5, "MEDIA_TOTAL_TOO_LARGE"],
  ])(
    "cancels a chunked response immediately when %s is crossed",
    async (_name, maxImageBytes, maxTotalRemainingBytes, code) => {
      const { body, state } = chunkedResponse([
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ]);
      await expect(
        readLimitedResponseBody(new Response(body), {
          maxImageBytes,
          maxTotalRemainingBytes,
          notionBlockId: "block-2",
        }),
      ).rejects.toMatchObject({ code });
      expect(state.cancelled).toBe(true);
    },
  );

  const throttled = () =>
    new Response("throttled", { status: 429, headers: { "retry-after": "0" } });
  // [what, the answers in turn, the final status, the sleeps between them].
  it.each<[string, (() => Response)[], number, number[]]>([
    [
      "honors Retry-After and uses bounded backoff for 429 and 5xx responses",
      [throttled, () => new Response("unavailable", { status: 503 }), () => new Response("ok")],
      200,
      [0, 500],
    ],
    [
      "does not retry a permanent client error",
      [() => new Response("missing", { status: 404 })],
      404,
      [],
    ],
    [
      "retries a bounded network failure before succeeding",
      [
        () => {
          throw new TypeError("temporary socket failure");
        },
        () => new Response("ok"),
      ],
      200,
      [250],
    ],
  ])("%s", async (_name, answers, status, sleeps) => {
    const fetchImpl = vi.fn(async () => answers[fetchImpl.mock.calls.length - 1]!());
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    const response = await fetchWithRetry(new URL("https://example.com/image.png"), {
      timeoutMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });
    expect(response.status).toBe(status);
    expect(fetchImpl).toHaveBeenCalledTimes(answers.length);
    expect(sleep.mock.calls).toEqual(sleeps.map((ms) => [ms]));
  });

  it("refreshes an expired signed URL exactly once", async () => {
    const fetchResponse = vi
      .fn()
      .mockRejectedValueOnce(new ContentError("MEDIA_DOWNLOAD_FAILED", "expired", { status: 403 }))
      .mockResolvedValueOnce(new Response("image", { status: 200 }));
    const refreshUrl = vi.fn(async () => "https://file.notion.so/refreshed.png");

    const response = await fetchMediaWithUrlRefresh(
      { notionBlockId: "block-4", url: "https://file.notion.so/expired.png" },
      refreshUrl,
      fetchResponse,
    );

    expect(response.status).toBe(200);
    expect(refreshUrl).toHaveBeenCalledOnce();
    expect(refreshUrl).toHaveBeenCalledWith("block-4");
    expect(fetchResponse.mock.calls).toEqual([
      ["https://file.notion.so/expired.png"],
      ["https://file.notion.so/refreshed.png"],
    ]);
  });

  it("does not refresh a permanent media failure", async () => {
    const originalError = new ContentError("MEDIA_DOWNLOAD_FAILED", "missing", { status: 404 });
    const fetchResponse = vi.fn().mockRejectedValue(originalError);
    const refreshUrl = vi.fn(async () => "https://file.notion.so/refreshed.png");

    await expect(
      fetchMediaWithUrlRefresh(
        { notionBlockId: "block-5", url: "https://file.notion.so/missing.png" },
        refreshUrl,
        fetchResponse,
      ),
    ).rejects.toBe(originalError);
    expect(refreshUrl).not.toHaveBeenCalled();
    expect(fetchResponse).toHaveBeenCalledOnce();
  });
});
