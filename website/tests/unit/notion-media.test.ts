import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import sharp from "sharp";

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

function chunkedResponse(chunks: number[][], onCancel?: () => void): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (!chunk) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(Uint8Array.from(chunk));
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(body, { headers: { "content-type": "image/png" } });
}

describe("Notion media streaming limits", () => {
  it("recognizes only exact configured media host suffixes", () => {
    expect(isManagedNotionMediaUrl("https://file.notion.so/uploaded.pdf")).toBe(true);
    expect(isManagedNotionMediaUrl("https://evilfile.notion.so.example.com/file")).toBe(false);
  });

  it("downloads a Notion-hosted PDF with a stable content-addressed path", async () => {
    const publicDirectory = await mkdtemp(path.join(tmpdir(), "notion-file-test-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("%PDF-1.4", {
        headers: { "content-type": "application/pdf" },
      }),
    );
    try {
      const resolver = createMediaResolver({ publicDirectory });
      const result = await resolver.resolveFile({
        kind: "pdf",
        notionBlockId: "pdf-block",
        url: "https://file.notion.so/uploaded.pdf",
      });
      expect(result.kind).toBe("pdf");
      expect(result.asset.path).toMatch(/^\/media\/[a-f0-9]{64}\.pdf$/);
      expect(await readFile(path.join(publicDirectory, result.asset.path.slice(1)), "utf8")).toBe(
        "%PDF-1.4",
      );
    } finally {
      fetchSpy.mockRestore();
      await rm(publicDirectory, { recursive: true, force: true });
    }
  });

  it("rejects an uploaded HTML embed before writing it to the public directory", async () => {
    const publicDirectory = await mkdtemp(path.join(tmpdir(), "notion-html-test-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<script>alert(1)</script>", {
        headers: { "content-type": "text/html" },
      }),
    );
    try {
      const resolver = createMediaResolver({ publicDirectory });
      await expect(
        resolver.resolveFile({
          kind: "embed",
          notionBlockId: "html-block",
          url: "https://file.notion.so/uploaded.html",
        }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
      expect(await readdir(publicDirectory)).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      await rm(publicDirectory, { recursive: true, force: true });
    }
  });

  it("enforces a separate video byte limit while streaming", async () => {
    const publicDirectory = await mkdtemp(path.join(tmpdir(), "notion-video-test-"));
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from([1, 2, 3]));
        controller.enqueue(Uint8Array.from([4, 5, 6]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, {
        headers: { "content-type": "video/mp4" },
      }),
    );
    try {
      const resolver = createMediaResolver({ publicDirectory, maxVideoBytes: 5 });
      await expect(
        resolver.resolveFile({
          kind: "video",
          notionBlockId: "large-video",
          url: "https://file.notion.so/video.mp4",
        }),
      ).rejects.toMatchObject({ code: "MEDIA_TOO_LARGE" });
      expect(cancelled).toBe(true);
      expect(await readdir(publicDirectory)).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      await rm(publicDirectory, { recursive: true, force: true });
    }
  });

  it("rejects HTTP media before fetching despite allowing HTTP hyperlinks", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
    try {
      const resolveImage = createMediaResolver({ publicDirectory: ".generated/unused-media-test" });
      await expect(
        resolveImage({ notionBlockId: "http-image", url: "http://file.notion.so/image.png" }),
      ).rejects.toMatchObject({ code: "UNSAFE_MEDIA_URL" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("combines a legal chunked response without Content-Length", async () => {
    const response = chunkedResponse([
      [1, 2],
      [3, 4, 5],
    ]);

    await expect(
      readLimitedResponseBody(response, {
        maxImageBytes: 5,
        maxTotalRemainingBytes: 20,
        notionBlockId: "block-1",
      }),
    ).resolves.toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
  });

  it("cancels a chunked response immediately when the per-image limit is crossed", async () => {
    let cancelled = false;
    const response = chunkedResponse(
      [
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ],
      () => {
        cancelled = true;
      },
    );

    await expect(
      readLimitedResponseBody(response, {
        maxImageBytes: 5,
        maxTotalRemainingBytes: 20,
        notionBlockId: "block-2",
      }),
    ).rejects.toMatchObject({ code: "MEDIA_TOO_LARGE" });
    expect(cancelled).toBe(true);
  });

  it("cancels a chunked response when the remaining total budget is crossed", async () => {
    let cancelled = false;
    const response = chunkedResponse(
      [
        [1, 2],
        [3, 4],
      ],
      () => {
        cancelled = true;
      },
    );

    await expect(
      readLimitedResponseBody(response, {
        maxImageBytes: 20,
        maxTotalRemainingBytes: 3,
        notionBlockId: "block-3",
      }),
    ).rejects.toMatchObject({ code: "MEDIA_TOTAL_TOO_LARGE" });
    expect(cancelled).toBe(true);
  });

  it("honors Retry-After and uses bounded backoff for 429 and 5xx responses", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("throttled", { status: 429, headers: { "retry-after": "0" } }),
      )
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn(async () => undefined);

    const response = await fetchWithRetry(new URL("https://example.com/image.png"), {
      timeoutMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[0], [500]]);
  });

  it("does not retry a permanent client error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("missing", { status: 404 }));
    const sleep = vi.fn(async () => undefined);

    const response = await fetchWithRetry(new URL("https://example.com/image.png"), {
      timeoutMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });

    expect(response.status).toBe(404);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries a bounded network failure before succeeding", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("temporary socket failure"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn(async () => undefined);

    const response = await fetchWithRetry(new URL("https://example.com/image.png"), {
      timeoutMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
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

describe("Notion pictures", () => {
  type Format = "jpeg" | "png" | "webp" | "avif" | "gif";
  const XMP = "<x:xmpmeta xmlns:x='adobe:ns:meta/'>Camera notes</x:xmpmeta>";

  /** Left half red, right half blue, so a lost or doubled rotation shows. */
  function twoColours() {
    const pixels = Buffer.alloc(60 * 40 * 3);
    for (let index = 0; index < 60 * 40; index += 1) {
      pixels[index * 3 + (index % 60 < 30 ? 0 : 2)] = 200;
    }
    return sharp(pixels, { raw: { width: 60, height: 40, channels: 3 } });
  }

  async function photo(format: Format, orientation: number): Promise<Buffer> {
    return twoColours()
      .withMetadata({ orientation, icc: "p3" })
      .withExifMerge({
        IFD0: { Make: "Camera", Model: "Phone 9" },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1" },
      })
      .withXmp(XMP)
      [format]()
      .toBuffer();
  }

  async function publish(bytes: Uint8Array, mimeType: string, asFile = false) {
    const publicDirectory = await mkdtemp(path.join(tmpdir(), "notion-picture-test-"));
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(Uint8Array.from(bytes), { headers: { "content-type": mimeType } }),
      );
    try {
      const resolver = createMediaResolver({ publicDirectory });
      const source = { notionBlockId: "picture", url: "https://file.notion.so/picture" };
      const { asset } = asFile
        ? await resolver.resolveFile({ ...source, kind: "file" })
        : await resolver(source);
      return { asset, bytes: await readFile(path.join(publicDirectory, asset.path.slice(1))) };
    } finally {
      fetchSpy.mockRestore();
      await rm(publicDirectory, { recursive: true, force: true });
    }
  }

  const shown = (bytes: Uint8Array) => sharp(bytes).autoOrient().raw().toBuffer();

  it.each<Format>(["jpeg", "png", "webp"])(
    "publishes a %s with the same look and without its camera data",
    async (format) => {
      const original = await photo(format, 6);
      const before = await sharp(original).metadata();
      expect([before.exif, before.xmp].every(Boolean)).toBe(true);

      const { asset, bytes } = await publish(original, `image/${format}`);
      const after = await sharp(bytes).metadata();
      expect(bytes.includes("Camera")).toBe(false);
      expect(bytes.includes("Phone 9")).toBe(false);
      // Only the orientation is left of the EXIF block.
      expect(after.exif?.length).toBeLessThanOrEqual(32);
      expect(after.xmp).toBeUndefined();
      expect(after.orientation).toBe(6);
      expect(after.icc).toEqual(before.icc);
      expect(await shown(bytes)).toEqual(await shown(original));
      expect(asset).toMatchObject({ width: 40, height: 60, sizeBytes: bytes.byteLength });
      expect(asset.path).toContain(asset.sha256);
    },
  );

  it.each<Format>(["jpeg", "png", "webp"])("leaves no EXIF in an upright %s", async (format) => {
    const { asset, bytes } = await publish(await photo(format, 1), `image/${format}`);
    const after = await sharp(bytes).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.icc).toBeDefined();
    expect(asset).toMatchObject({ width: 60, height: 40 });
  });

  it("re-encodes an AVIF only when it has camera data", async () => {
    const original = await photo("avif", 6);
    const { asset, bytes } = await publish(original, "image/avif");
    const after = await sharp(bytes).metadata();
    expect(after).toMatchObject({ format: "heif", compression: "av1" });
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.icc).toEqual((await sharp(original).metadata()).icc);
    expect(asset).toMatchObject({ width: 40, height: 60 });
    const [top, bottom] = await Promise.all(
      [0, 59].map((row) =>
        sharp(bytes).extract({ left: 20, top: row, width: 1, height: 1 }).raw().toBuffer(),
      ),
    );
    expect(top![0]).toBeGreaterThan(150);
    expect(bottom![2]).toBeGreaterThan(150);

    const plain = await twoColours().avif().toBuffer();
    expect((await publish(plain, "image/avif")).bytes).toEqual(plain);
  });

  it("drops what a phone appends after a JPEG and keeps every scan of a progressive one", async () => {
    const picture = await twoColours().jpeg({ progressive: true }).toBuffer();
    const comment = Buffer.from("\xff\xfe\x00\x08Camera", "latin1");
    const original = Buffer.concat([
      picture.subarray(0, 2),
      comment,
      picture.subarray(2),
      Buffer.from("a short video with its own location"),
    ]);
    expect((await publish(original, "image/jpeg")).bytes).toEqual(picture);
  });

  it("drops PNG text and keeps the chunks the picture needs", async () => {
    const picture = await sharp({
      create: { width: 8, height: 4, channels: 4, background: "#ff000080" },
    })
      .png({ palette: true })
      .toBuffer();
    const text = Buffer.from("Camera\0Phone 9", "latin1");
    const chunk = Buffer.concat([
      Buffer.from([0, 0, 0, text.length]),
      Buffer.from("tEXt"),
      text,
      Buffer.alloc(4),
    ]);
    const original = Buffer.concat([picture.subarray(0, 33), chunk, picture.subarray(33), chunk]);
    const { bytes } = await publish(original, "image/png");
    expect(bytes.includes("Phone 9")).toBe(false);
    expect(bytes.includes("tRNS")).toBe(true);
    expect(await shown(bytes)).toEqual(await shown(picture));
  });

  it("keeps an animated GIF moving, without comments, at the size of one frame", async () => {
    const frames = await Promise.all(
      ["red", "green", "blue"].map((background) =>
        sharp({ create: { width: 20, height: 10, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const picture = await sharp(frames, { join: { animated: true } })
      .gif({ loop: 0, delay: [100, 200, 300] })
      .toBuffer();
    const comment = Buffer.from("\x21\xfe\x07Phone 9\0", "latin1");
    const xmp = Buffer.from("\x21\xff\x0bXMP DataXMP\x06Camera\0", "latin1");
    const original = Buffer.concat([
      picture.subarray(0, picture.length - 1),
      comment,
      xmp,
      picture.subarray(picture.length - 1),
    ]);
    const { asset, bytes } = await publish(original, "image/gif");
    expect(bytes).toEqual(picture);
    expect((await sharp(bytes, { animated: true }).metadata()).pages).toBe(3);
    expect(asset).toMatchObject({ width: 20, height: 10 });
  });

  it("publishes a picture attached as a file the same way", async () => {
    const { bytes } = await publish(await photo("jpeg", 1), "image/jpeg", true);
    expect(bytes.includes("Phone 9")).toBe(false);
  });

  it("refuses a file that is not one of the picture formats it is named after", async () => {
    const tiff = await twoColours().tiff().toBuffer();
    await expect(publish(tiff, "image/jpeg")).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  });
});
