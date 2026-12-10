import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UploadQueueManager } from "../public/js/uploader.js";
import worker from "../src/index";
import type { Env } from "../src/types";
import { MockR2Bucket } from "./mock-r2";

const ORIGIN = "https://r2-uploader.example.workers.dev";

describe("UploadQueueManager integration with Worker", () => {
  let bucket: MockR2Bucket;
  let env: Env;
  const origFetch = globalThis.fetch;
  const origXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;

  beforeEach(() => {
    bucket = new MockR2Bucket();
    env = {
      BUCKET: bucket as unknown as R2Bucket,
      PUBLIC_BUCKET_URL: "",
      PRIVATE_FILES: "false",
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const fullUrl = urlStr.startsWith("http") ? urlStr : `${ORIGIN}${urlStr}`;
      return worker.fetch(new Request(fullUrl, init), env);
    }) as typeof fetch;

    class MockXHR {
      method = "PUT";
      url = "";
      headers: Record<string, string> = {};
      status = 0;
      responseText = "";
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      private aborted = false;

      open(method: string, url: string) {
        this.method = method;
        this.url = url.startsWith("http") ? url : `${ORIGIN}${url}`;
      }

      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }

      abort() {
        this.aborted = true;
        this.onabort?.();
      }

      async send(body: Blob) {
        try {
          const buf = await body.arrayBuffer();
          if (this.aborted) return;
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: buf.byteLength,
            total: buf.byteLength,
          });
          const res = await worker.fetch(
            new Request(this.url, {
              method: this.method,
              headers: this.headers,
              body: buf,
            }),
            env,
          );
          if (this.aborted) return;
          this.status = res.status;
          this.responseText = await res.text();
          this.onload?.();
        } catch {
          if (!this.aborted) this.onerror?.();
        }
      }
    }

    (globalThis as Record<string, unknown>).XMLHttpRequest = MockXHR;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).XMLHttpRequest = origXhr;
  });

  it("uploads a folder of small files and a large multipart file concurrently", async () => {
    const completed: Array<{ key: string; url: string }> = [];

    let resolveAll!: () => void;
    const allDone = new Promise<void>((r) => {
      resolveAll = r;
    });

    const manager = new UploadQueueManager({
      concurrency: 3,
      multipartThresholdBytes: 1024 * 1024, // 1 MB threshold for fast test
      chunkSizeBytes: 512 * 1024, // 512 KB parts
      onFileCompleted: (file: { key: string; url: string }) => {
        completed.push(file);
        if (completed.length === 3) resolveAll();
      },
    });

    const largeBytes = new Uint8Array(1024 * 1024 + 25000).fill(90); // ~1.02 MB -> 3 parts
    manager.enqueueFiles(
      [
        {
          file: new File(["alpha"], "a.txt", { type: "text/plain" }),
          relativePath: "bundle/sub/a.txt",
        },
        {
          file: new File(["beta"], "b.txt", { type: "text/plain" }),
          relativePath: "bundle/b.txt",
        },
        {
          file: new File([largeBytes], "big.bin", { type: "application/octet-stream" }),
          relativePath: "bundle/big.bin",
        },
      ],
      { prefix: "releases/v1", preserveFolders: true, conflict: "overwrite" },
    );

    await allDone;

    expect(completed.map((c) => c.key).sort()).toEqual([
      "releases/v1/bundle/b.txt",
      "releases/v1/bundle/big.bin",
      "releases/v1/bundle/sub/a.txt",
    ]);

    const storedLarge = await bucket.get("releases/v1/bundle/big.bin");
    expect(storedLarge).not.toBeNull();
    expect(storedLarge!.size).toBe(largeBytes.byteLength);
  });
});
