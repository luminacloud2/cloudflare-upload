import type {
  ConflictStrategy,
  DeleteFilesBody,
  Env,
  MultipartAbortBody,
  MultipartCompleteBody,
  MultipartCreateBody,
  UploadedFileInfo,
} from "./types";
import {
  CORS_HEADERS,
  addConflictSuffix,
  buildPublicUrl,
  decodeKeyFromPath,
  errorResponse,
  guessContentType,
  jsonResponse,
  parseByteRange,
  sanitizeKey,
  sanitizePrefix,
  timingSafeEqual,
} from "./utils";

const MAX_SINGLE_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const RECOMMENDED_CHUNK_BYTES = 10 * 1024 * 1024; // 10 MB (above R2 5 MB min, well under 100 MB Worker limit)
const MAX_CHUNK_BYTES = 95 * 1024 * 1024; // 95 MB

function extractAuthToken(request: Request, url: URL, allowQueryToken = false): string {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const headerToken = request.headers.get("X-Auth-Token");
  if (headerToken) {
    return headerToken.trim();
  }
  if (allowQueryToken) {
    return (url.searchParams.get("token") || "").trim();
  }
  return "";
}

function isAuthorized(
  request: Request,
  url: URL,
  env: Env,
  allowQueryToken = false,
): boolean {
  const configuredToken = (env.AUTH_TOKEN || "").trim();
  if (!configuredToken) return true;
  const provided = extractAuthToken(request, url, allowQueryToken);
  if (!provided) return false;
  return timingSafeEqual(provided, configuredToken);
}

function formatFileInfo(
  obj: R2Object,
  origin: string,
  publicBucketUrl?: string,
): UploadedFileInfo {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.httpEtag,
    uploaded: obj.uploaded.toISOString(),
    contentType: obj.httpMetadata?.contentType || guessContentType(obj.key),
    url: buildPublicUrl(origin, obj.key, publicBucketUrl),
  };
}

async function resolveKeyConflict(
  bucket: R2Bucket,
  key: string,
  conflict: ConflictStrategy,
): Promise<{ finalKey: string; skipped: boolean; existing?: R2Object }> {
  if (conflict === "overwrite") {
    return { finalKey: key, skipped: false };
  }

  const existing = await bucket.head(key);
  if (!existing) {
    return { finalKey: key, skipped: false };
  }

  if (conflict === "skip") {
    return { finalKey: key, skipped: true, existing };
  }

  // conflict === "rename"
  for (let i = 1; i <= 25; i++) {
    const candidate = addConflictSuffix(key, i);
    const exists = await bucket.head(candidate);
    if (!exists) {
      return { finalKey: candidate, skipped: false };
    }
  }

  const fallback = addConflictSuffix(key, Date.now());
  return { finalKey: fallback, skipped: false };
}

async function handleConfig(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const authorized = isAuthorized(request, url, env);
  return jsonResponse({
    ok: true,
    bucketBound: Boolean(env.BUCKET),
    authRequired: Boolean((env.AUTH_TOKEN || "").trim()),
    authorized,
    privateFiles: env.PRIVATE_FILES === "true",
    publicBucketUrl: (env.PUBLIC_BUCKET_URL || "").trim(),
    maxSingleUploadBytes: MAX_SINGLE_UPLOAD_BYTES,
    recommendedChunkBytes: RECOMMENDED_CHUNK_BYTES,
    maxChunkBytes: MAX_CHUNK_BYTES,
  });
}

async function handleSingleUpload(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  const rawKey =
    url.searchParams.get("key") ||
    decodeURIComponent(request.headers.get("X-File-Key") || "");
  const key = sanitizeKey(rawKey);
  if (!key) {
    return errorResponse("Invalid or missing file key.", 400, "INVALID_KEY");
  }

  const conflictParam = (url.searchParams.get("conflict") || "overwrite") as ConflictStrategy;
  const conflict: ConflictStrategy =
    conflictParam === "skip" || conflictParam === "rename" ? conflictParam : "overwrite";

  const resolved = await resolveKeyConflict(bucket, key, conflict);
  if (resolved.skipped && resolved.existing) {
    return jsonResponse({
      ok: true,
      skipped: true,
      file: formatFileInfo(resolved.existing, url.origin, env.PUBLIC_BUCKET_URL),
    });
  }

  const contentType =
    url.searchParams.get("contentType") ||
    request.headers.get("X-Content-Type") ||
    request.headers.get("Content-Type") ||
    guessContentType(resolved.finalKey);

  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_SINGLE_UPLOAD_BYTES) {
    return errorResponse(
      `File exceeds single-upload limit (${MAX_SINGLE_UPLOAD_BYTES} bytes). Use multipart upload.`,
      413,
      "PAYLOAD_TOO_LARGE",
    );
  }

  const obj = await bucket.put(resolved.finalKey, body, {
    httpMetadata: { contentType },
  });

  if (!obj) {
    return errorResponse("Failed to store object in R2.", 500, "UPLOAD_FAILED");
  }

  return jsonResponse(
    {
      ok: true,
      skipped: false,
      file: formatFileInfo(obj, url.origin, env.PUBLIC_BUCKET_URL),
    },
    201,
  );
}

async function handleMultipartCreate(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  let payload: MultipartCreateBody;
  try {
    payload = (await request.json()) as MultipartCreateBody;
  } catch {
    return errorResponse("Invalid JSON body.", 400, "INVALID_JSON");
  }

  const key = sanitizeKey(payload.key || "");
  if (!key) {
    return errorResponse("Invalid or missing file key.", 400, "INVALID_KEY");
  }

  const conflict: ConflictStrategy =
    payload.conflict === "skip" || payload.conflict === "rename"
      ? payload.conflict
      : "overwrite";

  const resolved = await resolveKeyConflict(bucket, key, conflict);
  if (resolved.skipped && resolved.existing) {
    return jsonResponse({
      ok: true,
      skipped: true,
      file: formatFileInfo(resolved.existing, url.origin, env.PUBLIC_BUCKET_URL),
    });
  }

  const contentType = payload.contentType || guessContentType(resolved.finalKey);
  const upload = await bucket.createMultipartUpload(resolved.finalKey, {
    httpMetadata: { contentType },
  });

  return jsonResponse(
    {
      ok: true,
      skipped: false,
      uploadId: upload.uploadId,
      key: upload.key,
    },
    201,
  );
}

async function handleMultipartPart(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  const key = sanitizeKey(url.searchParams.get("key") || "");
  const uploadId = (url.searchParams.get("uploadId") || "").trim();
  const partNumber = Number(url.searchParams.get("partNumber"));

  if (!key) {
    return errorResponse("Invalid or missing file key.", 400, "INVALID_KEY");
  }
  if (!uploadId) {
    return errorResponse("Missing uploadId.", 400, "MISSING_UPLOAD_ID");
  }
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return errorResponse("Invalid partNumber (must be 1..10000).", 400, "INVALID_PART_NUMBER");
  }

  const body = await request.arrayBuffer();
  if (body.byteLength === 0) {
    return errorResponse("Part body cannot be empty.", 400, "EMPTY_PART");
  }
  if (body.byteLength > MAX_CHUNK_BYTES) {
    return errorResponse(
      `Part size exceeds max chunk limit (${MAX_CHUNK_BYTES} bytes).`,
      413,
      "CHUNK_TOO_LARGE",
    );
  }

  const multipartUpload = bucket.resumeMultipartUpload(key, uploadId);
  const uploadedPart = await multipartUpload.uploadPart(partNumber, body);

  return jsonResponse({
    ok: true,
    partNumber: uploadedPart.partNumber,
    etag: uploadedPart.etag,
  });
}

async function handleMultipartComplete(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  let payload: MultipartCompleteBody;
  try {
    payload = (await request.json()) as MultipartCompleteBody;
  } catch {
    return errorResponse("Invalid JSON body.", 400, "INVALID_JSON");
  }

  const key = sanitizeKey(payload.key || "");
  const uploadId = (payload.uploadId || "").trim();
  const parts = Array.isArray(payload.parts) ? payload.parts : [];

  if (!key) {
    return errorResponse("Invalid or missing file key.", 400, "INVALID_KEY");
  }
  if (!uploadId) {
    return errorResponse("Missing uploadId.", 400, "MISSING_UPLOAD_ID");
  }
  if (parts.length === 0) {
    return errorResponse("At least one uploaded part is required.", 400, "MISSING_PARTS");
  }

  const normalizedParts = parts
    .map((p) => ({
      partNumber: Number(p.partNumber),
      etag: String(p.etag || ""),
    }))
    .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag.length > 0)
    .sort((a, b) => a.partNumber - b.partNumber);

  if (normalizedParts.length !== parts.length) {
    return errorResponse("Invalid parts list.", 400, "INVALID_PARTS");
  }

  const multipartUpload = bucket.resumeMultipartUpload(key, uploadId);
  const obj = await multipartUpload.complete(normalizedParts);

  return jsonResponse(
    {
      ok: true,
      file: formatFileInfo(obj, url.origin, env.PUBLIC_BUCKET_URL),
    },
    201,
  );
}

async function handleMultipartAbort(
  request: Request,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  let payload: MultipartAbortBody;
  try {
    payload = (await request.json()) as MultipartAbortBody;
  } catch {
    return errorResponse("Invalid JSON body.", 400, "INVALID_JSON");
  }

  const key = sanitizeKey(payload.key || "");
  const uploadId = (payload.uploadId || "").trim();

  if (!key || !uploadId) {
    return errorResponse("Both key and uploadId are required.", 400, "BAD_REQUEST");
  }

  const multipartUpload = bucket.resumeMultipartUpload(key, uploadId);
  await multipartUpload.abort();
  return jsonResponse({ ok: true });
}

async function handleListFiles(url: URL, env: Env): Promise<Response> {
  const bucket = env.BUCKET!;
  const rawPrefix = url.searchParams.get("prefix") || "";
  const prefix = rawPrefix ? sanitizePrefix(rawPrefix) : "";
  const recursive = url.searchParams.get("recursive") === "true";
  const cursor = url.searchParams.get("cursor") || undefined;
  const rawLimit = Number(url.searchParams.get("limit") || "500");
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000)
    : 500;

  const listResult = await bucket.list({
    prefix: prefix || undefined,
    delimiter: recursive ? undefined : "/",
    cursor,
    limit,
    include: ["httpMetadata"],
  });

  const files = listResult.objects.map((obj) =>
    formatFileInfo(obj, url.origin, env.PUBLIC_BUCKET_URL),
  );

  return jsonResponse({
    ok: true,
    prefix,
    recursive,
    folders: listResult.delimitedPrefixes,
    files,
    truncated: listResult.truncated,
    cursor: listResult.truncated ? listResult.cursor : null,
  });
}

async function handleDeleteFiles(
  request: Request,
  env: Env,
): Promise<Response> {
  const bucket = env.BUCKET!;
  let payload: DeleteFilesBody;
  try {
    payload = (await request.json()) as DeleteFilesBody;
  } catch {
    return errorResponse("Invalid JSON body.", 400, "INVALID_JSON");
  }

  let deletedCount = 0;

  if (Array.isArray(payload.keys) && payload.keys.length > 0) {
    const validKeys = payload.keys
      .map((k) => sanitizeKey(k))
      .filter((k): k is string => Boolean(k));

    for (let i = 0; i < validKeys.length; i += 1000) {
      const batch = validKeys.slice(i, i + 1000);
      await bucket.delete(batch);
      deletedCount += batch.length;
    }
  }

  if (payload.prefix) {
    const cleanPrefix = sanitizePrefix(payload.prefix);
    if (!cleanPrefix) {
      return errorResponse("Invalid folder prefix.", 400, "INVALID_PREFIX");
    }
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({
        prefix: cleanPrefix,
        limit: 1000,
        cursor,
      });
      if (listed.objects.length > 0) {
        const keys = listed.objects.map((o) => o.key);
        await bucket.delete(keys);
        deletedCount += keys.length;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  if (deletedCount === 0 && (!payload.keys || payload.keys.length === 0) && !payload.prefix) {
    return errorResponse("Provide keys or prefix to delete.", 400, "BAD_REQUEST");
  }

  return jsonResponse({ ok: true, deletedCount });
}

async function handleServeFile(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  if (env.PRIVATE_FILES === "true" && !isAuthorized(request, url, env, true)) {
    return errorResponse("Unauthorized.", 401, "UNAUTHORIZED");
  }
  if (!env.BUCKET) {
    return errorResponse(
      "R2 bucket binding 'BUCKET' is not configured.",
      503,
      "BUCKET_NOT_BOUND",
    );
  }

  const rawPath = url.pathname.slice("/files/".length);
  const key = decodeKeyFromPath(rawPath);
  if (!key) {
    return errorResponse("Invalid file key.", 400, "INVALID_KEY");
  }

  const isHead = request.method === "HEAD";
  const rangeHeader = request.headers.get("Range");
  const download = url.searchParams.get("download") === "1";

  const head = await env.BUCKET.head(key);
  if (!head) {
    return errorResponse("File not found.", 404, "NOT_FOUND");
  }

  const contentType = head.httpMetadata?.contentType || guessContentType(key);
  const fileName = key.split("/").pop() || "download";
  const safeFileName = fileName.replace(/["\\\r\n]/g, "_");

  const headers = new Headers({
    ...CORS_HEADERS,
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    ETag: head.httpEtag,
    "Cache-Control": "public, max-age=3600",
  });

  if (download) {
    headers.set("Content-Disposition", `attachment; filename="${safeFileName}"`);
  }

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && ifNoneMatch === head.httpEtag && !rangeHeader) {
    return new Response(null, { status: 304, headers });
  }

  if (isHead) {
    headers.set("Content-Length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, head.size);
    if (parsed === "invalid") {
      headers.set("Content-Range", `bytes */${head.size}`);
      return new Response("Range Not Satisfiable", { status: 416, headers });
    }

    const rangedObj = await env.BUCKET.get(key, {
      range: { offset: parsed.offset, length: parsed.length },
    });
    if (!rangedObj || !("body" in rangedObj)) {
      return errorResponse("File not found.", 404, "NOT_FOUND");
    }

    headers.set("Content-Length", String(parsed.length));
    headers.set(
      "Content-Range",
      `bytes ${parsed.offset}-${parsed.end}/${head.size}`,
    );
    return new Response(rangedObj.body, { status: 206, headers });
  }

  const obj = await env.BUCKET.get(key);
  if (!obj || !("body" in obj)) {
    return errorResponse("File not found.", 404, "NOT_FOUND");
  }

  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (
      request.method === "OPTIONS" &&
      (pathname.startsWith("/api/") || pathname.startsWith("/files/"))
    ) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (pathname === "/api/health" && request.method === "GET") {
        return jsonResponse({ ok: true, bucketBound: Boolean(env.BUCKET) });
      }

      if (pathname === "/api/config" && request.method === "GET") {
        return handleConfig(request, env);
      }

      if (pathname.startsWith("/api/")) {
        if (!isAuthorized(request, url, env)) {
          return errorResponse("Unauthorized. Provide valid access token.", 401, "UNAUTHORIZED");
        }

        if (pathname === "/api/auth/verify" && request.method === "POST") {
          return jsonResponse({ ok: true });
        }

        if (!env.BUCKET) {
          return errorResponse(
            "R2 bucket binding 'BUCKET' is not configured. Bind an R2 bucket named 'BUCKET' in wrangler.jsonc or Cloudflare Dashboard.",
            503,
            "BUCKET_NOT_BOUND",
          );
        }

        if (pathname === "/api/upload/single" && request.method === "PUT") {
          return await handleSingleUpload(request, url, env);
        }
        if (pathname === "/api/multipart/create" && request.method === "POST") {
          return await handleMultipartCreate(request, url, env);
        }
        if (pathname === "/api/multipart/part" && request.method === "PUT") {
          return await handleMultipartPart(request, url, env);
        }
        if (pathname === "/api/multipart/complete" && request.method === "POST") {
          return await handleMultipartComplete(request, url, env);
        }
        if (pathname === "/api/multipart/abort" && request.method === "POST") {
          return await handleMultipartAbort(request, env);
        }
        if (pathname === "/api/files" && request.method === "GET") {
          return await handleListFiles(url, env);
        }
        if (pathname === "/api/files" && request.method === "DELETE") {
          return await handleDeleteFiles(request, env);
        }

        return errorResponse("API route not found.", 404, "NOT_FOUND");
      }

      if (
        pathname.startsWith("/files/") &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        return await handleServeFile(request, url, env);
      }

      if (env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal Server Error";
      return errorResponse(message, 500, "INTERNAL_ERROR");
    }
  },
};
