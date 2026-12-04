import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseCsv, normalizeText, chunkText, detectSignature, imageMetadata, executeTool, TOOL_CATALOG } from '../src/tools.js';

test('catalogue exposes every document capability from the supplied section', () => {
  assert.equal(TOOL_CATALOG.length, 21);
  assert.equal(new Set(TOOL_CATALOG.map(t => t.id)).size, 21);
});

test('CSV parser handles quoted commas, escaped quotes and newlines', () => {
  const parsed = parseCsv('name,note\n"Arix, Doc","said ""hello"""\n"two\nlines",ok');
  assert.equal(parsed.rowCount, 3);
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

test('chunker honours chunk size and overlap while preserving source text', () => {
  const source = ('paragraph words '.repeat(120)).trim();
  const result = chunkText(source, { maxChars: 400, overlapChars: 40 });
  assert.ok(result.chunkCount > 1);
  assert.equal(result.chunks[0].start, 0);
  assert.ok(result.chunks.every(c => c.text.length <= 400));
  assert.ok(result.chunks[1].start < result.chunks[0].end);
  assert.equal(result.totalCharacters, source.length);
});

test('signature detector recognises common binary formats', () => {
  assert.equal(detectSignature(Buffer.from('%PDF-1.7')).type, 'pdf');
  assert.equal(detectSignature(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])).type, 'png');
  assert.equal(detectSignature(Buffer.from([0xff,0xd8,0xff,0xd9])).type, 'jpeg');
  assert.equal(detectSignature(Buffer.from('PK\x03\x04', 'binary')).type, 'zip');
});

test('PNG metadata reader returns dimensions from IHDR', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
  png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  const meta = imageMetadata(png);
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
  assert.ok(Math.abs(meta.aspectRatio - (640/480)) < 0.00001);
});

test('JSON reader rejects invalid JSON and parses valid JSON through the public executor', async () => {
  const valid = await executeTool('json-reader', { text: '{"a":1}' });
  assert.equal(valid.data.a, 1);
  await assert.rejects(() => executeTool('json-reader', { text: '{bad}' }), /Invalid JSON/);
});

test('checksum tool calculates real SHA-256 digests', async () => {
  const content = Buffer.from('arix-doc-test');
  const result = await executeTool('checksum-generator', { bytes: content }, { algorithm: 'sha256' });
  assert.equal(result.checksum, crypto.createHash('sha256').update(content).digest('hex'));
});
