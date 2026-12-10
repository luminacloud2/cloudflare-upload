export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-Auth-Token, X-File-Key, X-Content-Type, Range",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, ETag, Accept-Ranges, Content-Disposition",
};

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  message: string,
  status = 400,
  code = "BAD_REQUEST",
): Response {
  return jsonResponse({ ok: false, error: message, code }, status);
}

export function sanitizeKey(rawKey: string): string | null {
  if (typeof rawKey !== "string") return null;
  if (rawKey.includes("\0")) return null;

  const normalized = rawKey
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  if (!normalized) return null;

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
  }

  const encoder = new TextEncoder();
  if (encoder.encode(normalized).byteLength > 1024) {
    return null;
  }

  return normalized;
}

export function sanitizePrefix(rawPrefix: string): string {
  if (!rawPrefix) return "";
  const cleaned = rawPrefix
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "");
  if (!cleaned) return "";

  const segments = cleaned.split("/").filter((s) => s && s !== "." && s !== "..");
  if (segments.length === 0) return "";
  return `${segments.join("/")}/`;
}

export function encodeKeyForUrl(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function decodeKeyFromPath(rawPath: string): string | null {
  try {
    const decodedSegments = rawPath
      .split("/")
      .filter((s) => s.length > 0)
      .map((segment) => decodeURIComponent(segment));
    return sanitizeKey(decodedSegments.join("/"));
  } catch {
    return null;
  }
}

export function buildPublicUrl(
  origin: string,
  key: string,
  publicBucketUrl?: string,
): string {
  const encoded = encodeKeyForUrl(key);
  const customBase = (publicBucketUrl || "").trim().replace(/\/+$/, "");
  if (customBase) {
    return `${customBase}/${encoded}`;
  }
  return `${origin.replace(/\/+$/, "")}/files/${encoded}`;
}

export function addConflictSuffix(key: string, attempt: number): string {
  const lastSlash = key.lastIndexOf("/");
  const dir = lastSlash >= 0 ? key.slice(0, lastSlash + 1) : "";
  const filename = lastSlash >= 0 ? key.slice(lastSlash + 1) : key;

  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex > 0) {
    const base = filename.slice(0, dotIndex);
    const ext = filename.slice(dotIndex);
    return `${dir}${base} (${attempt})${ext}`;
  }
  return `${dir}${filename} (${attempt})`;
}

export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

export interface ParsedByteRange {
  offset: number;
  length: number;
  end: number;
}

export function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): ParsedByteRange | "invalid" {
  if (totalSize <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return "invalid";

  let start: number;
  let end: number;

  if (!startStr) {
    // Suffix range: bytes=-500
    const suffixLength = Number(endStr);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "invalid";
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
      return "invalid";
    }
    if (!endStr) {
      end = totalSize - 1;
    } else {
      end = Number(endStr);
      if (!Number.isFinite(end) || end < start) return "invalid";
      end = Math.min(end, totalSize - 1);
    }
  }

  return {
    offset: start,
    end,
    length: end - start + 1,
  };
}

export function guessContentType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    mjs: "application/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    ico: "image/x-icon",
    pdf: "application/pdf",
    zip: "application/zip",
    gz: "application/gzip",
    tar: "application/x-tar",
    "7z": "application/x-7z-compressed",
    rar: "application/vnd.rar",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    flac: "audio/flac",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    wasm: "application/wasm",
  };
  return map[ext] || "application/octet-stream";
}
