import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { MockR2Bucket } from "./mock-r2";

const ORIGIN = "https://r2-uploader.example.workers.dev";

describe("Cloudflare R2 Uploader Worker", () => {
  let bucket: MockR2Bucket;
  let env: Env;

  beforeEach(() => {
    bucket = new MockR2Bucket();
    env = {
      BUCKET: bucket as unknown as R2Bucket,
      ASSETS: {
        fetch: async () => new Response("<html><title>R2 Vault</title></html>", { status: 200 }),
      } as unknown as Fetcher,
      PUBLIC_BUCKET_URL: "",
      PRIVATE_FILES: "false",
    };
  });

  const callWorker = (path: string, init?: RequestInit, customEnv: Env = env) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, init), customEnv);

  it("reports health and config without leaking secrets", async () => {
    const res = await callWorker("/api/config");
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(data.bucketBound).toBe(true);
    expect(data.authRequired).toBe(false);
    expect(data.authorized).toBe(true);
  });

  it("delegates root path to static ASSETS", async () => {
    const res = await callWorker("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("R2 Vault");
  });

  it("uploads a single file with spaces/folder path and serves it with Range support", async () => {
    const payload = new TextEncoder().encode("Hello Cloudflare R2 World!");
    const key = "my folder/hello world (1).txt";

    const uploadRes = await callWorker(
      `/api/upload/single?key=${encodeURIComponent(key)}&contentType=text/plain`,
      {
        method: "PUT",
        body: payload,
      },
    );
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      ok: boolean;
      file: { key: string; size: number; url: string };
    };
    expect(uploadJson.ok).toBe(true);
    expect(uploadJson.file.key).toBe(key);
    expect(uploadJson.file.size).toBe(payload.byteLength);
    expect(uploadJson.file.url).toBe(
      `${ORIGIN}/files/my%20folder/hello%20world%20(1).txt`,
    );

    // Fetch via returned public URL
    const getRes = await worker.fetch(new Request(uploadJson.file.url), env);
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("Hello Cloudflare R2 World!");

    // Range request
    const rangeRes = await worker.fetch(
      new Request(uploadJson.file.url, { headers: { Range: "bytes=6-15" } }),
      env,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe(
      `bytes 6-15/${payload.byteLength}`,
    );
    expect(await rangeRes.text()).toBe("Cloudflare");

    // Invalid Range -> 416
    const badRange = await worker.fetch(
      new Request(uploadJson.file.url, { headers: { Range: "bytes=999-1000" } }),
      env,
    );
    expect(badRange.status).toBe(416);

    // Download attachment header
    const dlRes = await worker.fetch(new Request(`${uploadJson.file.url}?download=1`), env);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("Content-Disposition")).toContain(
      'attachment; filename="hello world (1).txt"',
    );
  });

  it("handles conflict strategies: skip and rename", async () => {
    const key = "conflicts/doc.txt";
    await callWorker(`/api/upload/single?key=${encodeURIComponent(key)}`, {
      method: "PUT",
      body: "v1",
    });

    // Skip
    const skipRes = await callWorker(
      `/api/upload/single?key=${encodeURIComponent(key)}&conflict=skip`,
      { method: "PUT", body: "v2-ignored" },
    );
    expect(skipRes.status).toBe(200);
    const skipJson = (await skipRes.json()) as { skipped: boolean; file: { key: string } };
    expect(skipJson.skipped).toBe(true);
    expect(skipJson.file.key).toBe(key);

    // Rename
    const renameRes = await callWorker(
      `/api/upload/single?key=${encodeURIComponent(key)}&conflict=rename`,
      { method: "PUT", body: "v2-renamed" },
    );
    expect(renameRes.status).toBe(201);
    const renameJson = (await renameRes.json()) as {
      skipped: boolean;
      file: { key: string };
    };
    expect(renameJson.skipped).toBe(false);
    expect(renameJson.file.key).toBe("conflicts/doc (1).txt");
  });

  it("completes a multi-part upload and reconstructs exact bytes", async () => {
    const part1Size = 5 * 1024 * 1024; // 5 MB minimum R2 part size
    const part2Size = 1024 * 64; // 64 KB final part
    const part1 = new Uint8Array(part1Size).fill(65); // 'A'
    const part2 = new Uint8Array(part2Size).fill(66); // 'B'

    const key = "videos/large-demo.bin";

    const createRes = await callWorker("/api/multipart/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, contentType: "application/octet-stream" }),
    });
    expect(createRes.status).toBe(201);
    const { uploadId } = (await createRes.json()) as { uploadId: string };
    expect(uploadId).toBeTruthy();

    const p1Res = await callWorker(
      `/api/multipart/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=1`,
      { method: "PUT", body: part1 },
    );
    expect(p1Res.status).toBe(200);
    const p1Json = (await p1Res.json()) as { partNumber: number; etag: string };

    const p2Res = await callWorker(
      `/api/multipart/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=2`,
      { method: "PUT", body: part2 },
    );
    expect(p2Res.status).toBe(200);
    const p2Json = (await p2Res.json()) as { partNumber: number; etag: string };

    const completeRes = await callWorker("/api/multipart/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key,
        uploadId,
        parts: [p2Json, p1Json], // out of order to verify server sorting
      }),
    });
    expect(completeRes.status).toBe(201);
    const completeJson = (await completeRes.json()) as {
      ok: boolean;
      file: { key: string; size: number; url: string };
    };
    expect(completeJson.ok).toBe(true);
    expect(completeJson.file.size).toBe(part1Size + part2Size);

    const headRes = await worker.fetch(
      new Request(completeJson.file.url, { method: "HEAD" }),
      env,
    );
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get("Content-Length"))).toBe(part1Size + part2Size);

    const fullGet = await worker.fetch(new Request(completeJson.file.url), env);
    const bytes = new Uint8Array(await fullGet.arrayBuffer());
    expect(bytes[0]).toBe(65);
    expect(bytes[part1Size - 1]).toBe(65);
    expect(bytes[part1Size]).toBe(66);
    expect(bytes[bytes.length - 1]).toBe(66);
  });

  it("aborts a multipart upload cleanly", async () => {
    const createRes = await callWorker("/api/multipart/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "aborted/big.zip" }),
    });
    const { uploadId } = (await createRes.json()) as { uploadId: string };

    const abortRes = await callWorker("/api/multipart/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "aborted/big.zip", uploadId }),
    });
    expect(abortRes.status).toBe(200);

    // Subsequent part upload fails
    const partRes = await callWorker(
      `/api/multipart/part?key=aborted%2Fbig.zip&uploadId=${encodeURIComponent(uploadId)}&partNumber=1`,
      { method: "PUT", body: "chunk" },
    );
    expect(partRes.status).toBe(500);
  });

  it("lists folders/files and supports recursive listing and bulk/folder deletion", async () => {
    const keys = [
      "album/2026/a.txt",
      "album/2026/b.txt",
      "album/2025/c.txt",
      "root-file.txt",
    ];
    for (const k of keys) {
      await callWorker(`/api/upload/single?key=${encodeURIComponent(k)}`, {
        method: "PUT",
        body: k,
      });
    }

    const rootList = await callWorker("/api/files?prefix=");
    const rootJson = (await rootList.json()) as {
      folders: string[];
      files: Array<{ key: string }>;
    };
    expect(rootJson.folders).toContain("album/");
    expect(rootJson.files.map((f) => f.key)).toContain("root-file.txt");

    const recList = await callWorker("/api/files?prefix=album/&recursive=true");
    const recJson = (await recList.json()) as {
      files: Array<{ key: string }>;
    };
    expect(recJson.files.map((f) => f.key).sort()).toEqual([
      "album/2025/c.txt",
      "album/2026/a.txt",
      "album/2026/b.txt",
    ]);

    // Delete entire folder prefix
    const delFolder = await callWorker("/api/files", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefix: "album/2026/" }),
    });
    expect(delFolder.status).toBe(200);
    const delJson = (await delFolder.json()) as { deletedCount: number };
    expect(delJson.deletedCount).toBe(2);

    // Bulk key deletion
    const delKeys = await callWorker("/api/files", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["album/2025/c.txt", "root-file.txt"] }),
    });
    expect(delKeys.status).toBe(200);
    expect(((await delKeys.json()) as { deletedCount: number }).deletedCount).toBe(2);
  });

  it("rejects path traversal keys", async () => {
    const res = await callWorker(
      `/api/upload/single?key=${encodeURIComponent("../etc/passwd")}`,
      { method: "PUT", body: "nope" },
    );
    expect(res.status).toBe(400);
  });

  it("enforces AUTH_TOKEN on API routes while keeping /files/* public by default", async () => {
    const protectedEnv: Env = {
      ...env,
      AUTH_TOKEN: "super-secret-token",
      PUBLIC_BUCKET_URL: "https://cdn.example.com",
    };

    const unauthUpload = await callWorker(
      "/api/upload/single?key=secure.txt",
      { method: "PUT", body: "secret-content" },
      protectedEnv,
    );
    expect(unauthUpload.status).toBe(401);

    const authUpload = await callWorker(
      "/api/upload/single?key=secure.txt",
      {
        method: "PUT",
        headers: { Authorization: "Bearer super-secret-token" },
        body: "secret-content",
      },
      protectedEnv,
    );
    expect(authUpload.status).toBe(201);
    const json = (await authUpload.json()) as { file: { url: string } };
    expect(json.file.url).toBe("https://cdn.example.com/secure.txt");

    const publicGet = await callWorker("/files/secure.txt", undefined, protectedEnv);
    expect(publicGet.status).toBe(200);
    expect(await publicGet.text()).toBe("secret-content");

    // When PRIVATE_FILES=true, /files/* also requires token
    const privateEnv: Env = { ...protectedEnv, PRIVATE_FILES: "true" };
    const blockedGet = await callWorker("/files/secure.txt", undefined, privateEnv);
    expect(blockedGet.status).toBe(401);
    const allowedGet = await callWorker(
      "/files/secure.txt?token=super-secret-token",
      undefined,
      privateEnv,
    );
    expect(allowedGet.status).toBe(200);
  });

  it("returns 503 BUCKET_NOT_BOUND when R2 binding is missing", async () => {
    const unboundEnv: Env = { ...env, BUCKET: undefined };
    const res = await callWorker("/api/files", undefined, unboundEnv);
    expect(res.status).toBe(503);
    const data = (await res.json()) as { code: string };
    expect(data.code).toBe("BUCKET_NOT_BOUND");
  });
});
