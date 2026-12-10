import { describe, expect, it } from "vitest";
import {
  buildObjectKey,
  collectDroppedItems,
  formatBytes,
  formatLinks,
  resolveDisplayUrl,
} from "../public/js/utils.js";

describe("Frontend Upload & Link Utilities", () => {
  it("formats bytes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.00 KB");
    expect(formatBytes(15 * 1024 * 1024)).toBe("15.00 MB");
  });

  it("builds clean R2 object keys preserving or flattening folder paths", () => {
    expect(
      buildObjectKey({
        prefix: "/uploads/2026/",
        relativePath: "photos/summer/img 1.jpg",
        fileName: "img 1.jpg",
        preserveFolders: true,
      }),
    ).toBe("uploads/2026/photos/summer/img 1.jpg");

    expect(
      buildObjectKey({
        prefix: "uploads",
        relativePath: "photos/summer/img 1.jpg",
        fileName: "img 1.jpg",
        preserveFolders: false,
      }),
    ).toBe("uploads/img 1.jpg");
  });

  it("resolves display URLs with Worker origin or custom CDN base", () => {
    expect(
      resolveDisplayUrl("folder/my file.png", "https://app.workers.dev", ""),
    ).toBe("https://app.workers.dev/files/folder/my%20file.png");

    expect(
      resolveDisplayUrl(
        "folder/my file.png",
        "https://app.workers.dev",
        "https://cdn.mydomain.com/",
      ),
    ).toBe("https://cdn.mydomain.com/folder/my%20file.png");
  });

  it("formats bulk links in URLs, Markdown, HTML, JSON, and CSV", () => {
    const items = [
      {
        key: "media/cat.png",
        url: "https://cdn.example.com/media/cat.png",
        size: 1234,
        contentType: "image/png",
      },
      {
        key: "docs/a,b.pdf",
        url: "https://cdn.example.com/docs/a%2Cb.pdf",
        size: 5678,
        contentType: "application/pdf",
      },
    ];

    expect(formatLinks(items, "urls")).toBe(
      "https://cdn.example.com/media/cat.png\nhttps://cdn.example.com/docs/a%2Cb.pdf",
    );
    expect(formatLinks(items, "markdown")).toBe(
      "[cat.png](https://cdn.example.com/media/cat.png)\n[a,b.pdf](https://cdn.example.com/docs/a%2Cb.pdf)",
    );
    expect(formatLinks(items, "html-a")).toContain(
      '<a href="https://cdn.example.com/media/cat.png" target="_blank" rel="noopener">cat.png</a>',
    );
    expect(formatLinks(items, "html-img")).toContain(
      '<img src="https://cdn.example.com/media/cat.png" alt="cat.png" loading="lazy" />',
    );

    const parsedJson = JSON.parse(formatLinks(items, "json"));
    expect(parsedJson).toHaveLength(2);
    expect(parsedJson[0].key).toBe("media/cat.png");

    const csv = formatLinks(items, "csv");
    expect(csv).toContain('"docs/a,b.pdf"');
  });

  it("collects nested dropped directory trees including >100 batched readEntries", async () => {
    const mockFileEntry = (name: string) => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (cb: (f: File) => void) => cb(new File(["data"], name)),
    });

    const batch1 = Array.from({ length: 100 }, (_, i) => mockFileEntry(`f-${i}.txt`));
    const batch2 = [mockFileEntry("f-100.txt")];
    let readCount = 0;

    const subDir = {
      isFile: false,
      isDirectory: true,
      name: "sub",
      createReader: () => ({
        readEntries: (cb: (entries: unknown[]) => void) => {
          readCount++;
          if (readCount === 1) cb(batch1);
          else if (readCount === 2) cb(batch2);
          else cb([]);
        },
      }),
    };

    const rootDir = {
      isFile: false,
      isDirectory: true,
      name: "photos",
      createReader: () => {
        let called = false;
        return {
          readEntries: (cb: (entries: unknown[]) => void) => {
            if (!called) {
              called = true;
              cb([subDir, mockFileEntry("cover.png")]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const collected = await collectDroppedItems({
      items: [{ webkitGetAsEntry: () => rootDir }],
      files: [],
    });

    expect(collected).toHaveLength(102);
    expect(collected[0].relativePath).toBe("photos/sub/f-0.txt");
    expect(collected[100].relativePath).toBe("photos/sub/f-100.txt");
    expect(collected[101].relativePath).toBe("photos/cover.png");
  });
});
