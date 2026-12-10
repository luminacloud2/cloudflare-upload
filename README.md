# R2 Vault — Cloudflare Workers Bulk & Large File Uploader

Upload large files (multi-GB via R2 Multipart Upload) and hundreds/thousands of files & nested folders directly to a **Cloudflare R2** bucket through **Cloudflare Workers**, and copy all generated file links in one click.

## Features

- **Large File Multipart Uploads**: Files `>= 10 MB` automatically upload in chunked R2 Multipart parts (`10 MB`–`80 MB` configurable, bypassing Cloudflare Worker's 100 MB per-request limit and automatically scaling chunk size for files up to TB scale).
- **Bulk Files & Folder Trees**: Drag & drop files or nested folders, or use **Select Files** / **Select Folder** (`webkitdirectory`). Preserves exact folder paths with configurable target prefix.
- **Queue Control**: Concurrent uploads (`2–8` parallel files), live speed & ETA, Pause/Resume (resumes multipart uploads from completed parts), Retry Failed, and Cancel/Abort cleanup.
- **One-Click Copy All Links**:
  - Copy all links from the current upload batch, selected files in Bucket Explorer, or an entire folder recursively.
  - Export / copy in **Plain URLs**, **Markdown**, **HTML `<a>`**, **HTML `<img>`**, **JSON**, or **CSV**.
  - Supports Worker `/files/...` URLs out of the box (with HTTP `Range` streaming & `?download=1`), or a custom `PUBLIC_BUCKET_URL` (`r2.dev` / custom domain).
- **Optional Access Protection**: Protect uploads and management APIs with an `AUTH_TOKEN` secret while keeping shared `/files/*` links public (or set `PRIVATE_FILES = "true"` to lock downloads too).

## Deploy to Cloudflare Workers

### 1. Create an R2 Bucket
In the **Cloudflare Dashboard** &rarr; **R2 Object Storage** &rarr; **Create bucket**:
- Name it `r2-uploads` (or update `"bucket_name"` in `wrangler.jsonc` to match your existing bucket name).

### 2. Deploy via Cloudflare Workers Git Integration (Recommended)
1. Go to **Cloudflare Dashboard** &rarr; **Workers & Pages** &rarr; **Create** &rarr; **Import a repository**.
2. Select this GitHub repository (`cloudflare-upload`).
3. Keep the default deploy command: `npx wrangler deploy` (build command can be empty or `npm run typecheck`).
4. After deploying (or in Worker **Settings** &rarr; **Bindings**), ensure your R2 bucket is bound with variable name **`BUCKET`**.

### Or Deploy via Wrangler CLI
```bash
npm install
npx wrangler r2 bucket create r2-uploads
npx wrangler deploy
```

## Optional Configuration

Set these in Cloudflare Dashboard (**Worker &rarr; Settings &rarr; Variables and Secrets**) or via Wrangler:

- `AUTH_TOKEN` *(Secret)*: Password/token required by the UI to upload, list, or delete files.
  ```bash
  npx wrangler secret put AUTH_TOKEN
  ```
- `PUBLIC_BUCKET_URL` *(Variable)*: Optional R2 Custom Domain or `r2.dev` URL (e.g. `https://cdn.example.com`) used when generating links. Leave empty to use the Worker's built-in `/files/<key>` route.
- `PRIVATE_FILES` *(Variable)*: Set to `"true"` to also require `AUTH_TOKEN` when downloading from `/files/*`.

## Local Development & Tests

```bash
npm install
npm run typecheck
npm test
npm run dev
```
