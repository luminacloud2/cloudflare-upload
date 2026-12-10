export interface Env {
  BUCKET?: R2Bucket;
  ASSETS?: Fetcher;
  AUTH_TOKEN?: string;
  PUBLIC_BUCKET_URL?: string;
  PRIVATE_FILES?: string;
}

export type ConflictStrategy = "overwrite" | "skip" | "rename";

export interface UploadedFileInfo {
  key: string;
  size: number;
  etag: string;
  uploaded: string;
  contentType: string;
  url: string;
}

export interface MultipartCreateBody {
  key?: string;
  contentType?: string;
  conflict?: ConflictStrategy;
}

export interface MultipartCompleteBody {
  key?: string;
  uploadId?: string;
  parts?: Array<{
    partNumber: number;
    etag: string;
  }>;
}

export interface MultipartAbortBody {
  key?: string;
  uploadId?: string;
}

export interface DeleteFilesBody {
  keys?: string[];
  prefix?: string;
}
