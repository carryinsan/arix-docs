# Arix-Doc

**Arix-Doc** is an AI-first document processing service for applications and agents. It is designed as a standalone Vercel project with one serverless API function (`api/index.js`), a static developer/playground frontend (`public/index.html`), no third-party AI API keys, and pre-configured Upstash Redis for developer identity, API-key verification, quotas and real usage metrics.

## Included processors

All 21 document capabilities are implemented as executable processors exposed through `POST /api/v1/execute` and the public playground:

| # | Processor ID | Implementation |
|---:|---|---|
| 22 | `file-type-detector` | Binary signature & OOXML/EPUB container detection plus filename/MIME context |
| 23 | `file-signature-validator` | Extension-to-signature mismatch validation |
| 24 | `pdf-reader` | PDF.js text extraction, page structure and optional positioned text items |
| 25 | `pdf-page-renderer` | PDF page rasterization to PNG using PDF.js + native canvas |
| 26 | `ocr-engine` | Tesseract.js OCR for common image formats and rendered PDF pages |
| 27 | `document-layout-analyzer` | Positioned PDF text blocks, DOCX paragraphs and PPTX slide blocks |
| 28 | `table-extractor` | DOCX/XLSX/PPTX/CSV/HTML tables and text-layout PDF table candidates |
| 29 | `word-document-reader` | DOCX paragraphs, headers, footers and tables |
| 30 | `excel-reader` | XLSX workbook sheets, rows, cell values and shared strings |
| 31 | `powerpoint-reader` | PPTX slide text and tables in slide order |
| 32 | `csv-reader` | Quoted CSV parsing, escaped quotes, multiline fields, BOM cleanup and delimiter detection |
| 33 | `json-reader` | JSON parse/validation and top-level structure metadata |
| 34 | `xml-reader` | XML syntax validation and safe structured parsing (DOCTYPE/ENTITY disabled) |
| 35 | `markdown-reader` | Heading, link, list, quote and fenced-code extraction |
| 36 | `epub-reader` | EPUB package/spine traversal and chapter text extraction |
| 37 | `email-file-reader` | EML headers, UTF-8 quoted-printable/base64 text and attachment metadata |
| 38 | `archive-extractor` | ZIP, TAR, GZIP and GZIP-wrapped TAR extraction in memory with path/size guards |
| 39 | `image-metadata-reader` | PNG/JPEG/GIF/WebP/BMP/TIFF dimensions and basic metadata |
| 40 | `checksum-generator` | Real cryptographic checksums (SHA-256 by default) |
| 41 | `text-normalizer` | Unicode normalization, zero-width cleanup, newline and whitespace cleanup |
| 42 | `document-chunker` | Character/token-estimated chunking with overlap and offsets |

## Deploy to Vercel + GitHub

1. Push the contents of this archive directly to the root of a GitHub repository (or deploy directly to Vercel).
2. In Vercel, import the repository with default settings (`vercel.json` sets `"outputDirectory": "public"` so only `public/index.html` is served statically and `src/` is never publicly accessible).
3. Upstash Redis credentials are pre-configured in `src/redis.js` and can optionally be overridden via Vercel Environment Variables (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`).
4. The Vercel function configuration includes the installed runtime assets used by PDF.js, native canvas and Tesseract.js. The PDF runtime resolves the worker from the installed `pdfjs-dist` package and includes a literal worker import for deployment tracing; do not remove the `includeFiles` setting or mix PDF.js and worker versions.
5. The function duration is capped at 60 seconds for compatibility with Vercel Hobby deployments.
6. Deploy. The homepage is the playground and developer console.

## Run locally

Requires Node.js 22.x (recommended for PDF.js 6.x).

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. Run tests and syntax/deployment-asset checks:

```bash
npm test
npm run check
```

`npm run check` verifies the Vercel runtime-asset configuration, function duration, PDF.js, its matching legacy worker file, and native canvas. The PDF reader, page renderer, PDF-to-image OCR path, document layout analyzer, and PDF table extractor all use the same worker-configured PDF runtime. The JSON Reader checks binary signatures first and returns a file-type error for ZIP-based office documents instead of trying to parse their `PK…` container bytes as JSON. API failures include a request reference and a sanitized processor diagnostic.

## API overview

- `GET /api/v1/health` — runtime and Redis configuration status (pass `?check=redis` for a live `PING`).
- `GET /api/v1/tools` — processor catalogue and input limits.
- `GET /api/v1/openapi.json` — lightweight OpenAPI document.
- `POST /api/v1/keys` — create a free developer API key (shown once; SHA-256 hash stored in Redis).
- `POST /api/v1/keys/revoke` — revoke the presented API key.
- `GET /api/v1/usage` — real daily counters for the authenticated developer.
- `POST /api/v1/playground` — free public processor endpoint (no API key required).
- `POST /api/v1/execute` — authenticated processor endpoint (direct files up to 2.8 MB).
- `POST /api/v1/uploads/start`, `PUT /api/v1/uploads/{id}/{part}`, `POST /api/v1/uploads/{id}/complete`, `DELETE /api/v1/uploads/{id}` — resumable Redis-backed uploads for files up to 20 MB.

## Files

- `api/index.js` — single Vercel API router and developer endpoints.
- `src/tools.js` — 21 document processors and parsers.
- `src/redis.js` — Upstash REST JSON client with pre-configured credentials and timeout handling.
- `public/index.html` — static playground, API-key console, usage view and API reference.
- `local-dev.js` — local static/API server serving `public/` only.
- `tests/tools.test.js` — built-in Node test suite.
