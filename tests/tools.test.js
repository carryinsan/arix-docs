import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  parseCsv, normalizeText, chunkText, detectSignature, imageMetadata,
  executeTool, TOOL_CATALOG, markdownStructure, parseEml
} from '../src/tools.js';
import { redisConfigured } from '../src/redis.js';
import apiHandler from '../api/index.js';

function mockReqRes({ method = 'GET', url = '/api/v1/health', headers = {}, body = null, query = undefined } = {}) {
  const payload = body === null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload.length ? [payload] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  if (query !== undefined) req.query = query;

  const resHeaders = {};
  let resBody = '';
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    getHeader(k) { return resHeaders[k.toLowerCase()]; },
    end(chunk = '') {
      this.headersSent = true;
      resBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    }
  };
  return {
    req,
    res,
    getStatus: () => res.statusCode,
    getHeaders: () => resHeaders,
    getJson: () => (resBody ? JSON.parse(resBody) : null)
  };
}

function makeMinimalPdf(text = 'ARIX PDF WORKER TEST') {
  const safeText = String(text).replace(/([\\()])/g, '\\$1');
  const stream = `BT /F1 18 Tf 40 150 Td (${safeText}) Tj ET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'binary')} >>\nstream\n${stream}endstream\nendobj\n`
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += object;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'binary');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

test('Upstash Redis is pre-configured with hardcoded credentials', () => {
  assert.equal(redisConfigured(), true);
});

test('catalogue exposes every document capability', () => {
  assert.equal(TOOL_CATALOG.length, 21);
  assert.equal(new Set(TOOL_CATALOG.map(t => t.id)).size, 21);
});

test('CSV parser handles BOM, quoted commas, escaped quotes and newlines', () => {
  const parsed = parseCsv('\uFEFFname,note\n"Arix, Doc","said ""hello"""\n"two\nlines",ok');
  assert.equal(parsed.rowCount, 3);
  assert.deepEqual(parsed.rows[0], ['name', 'note']);
  assert.deepEqual(parsed.rows[1], ['Arix, Doc', 'said "hello"']);
  assert.deepEqual(parsed.rows[2], ['two\nlines', 'ok']);
});

test('CSV parser detects tab-delimited input', () => {
  const parsed = parseCsv('a\tb\n1\t2');
  assert.equal(parsed.delimiter, '\t');
  assert.deepEqual(parsed.rows, [['a', 'b'], ['1', '2']]);
});

test('normalizer cleans Unicode, zero-width and excess whitespace', () => {
  const normalized = normalizeText('  A\u200B   B\r\n\r\n\r\n C  ');
  assert.equal(normalized, 'A B\n\nC');
});

test('chunker honours chunk size, overlap and handles invalid NaN options safely', () => {
  const source = ('paragraph words '.repeat(120)).trim();
  const result = chunkText(source, { maxChars: 400, overlapChars: 40 });
  assert.ok(result.chunkCount > 1);
  assert.equal(result.chunks[0].start, 0);
  assert.ok(result.chunks.every(c => c.text.length <= 400));
  assert.ok(result.chunks[1].start < result.chunks[0].end);
  assert.equal(result.totalCharacters, source.length);

  const safe = chunkText(source, { maxChars: 'invalid', overlapChars: 'bad' });
  assert.ok(safe.chunkCount >= 1);
  assert.equal(safe.totalCharacters, source.length);
});

test('markdown reader ignores # comments inside fenced code blocks', () => {
  const md = '# Real Heading\n\n```python\n# not a heading\nprint("hi")\n```\n\n## Second Heading';
  const parsed = markdownStructure(md);
  assert.equal(parsed.headings.length, 2);
  assert.equal(parsed.headings[0].text, 'Real Heading');
  assert.equal(parsed.headings[1].text, 'Second Heading');
  assert.equal(parsed.codeBlocks.length, 1);
});

test('EML parser decodes UTF-8 quoted-printable and omits raw binary attachment text', () => {
  const raw = [
    'From: alice@example.com',
    'Subject: Test',
    'Content-Type: multipart/mixed; boundary="BOUND"',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Caf=C3=A9',
    '--BOUND',
    'Content-Type: application/pdf',
    'Content-Disposition: attachment; filename="doc.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.7').toString('base64'),
    '--BOUND--'
  ].join('\r\n');
  const parsed = parseEml(raw);
  assert.equal(parsed.text, 'Café');
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, 'doc.pdf');
  assert.equal(parsed.attachments[0].sizeBytes, 8);
});

test('signature detector recognises common binary formats', () => {
  assert.equal(detectSignature(Buffer.from('%PDF-1.7')).type, 'pdf');
  assert.equal(detectSignature(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).type, 'png');
  assert.equal(detectSignature(Buffer.from([0xff, 0xd8, 0xff, 0xd9])).type, 'jpeg');
  assert.equal(detectSignature(Buffer.from('PK\x03\x04', 'binary')).type, 'zip');
});

test('PDF.js legacy worker is resolvable from the installed package', async () => {
  const workerUrl = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  await access(fileURLToPath(workerUrl));
});

test('PDF reader, renderer, layout and table processors share the worker-backed runtime', async () => {
  const bytes = makeMinimalPdf();
  const input = { filename: 'worker-regression.pdf', bytes };

  const [read, rendered, layout, tables] = await Promise.all([
    executeTool('pdf-reader', input),
    executeTool('pdf-page-renderer', input, { scale: 1 }),
    executeTool('document-layout-analyzer', input),
    executeTool('table-extractor', input)
  ]);

  assert.equal(read.pageCount, 1);
  assert.match(read.text, /ARIX PDF WORKER TEST/);
  assert.equal(rendered.mimeType, 'image/png');
  assert.deepEqual(
    Buffer.from(rendered.dataBase64, 'base64').subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  );
  assert.equal(layout.documentType, 'pdf');
  assert.equal(layout.pages.length, 1);
  assert.ok(Array.isArray(tables.tables));
});

test('PNG metadata reader returns dimensions from IHDR', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  const meta = imageMetadata(png);
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
  assert.ok(Math.abs(meta.aspectRatio - (640 / 480)) < 0.00001);
});

test('archive extractor handles standalone GZIP files cleanly', async () => {
  const gz = zlib.gzipSync(Buffer.from('hello gzip world'));
  const res = await executeTool('archive-extractor', { filename: 'note.txt.gz', bytes: gz });
  assert.equal(res.format, 'gzip');
  assert.equal(res.totalFiles, 1);
  assert.equal(res.files[0].path, 'note.txt');
  assert.equal(Buffer.from(res.files[0].dataBase64, 'base64').toString('utf8'), 'hello gzip world');
});

test('JSON reader parses plain JSON, tolerates a BOM and rejects malformed JSON clearly', async () => {
  const valid = await executeTool('json-reader', { text: '\uFEFF{"a":1}' });
  assert.equal(valid.data.a, 1);
  await assert.rejects(
    () => executeTool('json-reader', { text: '{bad}' }),
    error => error.code === 'INVALID_JSON' && /Invalid JSON syntax/.test(error.message)
  );
});

test('JSON reader detects ZIP containers before trying to parse them as JSON', async () => {
  const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]);
  await assert.rejects(
    () => executeTool('json-reader', { filename: 'report.docx', bytes: zipBytes }),
    error => error.code === 'INPUT_NOT_JSON' && error.status === 415 && /ZIP archive|DOCX/.test(error.message)
  );
});

test('OCR rejects unsupported container files with an input-specific error', async () => {
  const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]);
  await assert.rejects(
    () => executeTool('ocr-engine', { filename: 'archive.zip', bytes: zipBytes }),
    error => error.code === 'OCR_UNSUPPORTED_FILE' && error.status === 415
  );
});

test('checksum tool calculates real SHA-256 digests', async () => {
  const content = Buffer.from('arix-doc-test');
  const result = await executeTool('checksum-generator', { bytes: content }, { algorithm: 'sha256' });
  assert.equal(result.checksum, crypto.createHash('sha256').update(content).digest('hex'));
});

test('PDF renderer and PDF-to-OCR failures return specific API diagnostics instead of a generic 500', async () => {
  const brokenPdf = Buffer.from('%PDF-1.4\nintentionally-invalid');
  for (const tool of ['pdf-page-renderer', 'ocr-engine']) {
    const call = mockReqRes({
      method: 'POST',
      url: '/api/v1/playground',
      body: {
        tool,
        input: { filename: 'diagnostic-test.pdf', dataBase64: brokenPdf.toString('base64') }
      }
    });
    await apiHandler(call.req, call.res);
    const response = call.getJson();
    assert.equal(response.ok, false);
    assert.ok(response.error.code);
    assert.ok(response.error.requestId);
    assert.notEqual(response.error.message, 'The document operation failed. Check the service logs for details.');
  }
});

test('API handler resolves routes without req.query, handles playground, and rejects malformed JSON bodies', async () => {
  const health = mockReqRes({ method: 'GET', url: '/api/v1/health/' });
  await apiHandler(health.req, health.res);
  assert.equal(health.getStatus(), 200);
  assert.equal(health.getJson().redis, 'configured');

  const pg = mockReqRes({
    method: 'POST',
    url: '/api/v1/playground',
    body: { tool: 'json-reader', input: { text: '{"ok":true}' } }
  });
  await apiHandler(pg.req, pg.res);
  assert.equal(pg.getStatus(), 200);
  assert.equal(pg.getJson().result.data.ok, true);

  const badBody = mockReqRes({
    method: 'POST',
    url: '/api/v1/playground',
    body: 'null'
  });
  await apiHandler(badBody.req, badBody.res);
  assert.equal(badBody.getStatus(), 400);
  assert.equal(badBody.getJson().error.code, 'INVALID_JSON_BODY');

  const badOpts = mockReqRes({
    method: 'POST',
    url: '/api/v1/playground',
    body: { tool: 'text-normalizer', input: { text: 'hi' }, options: 'not-an-object' }
  });
  await apiHandler(badOpts.req, badOpts.res);
  assert.equal(badOpts.getStatus(), 400);
  assert.equal(badOpts.getJson().error.code, 'INVALID_OPTIONS');

  const zipAsJson = mockReqRes({
    method: 'POST',
    url: '/api/v1/playground',
    body: {
      tool: 'json-reader',
      input: {
        filename: 'report.docx',
        dataBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]).toString('base64')
      }
    }
  });
  await apiHandler(zipAsJson.req, zipAsJson.res);
  assert.equal(zipAsJson.getStatus(), 415);
  assert.equal(zipAsJson.getJson().error.code, 'INPUT_NOT_JSON');
  assert.ok(zipAsJson.getJson().error.requestId);
});
