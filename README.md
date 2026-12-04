# Arix-Doc

**Arix-Doc** is an AI-first document processing service for applications and agents. It is designed as a standalone Vercel project with one serverless API function, a static developer/playground frontend, no third-party AI API keys, and Upstash Redis for developer identity, API-key verification, quotas and real usage metrics.

## Included processors

The supplied section B contains 21 capabilities (numbered 22–42). Each is implemented as an executable processor exposed through `POST /api/v1/execute` and the public playground:

| # | Processor ID | Implementation |
|---:|---|---|
| 22 | `file-type-detector` | Binary signature detection plus filename/MIME context |
| 23 | `file-signature-validator` | Extension-to-signature mismatch validation |
| 24 | `pdf-reader` | PDF.js text extraction, page structure and optional positioned text items |
| 25 | `pdf-page-renderer` | PDF page rasterization to PNG using PDF.js + native canvas |
| 26 | `ocr-engine` | Tesseract.js OCR for common image formats and rendered PDF pages |
| 27 | `document-layout-analyzer` | Positioned PDF text blocks, DOCX paragraphs and PPTX slide blocks |
| 28 | `table-extractor` | DOCX/XLSX/PPTX/CSV/HTML tables and text-layout PDF table candidates |
| 29 | `word-document-reader` | DOCX paragraphs, headers, footers and tables |
| 30 | `excel-reader` | XLSX workbook sheets, rows, cell values and shared strings |
| 31 | `powerpoint-reader` | PPTX slide text and tables in slide order |
| 32 | `csv-reader` | Quoted CSV parsing, escaped quotes, multiline fields and delimiter detection |
| 33 | `json-reader` | JSON parse/validation and top-level structure metadata |
| 34 | `xml-reader` | XML syntax validation and structured parsing |
| 35 | `markdown-reader` | Heading, link, list, quote and fenced-code extraction |
| 36 | `epub-reader` | EPUB package/spine traversal and chapter text extraction |
| 37 | `email-file-reader` | EML headers, multipart text and attachment metadata |
| 38 | `archive-extractor` | ZIP, TAR and GZIP-wrapped TAR extraction in memory with path/size guards |
| 39 | `image-metadata-reader` | PNG/JPEG/GIF/WebP/BMP/TIFF dimensions and basic metadata |
| 40 | `checksum-generator` | Real cryptographic checksums (SHA-256 by default) |
| 41 | `text-normalizer` | Unicode normalization, zero-width cleanup, newline and whitespace cleanup |
| 42 | `document-chunker` | Character/token-estimated chunking with overlap and offsets |

**Important implementation boundaries:** PDF table extraction is a text-layout heuristic, not a guarantee of reconstructing every visually ruled table. OCR of PDFs renders the selected page (default page 1); specify `options.page` to select another page. DOCX heading styles are not fully mapped to semantic Word styles in this build. XLSX date display styles are returned as raw cell values/serials unless the underlying file stores text. Encrypted/password-protected files are not supported. The email reader returns attachment metadata/content parts as text where available; it is not a malware scanner.

## Useful infrastructure add-ons

- AI-friendly JSON responses, stable processor IDs, request IDs and machine-readable error codes.
- `GET /api/v1/tools`, `GET /api/v1/health` and generated `GET /api/v1/openapi.json`.
- Developer self-registration with single-display API keys. Only SHA-256 key hashes are stored in Redis.
- Upstash-backed usage: calls, successes, errors, processor counts and bytes in/out, grouped by UTC day.
- Free API tier defaults: 500 requests/day, 20 requests/minute, 20 MB maximum file and 256 KB upload chunks. Configure with environment variables.
- Free web playground: no API key, no daily quota or usage meter. It has a 60-request/minute burst guard by default and a 2.8 MB direct-file limit.
- Resumable Redis-backed uploads for files larger than the Vercel JSON request limit. Upload parts expire after one hour.
- ZIP path traversal protection, archive entry/expanded-size caps, input size checks, bounded PDF rendering, CORS configuration and security headers.
- Local test suite and local Node.js development server.

## Deploy to Vercel + GitHub

1. Create a new GitHub repository for this project and push the contents of this folder to its root.
2. In Vercel, import that repository as a new project. Use the default settings; this is a static site plus a single Node.js API function.
3. Create an Upstash Redis database. In the database console, copy the **REST URL** and **REST token**.
4. Add these Vercel environment variables for Production (and Preview/Development if needed):
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
5. Optionally set `ALLOWED_ORIGINS` to a comma-separated list of allowed app origins. `*` is the default to simplify API integration; API-key authentication is still required for metered API endpoints.
6. Deploy. The homepage is the playground and developer console.

The public playground works without Redis, but API-key creation, developer authentication, persistent quotas, usage analytics and chunked uploads require Upstash Redis. The service deliberately does not fall back to ephemeral developer records in production.

### Environment variables

See [`.env.example`](.env.example). Free-tier defaults:

```env
FREE_DAILY_CALLS=500
FREE_PER_MINUTE=20
PLAYGROUND_PER_MINUTE=60
MAX_FILE_BYTES=20971520
```

You may set `SIGNUP_SECRET` to require an invitation code at registration. When set, include `signupCode` in `POST /api/v1/keys`.

## Run locally

Requires Node.js 22.13+ (Node.js 22 recommended). PDF.js 6.x requires a recent Node 22 runtime.

```bash
npm install
cp .env.example .env
# Fill in the Upstash credentials in .env for key/usage testing.
npm run dev
```

Open `http://localhost:3000`. The local server reads environment variables from the shell; it does not automatically parse `.env`. For local environment loading, use your shell/terminal's environment support or `node --env-file=.env local-dev.js` on supported Node releases.

Run tests and syntax checks:

```bash
npm test
npm run check
```

## API overview

### Create a developer key

```http
POST /api/v1/keys
Content-Type: application/json

{
  "email": "developer@example.com",
  "appName": "My AI app"
}
```

Response includes `apiKey` once. Keep it private. The developer console intentionally does not place it in browser local storage by default.

### Execute a processor

```http
POST /api/v1/execute
Authorization: Bearer arxdoc_live_...
Content-Type: application/json

{
  "tool": "pdf-reader",
  "input": {
    "filename": "report.pdf",
    "mimeType": "application/pdf",
    "dataBase64": "JVBERi0x..."
  },
  "options": { "maxPages": 100 }
}
```

For text-only processors, send `input.text`. For file processors, send `input.filename` and `input.dataBase64`.

### Use the public playground

```http
POST /api/v1/playground
Content-Type: application/json

{
  "tool": "document-chunker",
  "input": { "text": "Long document text..." },
  "options": { "maxTokens": 900, "overlapChars": 120 }
}
```

This endpoint does not require a developer key. It is subject to a per-minute anti-abuse burst guard and file-size/runtime safety limits.

### Resumable upload for larger files

1. `POST /api/v1/uploads/start` with `{ "filename":"large.pdf", "totalBytes":12000000, "mimeType":"application/pdf" }`.
2. Upload each 256 KB (or smaller final) raw-binary piece with `PUT /api/v1/uploads/{uploadId}/{partIndex}` and `Content-Type: application/octet-stream`.
3. Finish with `POST /api/v1/uploads/{uploadId}/complete` and `{ "tool":"pdf-reader", "options":{} }`.

The complete call reassembles chunks in memory, processes the document, updates usage, then deletes the Redis upload keys. Sessions and parts expire after one hour. Each developer can hold one active upload session at a time; this caps orphaned Redis chunks. The final chunk must have the exact remaining byte count. Upload creation, chunking and completion all require a developer key.

### Usage and discovery

- `GET /api/v1/usage` — real daily counters for the authenticated developer.
- `GET /api/v1/tools` — processor catalogue and input limits.
- `GET /api/v1/health` — runtime and Redis configuration status.
- `GET /api/v1/openapi.json` — lightweight OpenAPI document.

## Limits and operational notes

- Vercel Hobby has platform request/response and compute ceilings. The service caps incoming request bodies at 4 MiB, direct raw files at 2.8 MB, and JSON responses at 3.8 MB so it stays below Vercel serverless payload limits. Chunk uploads support up to 20 MB per file by default and use temporary Upstash storage.
- Vercel documents a 4.5 MB request/response payload limit for functions. The smaller service caps above intentionally leave headroom for JSON/base64 overhead.
- Upstash Redis Free currently has finite limits (250 MB storage, 500,000 commands/month and 10 GB monthly bandwidth). Actual capacity depends on active developers, file chunk counts and usage writes. These are platform plan limits, not guaranteed Arix-Doc allocations.
- Vercel Hobby is restricted to personal, non-commercial use. Use a Vercel plan that permits your commercial workload or another host whose terms allow it before offering Arix-Doc as a commercial public service.
- PDF parsing, OCR, Office parsing and archive expansion are CPU/memory intensive. The function is configured for up to 300 seconds, subject to the selected Vercel plan/runtime entitlement. Large or pathological files can still exceed execution, memory or CPU limits; the public free tier is not a reliable bulk-processing environment.
- OCR uses Tesseract.js with the English language data path hosted by the public Tesseract data project by default. This is not a paid API and requires outbound network access on the first uncached use. Set `TESSERACT_LANG_PATH` to a self-hosted/local path and deploy language data yourself when you need offline operation. Only the Tesseract OCR language data is fetched; no document is sent to an AI provider.
- `@napi-rs/canvas` includes native binaries selected for the deployment platform. Deploy from Vercel's supported Node.js Linux environment; avoid custom build settings that omit optional native package files.
- No file contents are intentionally persisted in Redis. Redis stores API-key hashes, developer metadata, quota/usage counters and short-lived resumable upload chunks.
- The registration endpoint has IP throttling but no email verification provider (none is configured and no external mail API is used). For a private beta, set `SIGNUP_SECRET`; do not treat self-registration alone as verified identity.
- The public tester has no per-developer daily API quota, but it still has an in-memory per-IP/per-instance burst guard and Vercel runtime limits. That guard is not a substitute for durable global rate limiting. A no-cost hosting account is not unlimited compute, and “unlimited playground” means no Arix-Doc daily counter—not infinite throughput or guaranteed uptime.

## Security notes

Use a separate production Redis database for this service. Never expose the Upstash write token in client-side code. Use API keys only from your backend for production integrations. Configure restrictive `ALLOWED_ORIGINS` where browser-based cross-origin access is needed. API keys can be revoked by deleting their `keyhash:<sha256>` Redis record in the Upstash console; developer records and usage history can remain for audit. Uploaded chunk keys expire automatically after one hour.

## Files

- `api/[...path].js` — single Vercel API router and developer endpoints.
- `src/tools.js` — processors and document parsers.
- `src/redis.js` — Upstash REST wrapper.
- `index.html` — playground, API-key console, usage view and API reference.
- `local-dev.js` — local static/API server.
- `tests/tools.test.js` — built-in Node test suite.
