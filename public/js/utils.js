export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / Math.pow(1024, exponent);
  return `${value >= 100 || exponent === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[exponent]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--";
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.ceil(seconds % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function sanitizeSegmentPath(rawPath) {
  return String(rawPath || "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((s) => s && s !== "." && s !== "..")
    .join("/");
}

export function buildObjectKey({ prefix = "", relativePath = "", fileName = "", preserveFolders = true }) {
  const cleanPrefix = sanitizeSegmentPath(prefix);
  const cleanRel = sanitizeSegmentPath(relativePath);
  const cleanName = sanitizeSegmentPath(fileName);

  const chosenPath = preserveFolders && cleanRel ? cleanRel : cleanName.split("/").pop() || cleanRel;
  if (!chosenPath) return "";
  return cleanPrefix ? `${cleanPrefix}/${chosenPath}` : chosenPath;
}

export function encodeKeyForUrl(key) {
  return String(key || "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function resolveDisplayUrl(key, origin, customPublicBase = "") {
  const encoded = encodeKeyForUrl(key);
  const base = String(customPublicBase || "").trim().replace(/\/+$/, "");
  if (base) {
    return `${base}/${encoded}`;
  }
  return `${String(origin || "").replace(/\/+$/, "")}/files/${encoded}`;
}

export function formatLinks(items, format = "urls") {
  if (!Array.isArray(items) || items.length === 0) return "";

  switch (format) {
    case "markdown":
      return items
        .map((item) => {
          const name = item.key.split("/").pop() || item.key;
          return `[${name}](${item.url})`;
        })
        .join("\n");
    case "html-a":
      return items
        .map((item) => {
          const name = escapeHtml(item.key.split("/").pop() || item.key);
          return `<a href="${escapeAttr(item.url)}" target="_blank" rel="noopener">${name}</a>`;
        })
        .join("\n");
    case "html-img":
      return items
        .map((item) => {
          const name = escapeAttr(item.key.split("/").pop() || item.key);
          return `<img src="${escapeAttr(item.url)}" alt="${name}" loading="lazy" />`;
        })
        .join("\n");
    case "json":
      return JSON.stringify(
        items.map((item) => ({
          key: item.key,
          url: item.url,
          size: item.size ?? 0,
          contentType: item.contentType || "",
        })),
        null,
        2,
      );
    case "csv": {
      const header = "key,url,size,contentType";
      const rows = items.map((item) =>
        [
          csvCell(item.key),
          csvCell(item.url),
          csvCell(String(item.size ?? 0)),
          csvCell(item.contentType || ""),
        ].join(","),
      );
      return [header, ...rows].join("\n");
    }
    case "urls":
    default:
      return items.map((item) => item.url).join("\n");
  }
}

function csvCell(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeAttr(str) {
  return escapeHtml(str);
}

/**
 * Reads all entries from a FileSystemDirectoryReader, looping until empty
 * because browsers return at most ~100 entries per readEntries() batch.
 */
export function readAllDirectoryEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const readBatch = () => {
      reader.readEntries(
        (entries) => {
          if (!entries || entries.length === 0) {
            resolve(all);
            return;
          }
          all.push(...entries);
          readBatch();
        },
        (err) => reject(err),
      );
    };
    readBatch();
  });
}

export async function traverseEntry(entry, parentPath = "") {
  if (!entry) return [];

  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => {
      entry.file(resolve, reject);
    });
    const relPath = parentPath ? `${parentPath}/${file.name}` : file.name;
    return [{ file, relativePath: relPath }];
  }

  if (entry.isDirectory) {
    const dirPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    const reader = entry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const collected = [];
    for (const child of children) {
      const nested = await traverseEntry(child, dirPath);
      collected.push(...nested);
    }
    return collected;
  }

  return [];
}

export async function collectDroppedItems(dataTransfer) {
  if (!dataTransfer) return [];

  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length > 0) {
    const results = [];
    for (const entry of entries) {
      const traversed = await traverseEntry(entry, "");
      results.push(...traversed);
    }
    return results;
  }

  return Array.from(dataTransfer.files || []).map((file) => ({
    file,
    relativePath: file.webkitRelativePath || file.name,
  }));
}
