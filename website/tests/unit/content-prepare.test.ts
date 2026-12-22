import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { siteConfig } from "../../content/site.config";
import { prepareContent } from "../../scripts/content/prepare";
import { validatePreparedContent } from "../../scripts/content/validate";
import { readContentBundle } from "../../src/lib/content/reader";
import { emptyContentRegistry } from "../../src/lib/content/registry";
import { ContentRegistrySchema, type RedirectConfig } from "../../src/lib/content/schema";

const configured = vi.hoisted(() => ({ redirects: [] as RedirectConfig[] }));
vi.mock("../../src/lib/content/site-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/content/site-data")>();
  return {
    ...actual,
    readSiteData: async (...args: Parameters<typeof actual.readSiteData>) => {
      const data = await actual.readSiteData(...args);
      return { ...data, redirects: [...data.redirects, ...configured.redirects] };
    },
  };
});

const temporaryDirectories: string[] = [];

/** A new workspace: prepares its content from an empty registry by default, and validates what it holds. */
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "ziyixi-content-test-"));
  temporaryDirectories.push(root);
  const outputDirectory = path.join(root, "content");
  const publicDirectory = path.join(root, "public");
  type Options = Parameters<typeof prepareContent>[0];
  type Expected = NonNullable<Parameters<typeof validatePreparedContent>[2]>["expectedSource"];
  return {
    outputDirectory,
    prepare: (source: Options["source"], options: Partial<Options> = {}) =>
      prepareContent({
        source,
        baseline: emptyContentRegistry(),
        outputDirectory,
        publicDirectory,
        ...options,
      }),
    validate: (expectedSource?: Expected) =>
      expectedSource === undefined
        ? validatePreparedContent(outputDirectory, publicDirectory)
        : validatePreparedContent(outputDirectory, publicDirectory, { expectedSource }),
    read: () => readContentBundle(outputDirectory),
  };
}

afterEach(async () => {
  configured.redirects = [];
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("prepared content bundle", () => {
  it("prepares and validates a legal empty snapshot without Notion", async () => {
    const site = await workspace();
    const manifest = await site.prepare("empty", { completedAt: new Date("2026-01-01T00:00:00Z") });
    expect(manifest.postCount).toBe(0);
    // Every release's route contract also has the privacy policies named on the OAuth consent screens of mailsort and
    // of the Drive notebook grant.
    for (const page of ["/publication-state.json", "/privacy/mailsort", "/privacy/drive-notebooks"])
      expect(manifest.routes).toContainEqual({ path: page, expectedStatus: 200, kind: "page" });
    await expect(site.read()).resolves.toMatchObject({
      snapshot: { sourceMode: "empty", posts: [] },
      manifest: { complete: true },
    });
    await expect(site.validate("empty")).resolves.toMatchObject({ posts: 0, sourceMode: "empty" });
  });

  it("prepares a representative synthetic fixture", async () => {
    const site = await workspace();
    const manifest = await site.prepare("fixture");
    expect(manifest.postCount).toBe(2);
    await expect(site.validate("fixture")).resolves.toMatchObject({
      posts: 2,
      sourceMode: "fixture",
    });
    const { snapshot } = await site.read();
    expect(snapshot.posts[0]?.slug).toBe("reliable-content-pipelines");
    expect(snapshot.posts[0]?.blocks.some((block) => block.type === "table")).toBe(true);
    expect(snapshot.posts[0]?.blocks.find((block) => block.type === "bookmark")).toMatchObject({
      type: "bookmark",
      href: "https://developers.notion.com/",
      caption: [
        {
          text: "Notion developer documentation",
          href: "https://example.com/caption",
        },
      ],
    });
  });

  it("rejects an empty snapshot when Notion is expected", async () => {
    const site = await workspace();
    await site.prepare("empty");

    await expect(site.validate("notion")).rejects.toMatchObject({ code: "CONTENT_MODE_MISMATCH" });
    if (siteConfig.blogSource === "notion") {
      await expect(site.validate()).rejects.toMatchObject({ code: "CONTENT_MODE_MISMATCH" });
    }
  });

  it("requires an explicit fixture source and rejects the wrong offline source", async () => {
    const site = await workspace();
    await site.prepare("fixture");

    await expect(site.validate()).rejects.toMatchObject({ code: "CONTENT_MODE_MISMATCH" });
    await expect(site.validate("empty")).rejects.toMatchObject({ code: "CONTENT_MODE_MISMATCH" });
  });

  it("records withdrawn article paths as expected 404 deployment checks", async () => {
    const site = await workspace();
    await site.prepare("fixture");
    const baseline = ContentRegistrySchema.parse(
      JSON.parse(
        await readFile(path.join(site.outputDirectory, "registry.json"), "utf8"),
      ) as unknown,
    );
    const manifest = await site.prepare("empty", { baseline, allowEmpty: true });

    expect(manifest.routes).toContainEqual({
      expectedStatus: 404,
      kind: "absent",
      path: "/blog/reliable-content-pipelines",
    });
  });

  it("lets a configured redirect take over the address of a withdrawn article", async () => {
    const paths = await temporaryWorkspace();
    const published = await prepareContent({
      source: "fixture",
      baseline: emptyContentRegistry(),
      ...paths,
    });
    const from = "/blog/reliable-content-pipelines";
    configured.redirects = [{ from, to: "/blog" }];
    const manifest = await prepareContent({
      source: "empty",
      baseline: published.candidateRegistry,
      allowEmpty: true,
      ...paths,
    });

    expect(manifest.routes.filter((route) => route.path === from)).toEqual([
      { path: from, expectedStatus: 308, kind: "redirect", expectedLocation: "/blog" },
    ]);
  });

  it("detects snapshot tampering through the manifest hash", async () => {
    const site = await workspace();
    await site.prepare("empty");
    const snapshotPath = path.join(site.outputDirectory, "snapshot.json");
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as Record<string, unknown>;
    snapshot.sourceMode = "fixture";
    await writeFile(snapshotPath, JSON.stringify(snapshot), "utf8");
    await expect(site.read()).rejects.toThrow(/source modes differ|hash/i);
  });

  it("rejects a registry file that diverges from the manifest candidate registry", async () => {
    const site = await workspace();
    await site.prepare("fixture");
    const registryPath = path.join(site.outputDirectory, "registry.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
      articleCount: number;
    };
    registry.articleCount += 1;
    await writeFile(registryPath, JSON.stringify(registry), "utf8");

    await expect(site.validate("fixture")).rejects.toMatchObject({
      code: "REGISTRY_MANIFEST_MISMATCH",
    });
  });

  it("rejects fixture at the release boundary", async () => {
    const site = await workspace();
    await expect(site.prepare("fixture", { forRelease: true })).rejects.toThrow(/cannot be used/);
  });
});
