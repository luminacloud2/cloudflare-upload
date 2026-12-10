import { buildObjectKey } from "./utils.js";

export const DEFAULT_MULTIPART_THRESHOLD = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB
export const MAX_CHUNK_SIZE = 90 * 1024 * 1024; // 90 MB (safe under 100 MB Worker body limit)
export const MAX_R2_PARTS = 9500;

export class UploadPausedError extends Error {
  constructor() {
    super("Upload paused");
    this.name = "UploadPausedError";
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super("Upload cancelled");
    this.name = "UploadCancelledError";
  }
}

export class UploadQueueManager {
  constructor(options = {}) {
    this.getAuthToken = options.getAuthToken || (() => "");
    this.onUpdate = options.onUpdate || (() => {});
    this.onFileCompleted = options.onFileCompleted || (() => {});
    this.onAuthError = options.onAuthError || (() => {});

    this.items = [];
    this.nextId = 1;
    this.isPausedAll = false;
    this.concurrency = options.concurrency || 4;
    this.partConcurrency = options.partConcurrency || 3;
    this.chunkSizeBytes = options.chunkSizeBytes || DEFAULT_CHUNK_SIZE;
    this.multipartThresholdBytes =
      options.multipartThresholdBytes || DEFAULT_MULTIPART_THRESHOLD;

    this.activeCount = 0;
    this.speedSamples = [];
    this.lastByteSnapshot = 0;
    this.lastSpeedTime = Date.now();
    this.currentSpeedBps = 0;
  }

  setSettings({ concurrency, chunkSizeBytes }) {
    if (Number.isFinite(concurrency) && concurrency >= 1) {
      this.concurrency = Math.min(8, Math.max(1, Math.trunc(concurrency)));
      this.pump();
    }
    if (Number.isFinite(chunkSizeBytes) && chunkSizeBytes >= 5 * 1024 * 1024) {
      this.chunkSizeBytes = Math.min(MAX_CHUNK_SIZE, chunkSizeBytes);
    }
  }

  enqueueFiles(entries, { prefix = "", preserveFolders = true, conflict = "overwrite" } = {}) {
    const added = [];
    for (const entry of entries) {
      const file = entry.file || entry;
      const relativePath = entry.relativePath || file.webkitRelativePath || file.name;
      const key = buildObjectKey({
        prefix,
        relativePath,
        fileName: file.name,
        preserveFolders,
      });
      if (!key) continue;

      const item = {
        id: `u-${this.nextId++}`,
        file,
        name: file.name,
        relativePath,
        key,
        size: file.size || 0,
        contentType: file.type || "",
        conflict,
        status: this.isPausedAll ? "paused" : "queued",
        uploadedBytes: 0,
        progress: 0,
        error: "",
        result: null,
        multipart: null, // { uploadId, finalKey, uploadedParts: Map<number, string>, totalParts, chunkSize }
        activeControllers: new Set(),
      };
      this.items.push(item);
      added.push(item);
    }

    this.emitUpdate();
    this.pump();
    return added;
  }

  getStats() {
    let totalBytes = 0;
    let uploadedBytes = 0;
    let completedCount = 0;
    let failedCount = 0;
    let activeCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;

    for (const item of this.items) {
      if (item.status === "cancelled") continue;
      totalBytes += item.size;
      if (item.status === "completed") {
        uploadedBytes += item.size;
        completedCount++;
      } else {
        uploadedBytes += Math.min(item.uploadedBytes, item.size);
        if (item.status === "uploading") activeCount++;
        else if (item.status === "queued") queuedCount++;
        else if (item.status === "paused") pausedCount++;
        else if (item.status === "failed") failedCount++;
      }
    }

    const now = Date.now();
    const dt = (now - this.lastSpeedTime) / 1000;
    if (dt >= 0.4) {
      const deltaBytes = Math.max(0, uploadedBytes - this.lastByteSnapshot);
      const instantBps = deltaBytes / dt;
      this.currentSpeedBps =
        activeCount > 0
          ? this.currentSpeedBps * 0.6 + instantBps * 0.4
          : 0;
      this.lastByteSnapshot = uploadedBytes;
      this.lastSpeedTime = now;
    }

    const remainingBytes = Math.max(0, totalBytes - uploadedBytes);
    const etaSeconds =
      this.currentSpeedBps > 1024 ? remainingBytes / this.currentSpeedBps : Infinity;

    return {
      totalCount: this.items.filter((i) => i.status !== "cancelled").length,
      completedCount,
      failedCount,
      activeCount,
      queuedCount,
      pausedCount,
      totalBytes,
      uploadedBytes,
      overallPercent:
        totalBytes > 0
          ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100))
          : completedCount > 0
            ? 100
            : 0,
      speedBps: this.currentSpeedBps,
      etaSeconds,
      isPausedAll: this.isPausedAll,
    };
  }

  emitUpdate() {
    this.onUpdate(this.items, this.getStats());
  }

  pump() {
    if (this.isPausedAll) return;

    while (this.activeCount < this.concurrency) {
      const next = this.items.find((item) => item.status === "queued");
      if (!next) break;
      this.startItem(next);
    }
  }

  async startItem(item) {
    item.status = "uploading";
    item.error = "";
    this.activeCount++;
    this.emitUpdate();

    try {
      let resultFile;
      if (item.size >= this.multipartThresholdBytes) {
        resultFile = await this.uploadMultipart(item);
      } else {
        resultFile = await this.uploadSingle(item);
      }

      if (item.status === "cancelled" || item.status === "paused") {
        return;
      }

      item.status = "completed";
      item.uploadedBytes = item.size;
      item.progress = 100;
      item.result = resultFile;
      this.onFileCompleted(resultFile, item);
    } catch (err) {
      if (err instanceof UploadPausedError || item.status === "paused") {
        item.status = "paused";
      } else if (err instanceof UploadCancelledError || item.status === "cancelled") {
        item.status = "cancelled";
      } else {
        item.status = "failed";
        item.error = err instanceof Error ? err.message : "Upload failed";
      }
    } finally {
      item.activeControllers.clear();
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.emitUpdate();
      this.pump();
    }
  }

  authHeaders(extra = {}) {
    const headers = { ...extra };
    const token = this.getAuthToken();
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  async apiJson(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      headers: this.authHeaders({
        "Content-Type": "application/json",
        ...(options.headers || {}),
      }),
    });

    if (res.status === 401) {
      this.onAuthError();
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  sendXhrPut(url, body, headers, item, onProgress) {
    return new Promise((resolve, reject) => {
      if (item.status === "paused") return reject(new UploadPausedError());
      if (item.status === "cancelled") return reject(new UploadCancelledError());

      const xhr = new XMLHttpRequest();
      const abortWrapper = { abort: () => xhr.abort() };
      item.activeControllers.add(abortWrapper);

      xhr.open("PUT", url, true);
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null) {
          xhr.setRequestHeader(k, String(v));
        }
      }

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(ev.loaded, ev.total);
        }
      };

      xhr.onload = () => {
        item.activeControllers.delete(abortWrapper);
        if (xhr.status === 401) {
          this.onAuthError();
        }
        let parsed = {};
        try {
          parsed = JSON.parse(xhr.responseText || "{}");
        } catch {
          // ignore
        }
        if (xhr.status >= 200 && xhr.status < 300 && parsed.ok !== false) {
          resolve(parsed);
        } else {
          reject(new Error(parsed.error || `HTTP ${xhr.status} upload error`));
        }
      };

      xhr.onerror = () => {
        item.activeControllers.delete(abortWrapper);
        reject(new Error("Network error while uploading"));
      };

      xhr.onabort = () => {
        item.activeControllers.delete(abortWrapper);
        if (item.status === "paused") reject(new UploadPausedError());
        else reject(new UploadCancelledError());
      };

      xhr.send(body);
    });
  }

  async uploadSingle(item) {
    const params = new URLSearchParams({
      key: item.key,
      conflict: item.conflict,
    });
    if (item.contentType) {
      params.set("contentType", item.contentType);
    }

    const data = await this.withRetry(item, async () => {
      return await this.sendXhrPut(
        `/api/upload/single?${params.toString()}`,
        item.file,
        this.authHeaders({
          "Content-Type": item.contentType || "application/octet-stream",
        }),
        item,
        (loaded) => {
          item.uploadedBytes = loaded;
          item.progress =
            item.size > 0 ? Math.min(99, Math.round((loaded / item.size) * 100)) : 99;
          this.emitUpdate();
        },
      );
    });

    return data.file;
  }

  async uploadMultipart(item) {
    if (!item.multipart) {
      const createData = await this.apiJson("/api/multipart/create", {
        method: "POST",
        body: JSON.stringify({
          key: item.key,
          contentType: item.contentType || undefined,
          conflict: item.conflict,
        }),
      });

      if (createData.skipped) {
        return createData.file;
      }

      const chunkSize = Math.min(
        MAX_CHUNK_SIZE,
        Math.max(this.chunkSizeBytes, Math.ceil(item.size / MAX_R2_PARTS)),
      );
      const totalParts = Math.ceil(item.size / chunkSize);

      item.multipart = {
        uploadId: createData.uploadId,
        finalKey: createData.key,
        chunkSize,
        totalParts,
        uploadedParts: new Map(), // partNumber -> etag
      };
    }

    const mp = item.multipart;
    const partProgress = new Map();

    const updateMultipartProgress = () => {
      let bytes = 0;
      for (let p = 1; p <= mp.totalParts; p++) {
        const partStart = (p - 1) * mp.chunkSize;
        const partLen = Math.min(mp.chunkSize, item.size - partStart);
        if (mp.uploadedParts.has(p)) {
          bytes += partLen;
        } else {
          bytes += partProgress.get(p) || 0;
        }
      }
      item.uploadedBytes = Math.min(bytes, item.size);
      item.progress =
        item.size > 0
          ? Math.min(99, Math.round((item.uploadedBytes / item.size) * 100))
          : 99;
      this.emitUpdate();
    };

    const pendingPartNumbers = [];
    for (let p = 1; p <= mp.totalParts; p++) {
      if (!mp.uploadedParts.has(p)) {
        pendingPartNumbers.push(p);
      }
    }

    let cursor = 0;
    const workerCount = Math.min(this.partConcurrency, pendingPartNumbers.length || 1);

    const runPartWorker = async () => {
      while (cursor < pendingPartNumbers.length) {
        if (item.status === "paused") throw new UploadPausedError();
        if (item.status === "cancelled") throw new UploadCancelledError();

        const partNumber = pendingPartNumbers[cursor++];
        const start = (partNumber - 1) * mp.chunkSize;
        const end = Math.min(start + mp.chunkSize, item.size);
        const chunk = item.file.slice(start, end);

        const params = new URLSearchParams({
          key: mp.finalKey,
          uploadId: mp.uploadId,
          partNumber: String(partNumber),
        });

        const res = await this.withRetry(item, async () => {
          return await this.sendXhrPut(
            `/api/multipart/part?${params.toString()}`,
            chunk,
            this.authHeaders({ "Content-Type": "application/octet-stream" }),
            item,
            (loaded) => {
              partProgress.set(partNumber, loaded);
              updateMultipartProgress();
            },
          );
        });

        mp.uploadedParts.set(partNumber, res.etag);
        partProgress.delete(partNumber);
        updateMultipartProgress();
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runPartWorker()));

    const parts = Array.from(mp.uploadedParts.entries())
      .map(([partNumber, etag]) => ({ partNumber, etag }))
      .sort((a, b) => a.partNumber - b.partNumber);

    const completed = await this.apiJson("/api/multipart/complete", {
      method: "POST",
      body: JSON.stringify({
        key: mp.finalKey,
        uploadId: mp.uploadId,
        parts,
      }),
    });

    return completed.file;
  }

  async withRetry(item, fn, maxAttempts = 3) {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (item.status === "paused") throw new UploadPausedError();
      if (item.status === "cancelled") throw new UploadCancelledError();

      try {
        return await fn();
      } catch (err) {
        if (err instanceof UploadPausedError || err instanceof UploadCancelledError) {
          throw err;
        }
        lastError = err;
        if (attempt < maxAttempts) {
          const delayMs = 400 * Math.pow(2, attempt - 1);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    throw lastError;
  }

  pauseItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    if (item.status === "uploading" || item.status === "queued") {
      item.status = "paused";
      for (const ctrl of item.activeControllers) ctrl.abort();
      this.emitUpdate();
    }
  }

  resumeItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    if (item.status === "paused" || item.status === "failed") {
      item.status = "queued";
      item.error = "";
      this.isPausedAll = false;
      this.emitUpdate();
      this.pump();
    }
  }

  async cancelItem(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    item.status = "cancelled";
    for (const ctrl of item.activeControllers) ctrl.abort();
    if (item.multipart && item.multipart.uploadId) {
      try {
        await this.apiJson("/api/multipart/abort", {
          method: "POST",
          body: JSON.stringify({
            key: item.multipart.finalKey,
            uploadId: item.multipart.uploadId,
          }),
        });
      } catch {
        // ignore abort cleanup failure
      }
    }
    this.items = this.items.filter((i) => i.id !== id);
    this.emitUpdate();
  }

  pauseAll() {
    this.isPausedAll = true;
    for (const item of this.items) {
      if (item.status === "uploading" || item.status === "queued") {
        item.status = "paused";
        for (const ctrl of item.activeControllers) ctrl.abort();
      }
    }
    this.emitUpdate();
  }

  resumeAll() {
    this.isPausedAll = false;
    for (const item of this.items) {
      if (item.status === "paused") {
        item.status = "queued";
      }
    }
    this.emitUpdate();
    this.pump();
  }

  retryFailed() {
    this.isPausedAll = false;
    for (const item of this.items) {
      if (item.status === "failed") {
        item.status = "queued";
        item.error = "";
      }
    }
    this.emitUpdate();
    this.pump();
  }

  clearCompleted() {
    this.items = this.items.filter((i) => i.status !== "completed");
    this.emitUpdate();
  }

  async cancelAll() {
    const activeOrPending = this.items.filter(
      (i) => i.status !== "completed" && i.status !== "cancelled",
    );
    await Promise.all(activeOrPending.map((i) => this.cancelItem(i.id)));
  }
}
