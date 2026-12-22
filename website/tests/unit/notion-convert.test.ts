import { describe, expect, it } from "vitest";

import {
  collectPublicPages,
  refreshNotionImageUrl,
  refreshNotionMediaUrl,
  validateDataSourceSchema,
} from "../../scripts/content/adapters/notion";
import { convertNotionBlocks, convertRichText } from "../../scripts/content/notion/convert";
import type { NotionBlockNode, NotionClientLike } from "../../scripts/content/notion/types";
import { ContentBlockSchema } from "../../src/lib/content/schema";
import notionBlocks from "../fixtures/notion-blocks.json";
import notionPages from "../fixtures/notion-pages.json";

const propertyTypes = {
  properties: {
    Title: { type: "title" },
    Slug: { type: "rich_text" },
    Status: { type: "status" },
    PublishedAt: { type: "date" },
    Summary: { type: "rich_text" },
    Language: { type: "select" },
    Tags: { type: "multi_select" },
  },
};

const NOW = new Date("2026-01-01T00:00:00Z");

function blockId(index: number): string {
  return index.toString(16).padStart(32, "0");
}

function textSpan(content: string): Record<string, unknown> {
  return {
    type: "text",
    text: { content },
    plain_text: content,
    annotations: {},
  };
}

function notionNode(
  index: number,
  type: string,
  payload: Record<string, unknown>,
  children: NotionBlockNode[] = [],
): NotionBlockNode {
  return {
    block: {
      id: blockId(index),
      type,
      [type]: payload,
      has_children: children.length > 0,
    },
    children,
  };
}

const headingNode = (index: number, spans: string[]): NotionBlockNode =>
  notionNode(index, "heading_1", { rich_text: spans.map(textSpan), is_toggleable: false });
const bookmarkNode = (index: number, url: string): NotionBlockNode =>
  notionNode(index, "bookmark", { url, caption: [] });

/** The one page the public article map has, where a test needs one. */
const PUBLIC_PAGE = "11111111111111111111111111111111";
const PUBLIC = { publicPageSlugs: new Map([[PUBLIC_PAGE, "public-note"]]) };

type Context = Parameters<typeof convertNotionBlocks>[1];
const context = (fields: Partial<Context> = {}): Context => ({
  publicPageSlugs: new Map(),
  warnings: [],
  ...fields,
});
const convert = (nodes: NotionBlockNode[], fields: Partial<Context> = {}) =>
  convertNotionBlocks(nodes, context(fields));

/** A client whose every block is `block`. */
const retrieving = (block: Record<string, unknown>) =>
  ({
    blocks: {
      retrieve: async ({ block_id }: { block_id: string }) => ({ id: block_id, ...block }),
    },
  }) as unknown as NotionClientLike;

describe("Notion metadata boundary", () => {
  it("separates drafts, future posts, and the current public set", () => {
    const result = collectPublicPages(notionPages.results, undefined, NOW);
    expect(result.pages.map((page) => page.slug)).toEqual(["public-note"]);
    expect(result.draftCount).toBe(1);
    expect(result.futureCount).toBe(1);
  });

  it("never publishes a Published page that Notion reports archived or trashed", () => {
    const [publicPage] = notionPages.results;
    const withdrawn = [{ in_trash: true }, { archived: true }, { is_archived: true }].map(
      (flag, index) => ({
        ...publicPage!,
        ...flag,
        id: `4444444${index}-4444-4444-4444-444444444444`,
        properties: {
          ...publicPage!.properties,
          Slug: { type: "rich_text", rich_text: [{ plain_text: `withdrawn-${index}` }] },
        },
      }),
    );
    const result = collectPublicPages([...withdrawn, publicPage], undefined, NOW);
    expect(result.pages.map((page) => page.slug)).toEqual(["public-note"]);
    // A withdrawn page is neither public nor counted as a draft or a scheduled post.
    expect([result.draftCount, result.futureCount]).toEqual([0, 0]);
  });

  it("fails closed on a status that is neither Draft nor Published instead of publishing it", () => {
    const [publicPage] = notionPages.results;
    for (const status of [{ name: "Archived" }, { name: "published" }, { name: "" }, null]) {
      const page = {
        ...publicPage!,
        properties: { ...publicPage!.properties, Status: { type: "status", status } },
      };
      expect(() => collectPublicPages([page], undefined, NOW)).toThrowError(
        expect.objectContaining({ code: "UNKNOWN_NOTION_STATUS" }),
      );
    }
  });

  it("fails when the data source schema drifts", () => {
    expect(() => validateDataSourceSchema(propertyTypes)).not.toThrow();
    expect(() =>
      validateDataSourceSchema({
        ...propertyTypes,
        properties: { ...propertyTypes.properties, Slug: { type: "url" } },
      }),
    ).toThrow(/must have type rich_text/);
  });

  it("refreshes an expired file URL by retrieving the image block again", async () => {
    const client = retrieving({
      type: "image",
      image: { type: "file", file: { url: "https://secure.notion-static.com/refreshed.png" } },
    });
    await expect(refreshNotionImageUrl(client, "image-block")).resolves.toBe(
      "https://secure.notion-static.com/refreshed.png",
    );
  });

  it("fails closed when a media refresh no longer returns an image", async () => {
    const client = retrieving({ type: "paragraph", paragraph: {} });
    await expect(refreshNotionImageUrl(client, "former-image")).rejects.toMatchObject({
      code: "NOTION_MEDIA_REFRESH_FAILED",
    });
  });

  it("refreshes an uploaded PDF only if the block still has the expected type", async () => {
    const client = retrieving({
      type: "pdf",
      pdf: { type: "file", file: { url: "https://file.notion.so/refreshed.pdf" } },
    });
    await expect(refreshNotionMediaUrl(client, "pdf-block", "pdf")).resolves.toBe(
      "https://file.notion.so/refreshed.pdf",
    );
    await expect(refreshNotionMediaUrl(client, "pdf-block", "audio")).rejects.toMatchObject({
      code: "NOTION_MEDIA_REFRESH_FAILED",
    });
  });
});

describe("finite Notion block conversion", () => {
  it("preserves Notion tasks, column order and width, and toggleable heading hierarchy", async () => {
    const paragraph = notionNode(204, "paragraph", { rich_text: [textSpan("Column text")] });
    const columns = notionNode(200, "column_list", {}, [
      notionNode(201, "column", { width_ratio: 0.35 }, [
        notionNode(202, "to_do", { checked: true, rich_text: [textSpan("Reviewed")] }),
      ]),
      notionNode(203, "column", { width_ratio: 0.65 }, [paragraph]),
    ]);
    const toggleHeading = notionNode(
      205,
      "heading_1",
      { rich_text: [textSpan("Expandable")], is_toggleable: true },
      [headingNode(206, ["Nested"])],
    );
    const converted = await convert([columns, toggleHeading]);

    expect(converted.blocks).toMatchObject([
      {
        type: "columns",
        columns: [
          { widthRatio: 0.35, children: [{ type: "toDo", checked: true }] },
          { widthRatio: 0.65, children: [{ type: "paragraph" }] },
        ],
      },
      {
        type: "heading",
        toggleable: true,
        children: [{ type: "heading", richText: [{ text: "Nested" }] }],
      },
    ]);
    expect(converted.toc.map((entry) => entry.text)).toEqual(["Expandable", "Nested"]);
  });

  it("keeps the number a numbered list starts with", async () => {
    const item = (index: number, type: string, start?: number) =>
      notionNode(index, type, {
        rich_text: [textSpan(`Step ${index}`)],
        ...(start === undefined ? {} : { list_start_index: start }),
      });
    const converted = await convertNotionBlocks(
      [
        item(1, "numbered_list_item", 1),
        item(2, "numbered_list_item", 3),
        item(3, "numbered_list_item"),
        item(4, "bulleted_list_item", 3),
      ],
      { publicPageSlugs: new Map(), warnings: [] },
    );
    const parsed = converted.blocks.map((block) => ContentBlockSchema.parse(block));
    expect(parsed.map((block) => "startIndex" in block && block.startIndex)).toEqual([
      false,
      3,
      false,
      false,
    ]);
  });

  it("places a single Notion table of contents marker in the article and keeps links safe", async () => {
    const converted = await convert(
      [
        headingNode(210, ["Before"]),
        notionNode(211, "table_of_contents", {}),
        notionNode(212, "link_preview", {
          url: `https://www.notion.so/Public-${PUBLIC_PAGE}`,
        }),
        headingNode(213, ["After"]),
      ],
      PUBLIC,
    );

    expect(converted.blocks.map((block) => block.type)).toEqual([
      "heading",
      "tableOfContents",
      "bookmark",
      "heading",
    ]);
    expect(converted.blocks[2]).toMatchObject({ href: "/blog/public-note", caption: [] });
    expect(converted.toc.map((entry) => entry.text)).toEqual(["Before", "After"]);
  });

  it("rejects unsafe previews, malformed columns, and misplaced or repeated TOC markers", async () => {
    await expect(
      convert([notionNode(220, "link_preview", { url: "javascript:alert(1)" })]),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_NOTION_BLOCK" });
    await expect(
      convert([
        notionNode(221, "column_list", {}, [notionNode(222, "paragraph", { rich_text: [] })]),
      ]),
    ).rejects.toThrow(/non-column/);
    await expect(
      convert([
        notionNode(223, "column_list", {}, [notionNode(224, "column", { width_ratio: -1 })]),
      ]),
    ).rejects.toThrow(/width ratio is invalid/);
    await expect(
      convert([
        notionNode(225, "paragraph", { rich_text: [] }, [notionNode(226, "table_of_contents", {})]),
      ]),
    ).rejects.toThrow(/top-level table of contents/);
    await expect(
      convert([notionNode(227, "table_of_contents", {}), notionNode(228, "table_of_contents", {})]),
    ).rejects.toThrow(/top-level table of contents/);
  });
  it("preserves an HTTP auto-linked filename and an HTTP bookmark", async () => {
    const href = "http://hello.cu/";
    const converted = await convert([
      notionNode(90, "paragraph", {
        rich_text: [
          {
            ...textSpan("hello.cu"),
            href,
            text: { content: "hello.cu", link: { url: href } },
          },
        ],
      }),
      bookmarkNode(91, "http://example.com/paper?version=1#results"),
    ]);

    expect(converted.blocks).toMatchObject([
      { type: "paragraph", richText: [{ text: "hello.cu", href }] },
      { type: "bookmark", href: "http://example.com/paper?version=1#results" },
    ]);
  });

  it("creates stable duplicate heading anchors and preserves unknown code as text", async () => {
    const warnings: string[] = [];
    const converted = await convert(notionBlocks as NotionBlockNode[], { warnings });
    expect(converted.toc.map((entry) => entry.id)).toEqual(["boundary", "boundary-2"]);
    expect(converted.blocks[2]).toMatchObject({
      type: "code",
      code: "literal <script>",
      highlighted: false,
    });
    expect(warnings[0]).toMatch(/unknown code language/);
  });

  it("rewrites a public page mention and blocks a private page mention", () => {
    const richText = [
      {
        type: "mention",
        plain_text: "Public note",
        mention: { type: "page", page: { id: PUBLIC_PAGE } },
        annotations: {},
      },
    ];
    expect(convertRichText(richText, context(PUBLIC))[0]?.href).toBe("/blog/public-note");
    expect(() => convertRichText(richText, context())).toThrow(/outside the public article set/);
  });

  it.each(["http", "https"])(
    "rewrites a public %s Notion bookmark through the public article map",
    async (protocol) => {
      const converted = await convert(
        [bookmarkNode(10, `${protocol}://www.notion.so/Public-note-${PUBLIC_PAGE}`)],
        PUBLIC,
      );

      expect(converted.blocks).toMatchObject([{ type: "bookmark", href: "/blog/public-note" }]);
    },
  );

  it.each(["http", "https"])(
    "rejects an %s bookmark to a Notion page outside the public article map",
    async (protocol) => {
      await expect(
        convert([
          bookmarkNode(
            11,
            `${protocol}://www.notion.so/Private-page-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
          ),
        ]),
      ).rejects.toMatchObject({ code: "PRIVATE_NOTION_LINK" });
    },
  );

  it("rejects an unresolved fragment on a public Notion bookmark", async () => {
    await expect(
      convert(
        [bookmarkNode(12, `https://www.notion.so/Public-note-${PUBLIC_PAGE}#private-block`)],
        PUBLIC,
      ),
    ).rejects.toMatchObject({ code: "UNRESOLVED_NOTION_FRAGMENT" });
  });

  it("allocates unique anchors across duplicate, numeric, normalized, and reserved names", async () => {
    const converted = await convert([
      headingNode(20, ["Setup"]),
      headingNode(21, ["Setup"]),
      headingNode(22, ["Setup 2"]),
      headingNode(23, ["A+B"]),
      headingNode(24, ["A / B"]),
      headingNode(25, ["Main content"]),
    ]);

    expect(converted.toc.map((entry) => entry.id)).toEqual([
      "setup",
      "setup-2",
      "setup-2-2",
      "a-b",
      "a-b-2",
      "main-content-2",
    ]);
    expect(new Set(converted.toc.map((entry) => entry.id)).size).toBe(converted.toc.length);
  });

  it("normalizes heading boundary whitespace without changing its rich-text spans", async () => {
    const converted = await convert([headingNode(30, ["  Setup", " guide  "])]);

    expect(converted.toc).toEqual([{ id: "setup-guide", text: "Setup guide", level: 2 }]);
    expect(converted.blocks[0]).toMatchObject({
      type: "heading",
      richText: [{ text: "  Setup" }, { text: " guide  " }],
    });
  });

  it("rejects a heading whose spans contain only whitespace", async () => {
    await expect(convert([headingNode(31, [" ", "\t\n"])])).rejects.toThrow(
      /heading text is empty/,
    );
  });

  it("rejects Notion section links whose block fragment cannot be proven public", () => {
    const richText = [
      {
        type: "text",
        text: {
          content: "Unresolved section",
          link: { url: `https://www.notion.so/Public-${PUBLIC_PAGE}#private-block` },
        },
        annotations: {},
      },
    ];
    expect(() => convertRichText(richText, context(PUBLIC))).toThrowError(
      expect.objectContaining({ code: "UNRESOLVED_NOTION_FRAGMENT" }),
    );
  });

  it("preserves external media and embeds without fetching arbitrary hosts", async () => {
    const converted = await convert([
      notionNode(80, "video", {
        type: "external",
        external: { url: "https://youtu.be/dQw4w9WgXcQ" },
        caption: [],
      }),
      notionNode(81, "embed", { url: "https://example.com/widget" }),
    ]);
    expect(converted.blocks).toMatchObject([
      {
        type: "mediaFile",
        kind: "video",
        source: { type: "external", href: "https://youtu.be/dQw4w9WgXcQ" },
      },
      { type: "embed", href: "https://example.com/widget" },
    ]);
    expect(converted.media).toEqual([]);
  });

  it("copies signed Notion file and embed media into the public snapshot", async () => {
    const audioDigest = "a".repeat(64);
    const pdfDigest = "b".repeat(64);
    const resolveFile = async (file: { kind: string; url: string }) =>
      file.kind === "embed"
        ? {
            kind: "pdf" as const,
            asset: {
              path: `/media/${pdfDigest}.pdf`,
              sha256: pdfDigest,
              mimeType: "application/pdf",
              sizeBytes: 7,
            },
          }
        : {
            kind: "audio" as const,
            asset: {
              path: `/media/${audioDigest}.mp3`,
              sha256: audioDigest,
              mimeType: "audio/mpeg",
              sizeBytes: 7,
            },
          };
    const converted = await convert(
      [
        notionNode(82, "audio", {
          type: "file",
          file: { url: "https://file.notion.so/audio" },
          caption: [],
        }),
        notionNode(83, "embed", { url: "https://file.notion.so/uploaded.pdf" }),
      ],
      {
        resolveFile,
        isManagedMediaUrl: (url) => new URL(url).hostname === "file.notion.so",
      },
    );
    expect(converted.blocks).toMatchObject([
      {
        type: "mediaFile",
        kind: "audio",
        source: { type: "local", mediaPath: `/media/${audioDigest}.mp3` },
      },
      {
        type: "mediaFile",
        kind: "pdf",
        source: { type: "local", mediaPath: `/media/${pdfDigest}.pdf` },
      },
    ]);
    expect(converted.media).toHaveLength(2);
  });

  it("rejects unsafe external media URLs", async () => {
    await expect(
      convert([notionNode(84, "embed", { url: "http://example.com/widget" })]),
    ).rejects.toMatchObject({ code: "UNSAFE_MEDIA_URL" });
  });

  it("never publishes a temporary Notion embed URL without a downloader", async () => {
    await expect(
      convert([notionNode(85, "embed", { url: "https://file.notion.so/temporary" })]),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_NOTION_BLOCK" });
  });

  it("fails closed on an unsupported block", async () => {
    await expect(
      convert([notionNode(86, "unsupported", { block_type: "button" })]),
    ).rejects.toThrow(/Unsupported Notion block unsupported/);
  });

  it("validates block equations with the renderer's strict KaTeX policy", async () => {
    // A Unicode symbol LaTeX does not know still fails; a known glyph the font has no metrics for renders.
    for (const [expression, valid] of [
      [String.raw`\frac{a}{b}`, true],
      [String.raw`\frac{a}{`, false],
      [String.raw`\text{→}`, false],
      [String.raw`\textit{a|b}`, true],
    ] as const) {
      const converted = expect(convert([notionNode(87, "equation", { expression })]), expression);
      if (valid)
        await converted.resolves.toMatchObject({ blocks: [{ type: "equation", expression }] });
      else await converted.rejects.toMatchObject({ code: "INVALID_EQUATION" });
    }
  });

  it("validates inline equations before they reach the renderer", () => {
    const equation = (expression: string) => [
      {
        type: "equation",
        equation: { expression },
        annotations: {},
      },
    ];

    expect(convertRichText(equation(String.raw`E = mc^2`), context())).toMatchObject([
      { text: String.raw`E = mc^2`, equation: true },
    ]);
    expect(() => convertRichText(equation(String.raw`\sqrt{`), context())).toThrowError(
      expect.objectContaining({ code: "INVALID_EQUATION" }),
    );
  });
});
