interface StoredObject {
  key: string;
  data: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
  httpEtag: string;
  uploaded: Date;
}

interface ActiveMultipart {
  key: string;
  uploadId: string;
  httpMetadata?: R2HTTPMetadata;
  parts: Map<number, { etag: string; data: Uint8Array }>;
  aborted: boolean;
}

function toUint8Array(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<Uint8Array> {
  if (value === null) return Promise.resolve(new Uint8Array(0));
  if (typeof value === "string") return Promise.resolve(new TextEncoder().encode(value));
  if (value instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Promise.resolve(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value instanceof Blob) {
    return value.arrayBuffer().then((ab) => new Uint8Array(ab));
  }
  // ReadableStream
  return new Response(value).arrayBuffer().then((ab) => new Uint8Array(ab));
}

function makeR2Object(stored: StoredObject): R2Object {
  return {
    key: stored.key,
    version: "v1",
    size: stored.data.byteLength,
    etag: stored.httpEtag.replace(/"/g, ""),
    httpEtag: stored.httpEtag,
    checksums: { toJSON: () => ({}) } as R2Checksums,
    uploaded: stored.uploaded,
    httpMetadata: stored.httpMetadata,
    customMetadata: {},
    storageClass: "Standard",
    writeHttpMetadata(headers: Headers) {
      if (stored.httpMetadata?.contentType) {
        headers.set("Content-Type", stored.httpMetadata.contentType);
      }
    },
  };
}

function makeR2ObjectBody(stored: StoredObject, slice?: Uint8Array): R2ObjectBody {
  const bytes = slice ?? stored.data;
  const base = makeR2Object(stored);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    ...base,
    body: stream,
    bodyUsed: false,
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
    async bytes() {
      return bytes.slice();
    },
    async text() {
      return new TextDecoder().decode(bytes);
    },
    async json<T>() {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    },
    async blob() {
      return new Blob([bytes.slice()]);
    },
    writeHttpMetadata(headers: Headers) {
      base.writeHttpMetadata(headers);
    },
  };
}

export class MockR2Bucket {
  private objects = new Map<string, StoredObject>();
  private multiparts = new Map<string, ActiveMultipart>();
  private etagCounter = 1;

  async head(key: string): Promise<R2Object | null> {
    const stored = this.objects.get(key);
    return stored ? makeR2Object(stored) : null;
  }

  async get(
    key: string,
    options?: R2GetOptions,
  ): Promise<R2ObjectBody | R2Object | null> {
    const stored = this.objects.get(key);
    if (!stored) return null;

    if (options?.onlyIf && options.onlyIf instanceof Headers) {
      const inm = options.onlyIf.get("If-None-Match");
      if (inm && inm === stored.httpEtag) {
        return makeR2Object(stored);
      }
    }

    if (options?.range && "offset" in options.range) {
      const offset = options.range.offset ?? 0;
      const length = options.range.length ?? stored.data.byteLength - offset;
      const slice = stored.data.slice(offset, offset + length);
      return makeR2ObjectBody(stored, slice);
    }

    return makeR2ObjectBody(stored);
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: R2PutOptions,
  ): Promise<R2Object> {
    const data = await toUint8Array(value);
    const httpMetadata =
      options?.httpMetadata && !(options.httpMetadata instanceof Headers)
        ? options.httpMetadata
        : undefined;
    const stored: StoredObject = {
      key,
      data,
      httpMetadata,
      httpEtag: `"etag-${this.etagCounter++}"`,
      uploaded: new Date(),
    };
    this.objects.set(key, stored);
    return makeR2Object(stored);
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      this.objects.delete(k);
    }
  }

  async list(options: R2ListOptions = {}): Promise<R2Objects> {
    const prefix = options.prefix || "";
    const delimiter = options.delimiter;
    const limit = options.limit ?? 1000;
    const startIndex = options.cursor ? Number(options.cursor) : 0;

    const matchingKeys = Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();

    const objects: R2Object[] = [];
    const folderSet = new Set<string>();

    for (const key of matchingKeys) {
      if (delimiter) {
        const rest = key.slice(prefix.length);
        const idx = rest.indexOf(delimiter);
        if (idx >= 0) {
          folderSet.add(prefix + rest.slice(0, idx + delimiter.length));
          continue;
        }
      }
      objects.push(makeR2Object(this.objects.get(key)!));
    }

    const page = objects.slice(startIndex, startIndex + limit);
    const nextIdx = startIndex + page.length;
    const truncated = nextIdx < objects.length;

    return {
      objects: page,
      delimitedPrefixes: Array.from(folderSet).sort(),
      truncated,
      cursor: truncated ? String(nextIdx) : undefined,
    } as R2Objects;
  }

  async createMultipartUpload(
    key: string,
    options?: R2MultipartOptions,
  ): Promise<R2MultipartUpload> {
    const uploadId = `mp-${this.etagCounter++}`;
    const httpMetadata =
      options?.httpMetadata && !(options.httpMetadata instanceof Headers)
        ? options.httpMetadata
        : undefined;
    this.multiparts.set(uploadId, {
      key,
      uploadId,
      httpMetadata,
      parts: new Map(),
      aborted: false,
    });
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    const session = this.multiparts.get(uploadId);
    if (!session || session.key !== key || session.aborted) {
      throw new Error(`Multipart upload not found: ${uploadId}`);
    }

    const bucket = this;
    return {
      key,
      uploadId,
      async uploadPart(
        partNumber: number,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
      ): Promise<R2UploadedPart> {
        if (session.aborted) throw new Error("Upload was aborted");
        const data = await toUint8Array(value);
        const etag = `part-${partNumber}-${bucket.etagCounter++}`;
        session.parts.set(partNumber, { etag, data });
        return { partNumber, etag };
      },
      async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
        if (session.aborted) throw new Error("Upload was aborted");
        const ordered = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
        let totalLen = 0;
        const chunks: Uint8Array[] = [];
        for (const p of ordered) {
          const storedPart = session.parts.get(p.partNumber);
          if (!storedPart || storedPart.etag !== p.etag) {
            throw new Error(`Invalid part ${p.partNumber}`);
          }
          chunks.push(storedPart.data);
          totalLen += storedPart.data.byteLength;
        }
        const combined = new Uint8Array(totalLen);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bucket.multiparts.delete(uploadId);
        return bucket.put(key, combined, { httpMetadata: session.httpMetadata });
      },
      async abort(): Promise<void> {
        session.aborted = true;
        bucket.multiparts.delete(uploadId);
      },
    };
  }
}
