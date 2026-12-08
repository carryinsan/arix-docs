import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_FILE_BYTES = envPositiveInt('MAX_FILE_BYTES', 20 * 1024 * 1024);
const MAX_ARCHIVE_ENTRIES = 250;
const MAX_ARCHIVE_EXPANDED = 25 * 1024 * 1024;
const MAX_ARCHIVE_RESPONSE = 2_400_000;
const textDecoder = new TextDecoder('utf-8', { fatal: false });
let pdfRuntimePromise;

function ensure(condition, message, status = 400, code = 'INVALID_INPUT') {
  if (!condition) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    throw error;
  }
}

function numOption(value, fallback, min, max, integer = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.floor(clamped) : clamped;
}

function decodeBase64(input) {
  ensure(typeof input === 'string', 'input.dataBase64 must be a base64 string');
  const clean = input.replace(/^data:[^,]*;base64,/, '').replace(/\s/g, '');
  ensure(clean.length <= Math.ceil(MAX_FILE_BYTES * 4 / 3) + 8, `File exceeds the ${MAX_FILE_BYTES} byte limit`, 413, 'FILE_TOO_LARGE');
  ensure(/^[A-Za-z0-9+/]*={0,2}$/.test(clean), 'Invalid base64 input');
  const result = Buffer.from(clean, 'base64');
  ensure(result.length <= MAX_FILE_BYTES, `File exceeds the ${MAX_FILE_BYTES} byte limit`, 413, 'FILE_TOO_LARGE');
  return result;
}

function inputBytes(input = {}) {
  if (!input || typeof input !== 'object') return Buffer.alloc(0);
  if (Buffer.isBuffer(input.bytes)) return input.bytes;
  if (input.dataBase64 !== undefined && input.dataBase64 !== '') return decodeBase64(input.dataBase64);
  if (input.base64 !== undefined && input.base64 !== '') return decodeBase64(input.base64);
  if (typeof input.text === 'string') return Buffer.from(input.text, 'utf8');
  if (typeof input.content === 'string') return Buffer.from(input.content, 'utf8');
  return Buffer.alloc(0);
}

function inputText(input = {}) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.text === 'string') return input.text;
  if (typeof input.content === 'string') return input.content;
  return textDecoder.decode(inputBytes(input));
}

function extension(name = '') {
  const p = String(name).split(/[?#]/)[0];
  const at = p.lastIndexOf('.');
  return at >= 0 ? p.slice(at + 1).toLowerCase() : '';
}

function detectSignature(buf) {
  if (!buf || buf.length < 2) return { type: 'unknown', mime: 'application/octet-stream', extension: '' };
  const starts = (...nums) => buf.length >= nums.length && nums.every((n, i) => buf[i] === n);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return { type: 'pdf', mime: 'application/pdf', extension: 'pdf' };
  if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x50, 0x4b, 0x07, 0x08)) return { type: 'zip', mime: 'application/zip', extension: 'zip' };
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { type: 'png', mime: 'image/png', extension: 'png' };
  if (starts(0xff, 0xd8, 0xff)) return { type: 'jpeg', mime: 'image/jpeg', extension: 'jpg' };
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('ascii'))) return { type: 'gif', mime: 'image/gif', extension: 'gif' };
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { type: 'webp', mime: 'image/webp', extension: 'webp' };
  if (buf.length >= 4 && (buf.subarray(0, 4).toString('ascii') === 'II*\0' || buf.subarray(0, 4).toString('ascii') === 'MM\0*')) return { type: 'tiff', mime: 'image/tiff', extension: 'tif' };
  if (starts(0x42, 0x4d)) return { type: 'bmp', mime: 'image/bmp', extension: 'bmp' };
  if (starts(0x1f, 0x8b)) return { type: 'gzip', mime: 'application/gzip', extension: 'gz' };
  if ((buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === 'ustar') || (buf.length >= 262 && buf.subarray(257, 262).toString('ascii') === 'ustar')) return { type: 'tar', mime: 'application/x-tar', extension: 'tar' };
  const sample = buf.subarray(0, Math.min(buf.length, 2048)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (sample.startsWith('{') || sample.startsWith('[')) return { type: 'json-or-text', mime: 'application/json', extension: 'json' };
  if (sample.startsWith('<?xml') || /^<[A-Za-z_:]/.test(sample)) return { type: 'xml-or-html', mime: 'application/xml', extension: 'xml' };
  if (/^From:\s|^Return-Path:\s/im.test(sample)) return { type: 'email', mime: 'message/rfc822', extension: 'eml' };
  if (sample.includes(',') && sample.includes('\n')) return { type: 'text-or-csv', mime: 'text/plain', extension: 'txt' };
  const printable = [...sample].filter(ch => ch === '\n' || ch === '\r' || ch === '\t' || ch.charCodeAt(0) >= 32).length;
  if (sample && printable / sample.length > 0.96) return { type: 'text', mime: 'text/plain', extension: 'txt' };
  return { type: 'text-or-binary', mime: 'application/octet-stream', extension: '' };
}

function getFileInfo(input, buf) {
  const filename = String(input?.filename || input?.fileName || 'input.bin');
  const sig = detectSignature(buf);
  const ext = extension(filename);
  const mimeByExt = {
    pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', xml: 'application/xml',
    md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', html: 'text/html', htm: 'text/html',
    epub: 'application/epub+zip', eml: 'message/rfc822', zip: 'application/zip', tar: 'application/x-tar',
    gz: 'application/gzip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff'
  };
  return {
    filename,
    extension: ext,
    detected: sig,
    declaredMime: input?.mimeType || input?.mime || mimeByExt[ext] || 'application/octet-stream',
    sizeBytes: buf.length
  };
}

function safeCodePoint(num, fallback) {
  return Number.isInteger(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : fallback;
}

function decodeEntities(s = '') {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => safeCodePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => safeCodePoint(parseInt(n, 16), m));
}

function stripHtml(html = '') {
  return decodeEntities(String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function loadZip(buf) {
  ensure(buf && buf.length > 0, 'ZIP archive input is empty');
  const { default: JSZip } = await import('jszip');
  try {
    const zip = await JSZip.loadAsync(buf, { checkCRC32: false, createFolders: false });
    const entries = Object.values(zip.files).filter(f => !f.dir);
    ensure(entries.length <= MAX_ARCHIVE_ENTRIES, 'Archive contains too many entries', 413, 'ARCHIVE_ENTRY_LIMIT');
    let declared = 0;
    for (const f of entries) {
      const normalized = f.name.replace(/\\/g, '/');
      ensure(!normalized.startsWith('/') && !normalized.split('/').includes('..'), 'Archive contains a path traversal entry', 400, 'UNSAFE_ARCHIVE_PATH');
      declared += Number(f._data?.uncompressedSize || 0);
      ensure(declared <= MAX_ARCHIVE_EXPANDED, 'Archive expanded size exceeds safety limit', 413, 'ARCHIVE_TOO_LARGE');
    }
    return zip;
  } catch (e) {
    if (e.status) throw e;
    const err = new Error(`Invalid or unsupported ZIP archive: ${e.message}`);
    err.status = 400;
    err.code = 'INVALID_ARCHIVE';
    throw err;
  }
}

async function zipText(zip, name) {
  const f = zip.file(name);
  if (!f) return '';
  const buf = await f.async('nodebuffer');
  ensure(buf.length <= MAX_ARCHIVE_EXPANDED, 'Archive entry exceeds expanded safety limit', 413, 'ARCHIVE_TOO_LARGE');
  return buf.toString('utf8');
}

function hasOoxmlToggle(raw, tag) {
  const re = new RegExp(`<w:${tag}(?:\\s+([^>]*))?\\/?\\s*>`, 'i');
  const m = raw.match(re);
  if (!m) return false;
  const attrs = m[1] || '';
  const val = attrs.match(/w:val="([^"]+)"/i)?.[1];
  if (val === undefined) return true;
  return val !== '0' && val.toLowerCase() !== 'false' && val.toLowerCase() !== 'none';
}

function wordParagraphs(xml) {
  const paras = [];
  for (const p of xml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    const runs = [...p[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => decodeEntities(m[1]));
    const text = runs.join('');
    if (text.trim()) paras.push(text);
  }
  return paras;
}

function wordTables(xml) {
  const tables = [];
  for (const table of xml.matchAll(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/g)) {
    const rows = [];
    for (const tr of table[0].matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g)) {
      const cells = [];
      for (const tc of tr[0].matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)) cells.push(wordParagraphs(tc[0]).join('\n'));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

async function readDocx(buf) {
  const zip = await loadZip(buf);
  const xml = await zipText(zip, 'word/document.xml');
  ensure(xml, 'DOCX does not contain word/document.xml');
  const paragraphs = wordParagraphs(xml);
  const paragraphDetails = [...xml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)].map((match, index) => {
    const block = match[0];
    const text = [...block.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => decodeEntities(m[1])).join('');
    const styleId = block.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/)?.[1] || null;
    const runs = [...block.matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g)].map(run => {
      const raw = run[1];
      const value = [...raw.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => decodeEntities(m[1])).join('');
      if (!value) return null;
      return {
        text: value,
        bold: hasOoxmlToggle(raw, 'b'),
        italic: hasOoxmlToggle(raw, 'i'),
        underline: hasOoxmlToggle(raw, 'u'),
        strike: hasOoxmlToggle(raw, 'strike'),
        color: raw.match(/<w:color\b[^>]*w:val="([^"]+)"/)?.[1] || null
      };
    }).filter(Boolean);
    return {
      index,
      text,
      styleId,
      semanticType: /^Heading[1-6]$/i.test(styleId || '') ? 'heading' : /^Title$/i.test(styleId || '') ? 'title' : text.trim() ? 'paragraph' : 'blank',
      runs
    };
  });
  const tables = wordTables(xml);
  const headers = [];
  const footers = [];
  const headerFiles = Object.keys(zip.files)
    .filter(f => /^word\/header\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  const footerFiles = Object.keys(zip.files)
    .filter(f => /^word\/footer\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  for (const file of headerFiles) headers.push(...wordParagraphs(await zipText(zip, file)));
  for (const file of footerFiles) footers.push(...wordParagraphs(await zipText(zip, file)));

  const core = await zipText(zip, 'docProps/core.xml');
  const metadata = {};
  for (const key of ['title', 'subject', 'creator', 'keywords', 'description', 'lastModifiedBy', 'created', 'modified']) {
    const pattern = new RegExp('<(?:[\\w.-]+:)?' + key + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + key + '\\s*>', 'i');
    const value = core?.match(pattern)?.[1];
    metadata[key] = value ? decodeEntities(value) : null;
  }
  const documentText = [...headers, ...paragraphs, ...footers].join('\n');
  return {
    paragraphs,
    paragraphDetails,
    tables,
    headers,
    footers,
    metadata,
    text: documentText,
    wordCount: documentText.split(/\s+/).filter(Boolean).length
  };
}

function columnIndex(cellRef) {
  const letters = String(cellRef).match(/^[A-Z]+/i)?.[0]?.toUpperCase() || 'A';
  let n = 0;
  for (const c of letters) n = n * 26 + c.charCodeAt(0) - 64;
  return Math.max(0, n - 1);
}

async function readXlsx(buf) {
  const zip = await loadZip(buf);
  const workbook = await zipText(zip, 'xl/workbook.xml');
  ensure(workbook, 'XLSX does not contain xl/workbook.xml');
  const rels = await zipText(zip, 'xl/_rels/workbook.xml.rels');
  const relMap = {};
  for (const m of rels.matchAll(/<Relationship\b([^>]+)\/?\s*>/g)) {
    const id = m[1].match(/Id="([^"]+)"/)?.[1];
    const target = m[1].match(/Target="([^"]+)"/)?.[1];
    if (id && target) {
      const cleaned = target.replace(/^\/+/, '').replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '');
      relMap[id] = cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`;
    }
  }
  const shared = [];
  const sharedXml = await zipText(zip, 'xl/sharedStrings.xml');
  if (sharedXml) {
    for (const si of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      shared.push([...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => decodeEntities(x[1])).join(''));
    }
  }
  const sheetMeta = [...workbook.matchAll(/<sheet\b([^>]*)\/?\s*>/g)].map(m => ({
    name: m[1].match(/name="([^"]*)"/)?.[1] || 'Sheet',
    relId: m[1].match(/r:id="([^"]+)"/)?.[1]
  }));
  const sheets = [];
  for (let si = 0; si < sheetMeta.length; si++) {
    const sheetPath = relMap[sheetMeta[si].relId] || `xl/worksheets/sheet${si + 1}.xml`;
    const xml = await zipText(zip, sheetPath);
    if (!xml) continue;
    const rows = [];
    const cellDetails = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cm of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const ref = cm[1].match(/r="([^"]+)"/)?.[1] || `A${rows.length + 1}`;
        const type = cm[1].match(/t="([^"]+)"/)?.[1] || 'n';
        const v = cm[2].match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let value;
        if (type === 's') value = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') value = [...cm[2].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => decodeEntities(x[1])).join('');
        else if (type === 'b') value = v === '1';
        else if (type === 'str') value = decodeEntities(v || '');
        else if (v !== undefined && v.trim() !== '') value = Number.isFinite(Number(v)) ? Number(v) : v;
        else value = '';
        const formula = cm[2].match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/)?.[1] || null;
        const colIdx = columnIndex(ref);
        while (cells.length < colIdx) cells.push(null);
        cells[colIdx] = value;
        cellDetails.push({ reference: ref, type, value, formula: formula ? decodeEntities(formula) : null });
      }
      rows.push(cells);
    }
    const mergedCells = [...xml.matchAll(/<mergeCell\b[^>]*ref="([^"]+)"/g)].map(m => m[1]);
    sheets.push({ name: decodeEntities(sheetMeta[si].name), rows, cells: cellDetails, mergedCells });
  }
  return {
    sheets,
    sheetCount: sheets.length,
    rowCount: sheets.reduce((n, s) => n + s.rows.length, 0),
    date1904: /date1904="1"/i.test(workbook)
  };
}

async function readPptx(buf) {
  const zip = await loadZip(buf);
  const names = Object.keys(zip.files)
    .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)/)[1]) - Number(b.match(/slide(\d+)/)[1]));
  ensure(names.length > 0, 'PPTX does not contain slides');
  const slides = [];
  for (const name of names) {
    const xml = await zipText(zip, name);
    const text = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map(m => decodeEntities(m[1]));
    const tables = [];
    for (const tm of xml.matchAll(/<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g)) {
      const rows = [];
      for (const tr of tm[1].matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
        const cells = [];
        for (const tc of tr[1].matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)) {
          cells.push([...tc[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map(x => decodeEntities(x[1])).join(''));
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) tables.push(rows);
    }
    slides.push({ slide: slides.length + 1, text, tables });
  }
  return { slides, slideCount: slides.length, text: slides.map(s => s.text.join('\n')).join('\n\n') };
}

function parseCsv(text, delimiter) {
  ensure(typeof text === 'string', 'CSV input must be text');
  const cleanText = text.replace(/^\uFEFF/, '');
  const normalizedDelimiter = delimiter === '\\t' ? '\t' : delimiter;
  if (normalizedDelimiter !== undefined && normalizedDelimiter !== null && normalizedDelimiter !== '') {
    ensure(typeof normalizedDelimiter === 'string' && normalizedDelimiter.length === 1, 'CSV delimiter must be a single character');
  }
  const sample = cleanText.slice(0, 8192);
  const candidates = normalizedDelimiter ? [normalizedDelimiter] : [',', '\t', ';', '|'];
  const sep = normalizedDelimiter || candidates.reduce(
    (best, candidate) => sample.split(candidate).length > sample.split(best).length ? candidate : best,
    ','
  );
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (quoted) {
      if (ch === '"' && cleanText[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field.length === 0) quoted = true;
    else if (ch === sep) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && cleanText[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.length)) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(v => v.length)) rows.push(row);
  ensure(!quoted, 'CSV contains an unterminated quoted field');
  let columnCount = 0;
  for (const r of rows) if (r.length > columnCount) columnCount = r.length;
  return { delimiter: sep, rows, rowCount: rows.length, columnCount };
}

function decodeQuotedPrintable(s) {
  const unfolded = String(s).replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else for (const b of Buffer.from(unfolded[i], 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseEml(raw) {
  const source = String(raw ?? '');
  const split = source.search(/\r?\n\r?\n/);
  const headerText = split < 0 ? source : source.slice(0, split);
  let body = split < 0 ? '' : source.slice(split).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  let current = '';
  for (const line of headerText.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) headers[current] += ` ${line.trim()}`;
    else {
      const m = line.match(/^([^:]+):\s*(.*)$/);
      if (m) { current = m[1].toLowerCase(); headers[current] = m[2]; }
    }
  }
  const ctype = headers['content-type'] || 'text/plain';
  const boundary = ctype.match(/boundary="?([^";\s]+)"?/i)?.[1];
  const parts = [];
  if (boundary) {
    const chunks = body.split(`--${boundary}`).slice(1).filter(x => !x.trim().startsWith('--'));
    for (const chunk of chunks) {
      const s = chunk.search(/\r?\n\r?\n/);
      if (s < 0) continue;
      const ph = {};
      for (const line of chunk.slice(0, s).split(/\r?\n/)) {
        const m = line.match(/^([^:]+):\s*(.*)$/);
        if (m) ph[m[1].toLowerCase()] = m[2];
      }
      const partType = ph['content-type'] || 'text/plain';
      const filename = ph['content-disposition']?.match(/filename="?([^";]+)"?/i)?.[1]
        || partType.match(/name="?([^";]+)"?/i)?.[1]
        || null;
      let content = chunk.slice(s).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '');
      const enc = (ph['content-transfer-encoding'] || '').trim().toLowerCase();
      const isTextPart = /^text\//i.test(partType);
      if (enc === 'base64') {
        const decodedBuf = Buffer.from(content.replace(/\s/g, ''), 'base64');
        parts.push(isTextPart
          ? { contentType: partType, filename, text: decodedBuf.toString('utf8') }
          : { contentType: partType, filename, sizeBytes: decodedBuf.length, binaryOmitted: true });
      } else {
        if (enc === 'quoted-printable') content = decodeQuotedPrintable(content);
        parts.push({ contentType: partType, filename, text: content });
      }
    }
  } else {
    const enc = (headers['content-transfer-encoding'] || '').trim().toLowerCase();
    if (enc === 'base64') body = Buffer.from(body.replace(/\s/g, ''), 'base64').toString('utf8');
    else if (enc === 'quoted-printable') body = decodeQuotedPrintable(body);
    parts.push({ contentType: ctype, filename: null, text: body });
  }
  const text = parts.filter(p => /^text\/plain/i.test(p.contentType) && typeof p.text === 'string').map(p => p.text).join('\n');
  const html = parts.filter(p => /^text\/html/i.test(p.contentType) && typeof p.text === 'string').map(p => p.text).join('\n');
  return {
    headers,
    parts,
    text: text || stripHtml(html),
    html,
    attachments: parts.filter(p => p.filename).map(p => ({
      filename: p.filename,
      contentType: p.contentType,
      ...(p.sizeBytes !== undefined ? { sizeBytes: p.sizeBytes } : {})
    }))
  };
}

function imageMetadata(buf) {
  const sig = detectSignature(buf);
  let width = null, height = null, frames = null, orientation = null;
  try {
    if (sig.type === 'png' && buf.length >= 24) {
      width = buf.readUInt32BE(16);
      height = buf.readUInt32BE(20);
    } else if (sig.type === 'gif' && buf.length >= 10) {
      width = buf.readUInt16LE(6);
      height = buf.readUInt16LE(8);
      frames = [...buf.toString('binary').matchAll(/\x00\x21\xF9\x04/g)].length || 1;
    } else if (sig.type === 'bmp' && buf.length >= 26) {
      width = Math.abs(buf.readInt32LE(18));
      height = Math.abs(buf.readInt32LE(22));
    } else if (sig.type === 'webp' && buf.length >= 30) {
      const kind = buf.subarray(12, 16).toString('ascii');
      if (kind === 'VP8X') {
        width = 1 + buf.readUIntLE(24, 3);
        height = 1 + buf.readUIntLE(27, 3);
      } else if (kind === 'VP8 ') {
        width = buf.readUInt16LE(26) & 0x3fff;
        height = buf.readUInt16LE(28) & 0x3fff;
      } else if (kind === 'VP8L') {
        const b1 = buf[21], b2 = buf[22], b3 = buf[23], b4 = buf[24];
        width = 1 + (((b2 & 0x3f) << 8) | b1);
        height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
      }
    } else if (sig.type === 'jpeg') {
      let i = 2;
      while (i + 1 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        while (i + 1 < buf.length && buf[i + 1] === 0xff) i++;
        if (i + 1 >= buf.length) break;
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        if (i + 4 > buf.length) break;
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          if (i + 9 <= buf.length) {
            height = buf.readUInt16BE(i + 5);
            width = buf.readUInt16BE(i + 7);
          }
          break;
        }
        i += 2 + len;
      }
    } else if (sig.type === 'tiff' && buf.length >= 8) {
      const little = buf.toString('ascii', 0, 2) === 'II';
      const u16 = o => little ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
      const u32 = o => little ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
      const ifd = u32(4);
      if (ifd + 2 <= buf.length) {
        const count = Math.min(u16(ifd), 512);
        for (let n = 0; n < count; n++) {
          const off = ifd + 2 + n * 12;
          if (off + 12 > buf.length) break;
          const tag = u16(off);
          const type = u16(off + 2);
          const val = u32(off + 8);
          if (tag === 256) width = type === 3 ? u16(off + 8) : val;
          if (tag === 257) height = type === 3 ? u16(off + 8) : val;
          if (tag === 274) orientation = type === 3 ? u16(off + 8) : val;
        }
      }
    }
  } catch { /* malformed metadata is reported as unknown dimensions */ }
  return {
    format: sig.type,
    mime: sig.mime,
    width,
    height,
    frames,
    orientation,
    sizeBytes: buf.length,
    aspectRatio: width && height ? Number((width / height).toFixed(5)) : null
  };
}

function normalizeText(s, opts = {}) {
  let out = String(s ?? '').normalize(opts.form === 'NFC' ? 'NFC' : 'NFKC');
  if (opts.removeZeroWidth !== false) out = out.replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (opts.normalizeNewlines !== false) out = out.replace(/\r\n?/g, '\n');
  if (opts.collapseWhitespace !== false) out = out.replace(/[\t \f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  if (opts.trim !== false) out = out.trim();
  return out;
}

function chunkText(text, opts = {}) {
  const source = String(text ?? '');
  const defaultMaxChars = numOption(opts.maxTokens, 1000, 25, 5000, true) * 4;
  const maxChars = numOption(opts.maxChars, defaultMaxChars, 100, 20000, true);
  const overlap = numOption(opts.overlapChars, Math.floor(maxChars * 0.08), 0, Math.floor(maxChars / 2), true);
  const chunks = [];
  let start = 0;
  while (start < source.length) {
    let end = Math.min(source.length, start + maxChars);
    if (end < source.length) {
      const minEnd = start + Math.floor(maxChars * 0.65);
      const candidates = ['\n\n', '\n', '. ', ' '];
      for (const sep of candidates) {
        const cut = source.lastIndexOf(sep, end);
        if (cut > minEnd) { end = cut + sep.length; break; }
      }
    }
    const value = source.slice(start, end);
    chunks.push({ index: chunks.length, start, end, text: value, estimatedTokens: Math.ceil(value.length / 4) });
    if (end >= source.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return {
    chunks,
    chunkCount: chunks.length,
    totalCharacters: source.length,
    estimatedTokens: Math.ceil(source.length / 4),
    maxChars,
    overlapChars: overlap
  };
}

async function loadPdfRuntime() {
  if (!pdfRuntimePromise) {
    pdfRuntimePromise = (async () => {
      // Keep the canvas import first: PDF.js may inspect these globals while
      // its module is being initialised in Node.
      const canvasModule = await import('@napi-rs/canvas');

      // PDF.js needs these browser geometry primitives when it runs in Node.
      globalThis.DOMMatrix ??= canvasModule.DOMMatrix;
      globalThis.ImageData ??= canvasModule.ImageData;
      globalThis.Path2D ??= canvasModule.Path2D;

      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

      // Resolve the worker from the exact installed pdfjs-dist version. Vercel's
      // file tracer cannot infer this runtime import, so vercel.json explicitly
      // includes this file in the function bundle.
      const workerUrl = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      try {
        await fs.access(new URL(workerUrl));
      } catch {
        const error = new Error('The PDF.js worker is missing from this deployment bundle. Reinstall dependencies and redeploy with the PDF worker included.');
        error.code = 'PDF_WORKER_UNAVAILABLE';
        error.status = 503;
        throw error;
      }
      // Import once here as a preflight. PDF.js reuses the module cache when it
      // initialises its fake worker, so missing/transitively broken worker code
      // fails during runtime setup rather than halfway through document work.
      // Keep this dependency specifier literal so Vercel's Node File Trace
      // can package the worker module rather than discovering it only at runtime.
      await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

      return pdfjs;
    })().catch(error => {
      // Allow a later invocation to retry if a transient module load failed.
      pdfRuntimePromise = undefined;
      throw error;
    });
  }
  return pdfRuntimePromise;
}

async function pdfDocument(buf) {
  let task;
  try {
    const pdfjs = await loadPdfRuntime();
    task = pdfjs.getDocument({
      data: new Uint8Array(buf),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
      useWorkerFetch: false,
      verbosity: 0
    });
    return await task.promise;
  } catch (e) {
    await task?.destroy?.().catch(() => {});
    if (e?.code === 'PDF_WORKER_UNAVAILABLE') throw e;

    const message = String(e?.message || 'Unknown PDF error');
    const missingRuntime = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|dlopen|\bworker\b/i.test(message);
    const err = new Error(missingRuntime
      ? 'PDF processing could not load a required runtime dependency. Check that pdfjs-dist, its legacy worker, and @napi-rs/canvas are installed and included in the deployment.'
      : `PDF could not be opened: ${message}`);
    err.status = missingRuntime ? 503 : 400;
    err.code = missingRuntime ? 'PDF_RUNTIME_UNAVAILABLE' : 'PDF_PARSE_FAILED';
    throw err;
  }
}

async function readPdf(buf, opts = {}) {
  const doc = await pdfDocument(buf);
  try {
    const maxPages = numOption(opts.maxPages, 300, 1, 500, true);
    ensure(doc.numPages <= maxPages, `PDF contains ${doc.numPages} pages; configured maximum is ${maxPages}`, 413, 'PAGE_LIMIT');
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent({ includeMarkedContent: true });
        const items = content.items
          .filter(x => typeof x.str === 'string' && x.str.length)
          .map(x => ({
            text: x.str,
            x: Number(x.transform?.[4] || 0),
            y: Number(x.transform?.[5] || 0),
            width: Number(x.width || 0),
            height: Number(x.height || 0)
          }));
        const ordered = [...items].sort((a, b) => Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x - b.x);
        const lines = [];
        for (const item of ordered) {
          let line = lines.findLast?.(candidate => Math.abs(candidate.y - item.y) <= 2.5);
          if (!line) { line = { y: item.y, parts: [] }; lines.push(line); }
          line.parts.push(item);
        }
        const text = lines
          .sort((a, b) => b.y - a.y)
          .map(line => line.parts.sort((a, b) => a.x - b.x).map(item => item.text).join(' '))
          .join('\n')
          .trim();
        pages.push({
          page: n,
          width: page.view[2] - page.view[0],
          height: page.view[3] - page.view[1],
          text,
          itemCount: items.length,
          items: opts.includePositions ? items : undefined
        });
      } finally {
        page.cleanup();
      }
    }
    let metadata = {};
    try {
      const meta = await doc.getMetadata();
      metadata = meta?.info || {};
    } catch { /* document metadata is optional */ }
    return { pageCount: pages.length, pages, text: pages.map(p => p.text).join('\n\n'), metadata };
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

async function renderPdfPage(buf, opts = {}) {
  const pageNumber = numOption(opts.page ?? opts.pageNumber, 1, 1, 10000, true);
  const scale = numOption(opts.scale, 1.5, 0.5, 3, false);
  const doc = await pdfDocument(buf);
  try {
    ensure(pageNumber <= doc.numPages, `Page ${pageNumber} does not exist; document has ${doc.numPages} pages`);
    const page = await doc.getPage(pageNumber);
    try {
      let canvasModule;
      try {
        canvasModule = await import('@napi-rs/canvas');
      } catch (error) {
        const wrapped = new Error(`PDF renderer could not load its native canvas runtime: ${safeRuntimeMessage(error)}`);
        wrapped.status = 503;
        wrapped.code = 'PDF_CANVAS_UNAVAILABLE';
        throw wrapped;
      }
      const { createCanvas } = canvasModule;
      ensure(typeof createCanvas === 'function', 'The native canvas runtime is missing createCanvas()', 503, 'PDF_CANVAS_UNAVAILABLE');
      const viewport = page.getViewport({ scale });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      ensure(width > 0 && height > 0, 'PDF page has invalid dimensions');
      ensure(width * height <= 24_000_000, 'Rendered page exceeds the pixel safety limit', 413, 'RENDER_TOO_LARGE');
      const canvas = createCanvas(width, height);
      const context = canvas.getContext('2d');
      ensure(context, 'The native canvas runtime could not create a 2D rendering context', 503, 'PDF_CANVAS_UNAVAILABLE');
      await page.render({ canvasContext: context, viewport, canvas }).promise;
      const image = canvas.toBuffer('image/png');
      ensure(
        image.length <= 2_700_000,
        'Rendered PNG is too large for a serverless JSON response. Retry with a lower scale.',
        413,
        'RENDER_OUTPUT_TOO_LARGE'
      );
      return { page: pageNumber, width, height, mimeType: 'image/png', dataBase64: image.toString('base64'), sizeBytes: image.length };
    } finally {
      await page.cleanup();
    }
  } catch (error) {
    if (error?.status || error?.code) throw error;
    const wrapped = new Error(`PDF page rendering failed: ${safeRuntimeMessage(error)}`);
    wrapped.status = 422;
    wrapped.code = 'PDF_RENDER_FAILED';
    throw wrapped;
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

function safeRuntimeMessage(error) {
  let message = String(error?.message || error || 'Unknown runtime error').slice(0, 500);
  message = message
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,;"']+/gi, '$1[redacted]');
  return message;
}

async function runOcr(buf, opts = {}) {
  ensure(buf && buf.length > 0, 'OCR requires an image or PDF file');
  const detected = detectSignature(buf);
  let imageBytes = buf;
  if (detected.type === 'pdf') {
    const rendered = await renderPdfPage(buf, {
      page: numOption(opts.page ?? opts.pageNumber, 1, 1, 10000, true),
      scale: numOption(opts.scale, 1.5, 0.5, 3, false)
    });
    imageBytes = Buffer.from(rendered.dataBase64, 'base64');
  }
  const imageType = detectSignature(imageBytes).type;
  ensure(
    ['png', 'jpeg', 'gif', 'webp', 'bmp', 'tiff'].includes(imageType),
    `OCR accepts PNG, JPEG, TIFF, BMP, GIF, WebP or a PDF page; received ${detected.type || 'unknown'} input`,
    415,
    'OCR_UNSUPPORTED_FILE'
  );

  const cachePath = '/tmp/arix-doc-tess';
  await fs.mkdir(cachePath, { recursive: true }).catch(() => {});
  const lang = String(opts.language || 'eng').replace(/[^a-z_+]/gi, '').slice(0, 30) || 'eng';
  let worker;
  try {
    const { createWorker } = await import('tesseract.js');
    worker = await createWorker(lang, 1, {
      langPath: process.env.TESSERACT_LANG_PATH || 'https://tessdata.projectnaptha.com/4.0.0',
      cachePath,
      gzip: true,
      logger: () => {}
    });
    const result = await worker.recognize(imageBytes);
    return {
      text: result.data.text,
      confidence: result.data.confidence,
      language: lang,
      words: result.data.words?.length || 0,
      lines: result.data.lines?.length || 0
    };
  } catch (error) {
    if (error?.status || error?.code) throw error;
    const message = safeRuntimeMessage(error);
    const languageUnavailable = /fetch|network|download|traineddata|language data|http\s*(?:4|5)\d\d/i.test(message);
    const wrapped = new Error(languageUnavailable
      ? `OCR could not load the requested language data (${lang}). Check outbound access to the configured Tesseract language-data URL: ${message}`
      : `OCR processing failed: ${message}`);
    wrapped.status = 503;
    wrapped.code = languageUnavailable ? 'OCR_LANGUAGE_DATA_UNAVAILABLE' : 'OCR_RUNTIME_FAILED';
    throw wrapped;
  } finally {
    await worker?.terminate?.().catch(() => {});
  }
}

function extractPdfTablesFromPages(pages) {
  const tables = [];
  for (const page of pages) {
    const items = page.items || [];
    const ordered = [...items].sort((a, b) => Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x - b.x);
    const lines = [];
    for (const item of ordered) {
      let line = lines.findLast?.(candidate => Math.abs(candidate.y - item.y) <= 2.5);
      if (!line) { line = { y: item.y, items: [] }; lines.push(line); }
      line.items.push(item);
    }
    const rows = [];
    for (const line of lines) {
      const rowItems = line.items.sort((a, b) => a.x - b.x);
      const cells = [];
      let current = '', lastEnd = null;
      for (const item of rowItems) {
        const gap = lastEnd === null ? 0 : item.x - lastEnd;
        if (gap > Math.max(18, page.width * 0.025) && current.trim()) { cells.push(current.trim()); current = ''; }
        current += `${current ? ' ' : ''}${item.text}`;
        lastEnd = item.x + item.width;
      }
      if (current.trim()) cells.push(current.trim());
      if (cells.length >= 2) rows.push(cells);
    }
    let group = [];
    const flush = () => {
      const maxCols = group.reduce((m, r) => Math.max(m, r.length), 0);
      if (group.length >= 2 && maxCols >= 2) tables.push({ page: page.page, rows: group });
      group = [];
    };
    for (const row of rows) {
      if (group.length && Math.abs(group[group.length - 1].length - row.length) > 1) flush();
      group.push(row);
    }
    flush();
  }
  return tables;
}

async function tableExtractor(buf, input, opts) {
  const ext = extension(input.filename || input.fileName || '');
  const detected = await detectFileType(buf);
  if (ext === 'csv' || ext === 'tsv') {
    return { tables: [parseCsv(textDecoder.decode(buf), ext === 'tsv' ? '\t' : opts.delimiter)] };
  }
  if (ext === 'xlsx' || detected.type === 'xlsx') {
    const x = await readXlsx(buf);
    return { tables: x.sheets.map(s => ({ name: s.name, rows: s.rows })) };
  }
  if (ext === 'docx' || detected.type === 'docx') {
    return { tables: (await readDocx(buf)).tables.map((rows, i) => ({ name: `Table ${i + 1}`, rows })) };
  }
  if (ext === 'pptx' || detected.type === 'pptx') {
    return { tables: (await readPptx(buf)).slides.flatMap((s, i) => s.tables.map((rows, n) => ({ name: `Slide ${i + 1} / Table ${n + 1}`, rows }))) };
  }
  if (detected.type === 'pdf') {
    const pdf = await readPdf(buf, { ...opts, includePositions: true });
    return {
      tables: extractPdfTablesFromPages(pdf.pages),
      method: 'position-based text layout heuristic; scan-only tables require OCR first'
    };
  }
  const text = textDecoder.decode(buf);
  const htmlTables = [...text.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
    .map(m => [...m[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(r => [...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => stripHtml(c[1])))
      .filter(r => r.length > 0))
    .filter(t => t.length > 0);
  return { tables: htmlTables.map((rows, i) => ({ name: `Table ${i + 1}`, rows })) };
}

function markdownStructure(text) {
  const source = String(text ?? '');
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const headings = [], links = [], codeBlocks = [], lists = [], blockquotes = [];
  let code = null;
  let fenceChar = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(```+|~~~+)(.*)$/);
    if (fence) {
      const char = fence[1][0];
      if (!code) {
        fenceChar = char;
        code = { language: fence[2].trim(), startLine: i + 1, content: [] };
        continue;
      }
      if (char === fenceChar && fence[2].trim() === '') {
        code.endLine = i + 1;
        codeBlocks.push(code);
        code = null;
        fenceChar = '';
        continue;
      }
    }
    if (code) { code.content.push(line); continue; }
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) headings.push({ level: h[1].length, text: h[2], line: i + 1 });
    const li = line.match(/^\s*((?:[-*+]\s+)|(?:\d+[.)]\s+))(.*)$/);
    if (li) lists.push({ marker: li[1].trim(), text: li[2], line: i + 1 });
    if (/^\s*>/.test(line)) blockquotes.push({ text: line.replace(/^\s*>\s?/, ''), line: i + 1 });
    for (const m of line.matchAll(/!?\[([^\]]+)\]\(([^)]+)\)/g)) {
      links.push({ label: m[1], url: m[2], line: i + 1, image: m[0].startsWith('!') });
    }
  }
  if (code) codeBlocks.push(code);
  return {
    headings,
    links,
    codeBlocks,
    lists,
    blockquotes,
    lineCount: lines.length,
    wordCount: source.split(/\s+/).filter(Boolean).length
  };
}

function safeDecodeUriComponent(str) {
  try { return decodeURIComponent(str); } catch { return str; }
}

async function readEpub(buf) {
  const zip = await loadZip(buf);
  const container = await zipText(zip, 'META-INF/container.xml');
  const opfPath = container.match(/full-path="([^"]+)"/)?.[1];
  ensure(opfPath, 'EPUB container.xml is missing its package path');
  const opf = await zipText(zip, opfPath);
  ensure(opf, 'EPUB package document was not found');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const manifest = {};
  for (const m of opf.matchAll(/<item\b([^>]+)\/?\s*>/g)) {
    const id = m[1].match(/id="([^"]+)"/)?.[1];
    const rawHref = m[1].match(/href="([^"]+)"/)?.[1];
    const media = m[1].match(/media-type="([^"]+)"/)?.[1];
    if (id && rawHref && !/^https?:/i.test(rawHref)) {
      const cleanHref = safeDecodeUriComponent(rawHref.split('#')[0]);
      const normalized = path.posix.normalize(`${base}${cleanHref}`).replace(/^\/+/, '');
      if (!normalized.startsWith('..')) {
        manifest[id] = { path: normalized, media };
      }
    }
  }
  const items = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map(m => manifest[m[1]]).filter(Boolean);
  const chapters = [];
  for (const item of items) {
    if (!/xhtml|html/i.test(item.media || item.path)) continue;
    const html = await zipText(zip, item.path);
    if (html) chapters.push({ file: item.path, text: stripHtml(html) });
  }
  return { chapterCount: chapters.length, chapters, text: chapters.map(c => c.text).join('\n\n') };
}

function extractTar(buf) {
  const files = [];
  let offset = 0, expanded = 0, responseBudget = MAX_ARCHIVE_RESPONSE;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const entryPath = prefix ? `${prefix}/${name}` : name;
    const sizeOct = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOct || '0', 8) || 0;
    const type = header[156];
    ensure(!entryPath.startsWith('/') && !entryPath.split('/').includes('..'), 'Archive contains a path traversal entry', 400, 'UNSAFE_ARCHIVE_PATH');
    ensure(size >= 0 && size <= MAX_ARCHIVE_EXPANDED, 'Archive entry exceeds extraction limit', 413, 'ARCHIVE_TOO_LARGE');
    const dataStart = offset + 512;
    ensure(dataStart + size <= buf.length, 'TAR archive is truncated or corrupt', 400, 'INVALID_ARCHIVE');
    const data = buf.subarray(dataStart, dataStart + size);
    if (type === 0 || type === 48) {
      expanded += size;
      ensure(expanded <= MAX_ARCHIVE_EXPANDED, 'Expanded archive exceeds safety limit', 413, 'ARCHIVE_TOO_LARGE');
      const canReturn = Math.ceil(data.length * 4 / 3) <= responseBudget;
      files.push({ path: entryPath, sizeBytes: size, ...(canReturn ? { dataBase64: data.toString('base64') } : { contentOmitted: true }) });
      if (canReturn) responseBudget -= Math.ceil(data.length * 4 / 3);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
    ensure(files.length <= MAX_ARCHIVE_ENTRIES, 'Archive contains too many files', 413, 'ARCHIVE_ENTRY_LIMIT');
  }
  return { files, contentIncludedBytes: MAX_ARCHIVE_RESPONSE - responseBudget, hasOmittedContent: files.some(f => f.contentOmitted) };
}

async function extractArchive(buf, filename) {
  ensure(buf && buf.length > 0, 'Archive input is empty');
  let working = buf;
  let wasGzipped = false;
  if (extension(filename) === 'gz' || detectSignature(buf).mime === 'application/gzip') {
    wasGzipped = true;
    try {
      working = zlib.gunzipSync(buf, { maxOutputLength: MAX_ARCHIVE_EXPANDED });
    } catch (e) {
      const err = new Error(`GZIP decompression failed: ${e.message}`);
      err.status = 400;
      err.code = 'GZIP_FAILED';
      throw err;
    }
  }
  const workingSig = detectSignature(working);
  if (workingSig.type === 'tar' || /\.tar(?:\.gz)?$/i.test(String(filename || '')) || extension(filename) === 'tgz') {
    const extracted = extractTar(working);
    return {
      ...extracted,
      format: wasGzipped ? 'tar.gz' : 'tar',
      totalFiles: extracted.files.length,
      note: extracted.hasOmittedContent ? 'Some file contents were omitted to keep the API response within serverless response limits.' : undefined
    };
  }
  if (wasGzipped && workingSig.type !== 'zip') {
    const innerName = String(filename || 'output').replace(/\.gz$/i, '') || 'decompressed.bin';
    const canReturn = Math.ceil(working.length * 4 / 3) <= MAX_ARCHIVE_RESPONSE;
    return {
      files: [{ path: innerName, sizeBytes: working.length, ...(canReturn ? { dataBase64: working.toString('base64') } : { contentOmitted: true }) }],
      format: 'gzip',
      totalFiles: 1,
      expandedBytes: working.length,
      contentIncludedBytes: canReturn ? Math.ceil(working.length * 4 / 3) : 0,
      note: !canReturn ? 'Decompressed content was omitted to keep the API response within serverless response limits.' : undefined
    };
  }
  const zip = await loadZip(working);
  const files = [];
  let total = 0, responseBudget = MAX_ARCHIVE_RESPONSE;
  const entries = Object.values(zip.files).filter(f => !f.dir);
  ensure(entries.length <= MAX_ARCHIVE_ENTRIES, 'Archive contains too many files', 413, 'ARCHIVE_ENTRY_LIMIT');
  for (const f of entries) {
    const entryPath = f.name.replace(/\\/g, '/');
    ensure(!entryPath.startsWith('/') && !entryPath.split('/').includes('..'), 'Archive contains a path traversal entry', 400, 'UNSAFE_ARCHIVE_PATH');
    const data = await f.async('nodebuffer');
    total += data.length;
    ensure(total <= MAX_ARCHIVE_EXPANDED, 'Expanded archive exceeds safety limit', 413, 'ARCHIVE_TOO_LARGE');
    const canReturn = Math.ceil(data.length * 4 / 3) <= responseBudget;
    files.push({ path: entryPath, sizeBytes: data.length, ...(canReturn ? { dataBase64: data.toString('base64') } : { contentOmitted: true }) });
    if (canReturn) responseBudget -= Math.ceil(data.length * 4 / 3);
  }
  return {
    files,
    format: 'zip',
    totalFiles: files.length,
    expandedBytes: total,
    contentIncludedBytes: MAX_ARCHIVE_RESPONSE - responseBudget,
    note: files.some(file => file.contentOmitted) ? 'Some file contents were omitted to keep the API response within serverless response limits.' : undefined
  };
}

async function readXml(text) {
  const source = String(text ?? '');
  ensure(source.trim().length > 0, 'XML input is empty');
  ensure(!/<!DOCTYPE/i.test(source), 'DOCTYPE declarations are disabled for safe XML parsing');
  ensure(!/<!ENTITY/i.test(source), 'ENTITY declarations are disabled for safe XML parsing');
  const { XMLParser, XMLValidator } = await import('fast-xml-parser');
  const validation = XMLValidator.validate(source, { allowBooleanAttributes: true });
  ensure(validation === true, `Invalid XML: ${validation.err?.msg || 'validation failed'}`);
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseTagValue: false,
    trimValues: false,
    processEntities: true,
    allowBooleanAttributes: true
  });
  return { valid: true, data: parser.parse(source) };
}

async function detectFileType(buf) {
  const signature = detectSignature(buf);
  if (signature.type !== 'zip') return signature;
  try {
    const zip = await loadZip(buf);
    const names = new Set(Object.keys(zip.files));
    if (names.has('word/document.xml')) return { type: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx', container: 'zip' };
    if (names.has('xl/workbook.xml')) return { type: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx', container: 'zip' };
    if (names.has('ppt/presentation.xml')) return { type: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', extension: 'pptx', container: 'zip' };
    if (names.has('META-INF/container.xml')) return { type: 'epub', mime: 'application/epub+zip', extension: 'epub', container: 'zip' };
  } catch { /* retain generic ZIP signature for corrupt/unsupported archives */ }
  return signature;
}

async function executeTool(tool, input = {}, options = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeOptions = options && typeof options === 'object' ? options : {};
  const buf = inputBytes(safeInput);
  const name = String(safeInput.filename || safeInput.fileName || 'input.bin');
  ensure(buf.length <= MAX_FILE_BYTES, `File exceeds the ${MAX_FILE_BYTES} byte limit`, 413, 'FILE_TOO_LARGE');
  const meta = getFileInfo(safeInput, buf);

  switch (tool) {
    case 'file-type-detector': {
      const detected = await detectFileType(buf);
      return {
        ...meta,
        detected,
        confidence: detected.type === 'unknown' ? 'low' : detected.container ? 'container-and-signature' : 'signature'
      };
    }
    case 'file-signature-validator': {
      const expected = {
        pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', epub: 'epub', zip: 'zip',
        png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp', bmp: 'bmp',
        tif: 'tiff', tiff: 'tiff', tar: 'tar', gz: 'gzip'
      }[meta.extension];
      const actual = await detectFileType(buf);
      const valid = !expected || expected === actual.type || (expected === 'zip' && (actual.type === 'zip' || actual.container === 'zip'));
      return {
        valid,
        filename: meta.filename,
        extension: meta.extension,
        detectedType: actual.type,
        expectedSignature: expected || 'unknown',
        warning: !valid ? 'File extension and detected signature/container do not match' : null
      };
    }
    case 'pdf-reader':
      ensure(meta.detected.type === 'pdf', 'pdf-reader requires a PDF file');
      return await readPdf(buf, safeOptions);
    case 'pdf-page-renderer':
      ensure(meta.detected.type === 'pdf', 'pdf-page-renderer requires a PDF file');
      return await renderPdfPage(buf, safeOptions);
    case 'ocr-engine':
      return await runOcr(buf, safeOptions);
    case 'document-layout-analyzer': {
      const detected = await detectFileType(buf);
      if (detected.type === 'pdf') {
        const pdf = await readPdf(buf, { ...safeOptions, includePositions: true });
        return {
          documentType: 'pdf',
          pages: pdf.pages.map(p => ({
            page: p.page,
            width: p.width,
            height: p.height,
            blocks: p.items.map(i => ({ type: 'text', text: i.text, x: i.x, y: i.y, width: i.width, height: i.height }))
          }))
        };
      }
      const ext = meta.extension;
      if (ext === 'docx' || detected.type === 'docx') {
        const d = await readDocx(buf);
        return {
          documentType: 'docx',
          blocks: d.paragraphDetails.map(p => ({ type: p.semanticType, text: p.text, styleId: p.styleId, runs: p.runs, index: p.index })),
          tables: d.tables,
          metadata: d.metadata
        };
      }
      if (ext === 'pptx' || detected.type === 'pptx') {
        const p = await readPptx(buf);
        return {
          documentType: 'pptx',
          slides: p.slides.map(s => ({
            slide: s.slide,
            blocks: s.text.map((text, index) => ({ type: index === 0 ? 'title-candidate' : 'text', text, index })),
            tables: s.tables
          }))
        };
      }
      const text = inputText(safeInput);
      const lines = text.split(/\r?\n/);
      return {
        documentType: ext || 'text',
        blocks: lines.map((line, index) => ({
          type: /^\s*#{1,6}\s/.test(line) ? 'heading' : line.trim() ? 'paragraph' : 'blank',
          text: line,
          index
        }))
      };
    }
    case 'table-extractor':
      return await tableExtractor(buf, safeInput, safeOptions);
    case 'word-document-reader':
      ensure(meta.extension === 'docx' || meta.detected.type === 'zip', 'word-document-reader requires a DOCX file');
      return await readDocx(buf);
    case 'excel-reader':
      ensure(meta.extension === 'xlsx' || meta.detected.type === 'zip', 'excel-reader requires an XLSX file');
      return await readXlsx(buf);
    case 'powerpoint-reader':
      ensure(meta.extension === 'pptx' || meta.detected.type === 'zip', 'powerpoint-reader requires a PPTX file');
      return await readPptx(buf);
    case 'csv-reader':
      return parseCsv(inputText(safeInput), safeOptions.delimiter);
    case 'json-reader': {
      const detected = await detectFileType(buf);
      if (detected.type === 'zip' || detected.container === 'zip' || ['pdf', 'png', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'gzip', 'tar'].includes(detected.type)) {
        const label = ({ docx: 'DOCX', xlsx: 'XLSX', pptx: 'PPTX', epub: 'EPUB', zip: 'ZIP archive' })[detected.type] || detected.type.toUpperCase();
        ensure(false, `JSON Reader received a ${label} file (${meta.filename}), not a JSON document. Choose a .json file, or use the matching document/archive processor.`, 415, 'INPUT_NOT_JSON');
      }
      const raw = inputText(safeInput).replace(/^\uFEFF/, '');
      ensure(raw.trim().length > 0, 'JSON input is empty. Provide JSON text or upload a .json file.', 400, 'EMPTY_JSON_INPUT');
      let data;
      try { data = JSON.parse(raw); }
      catch (e) {
        const err = new Error(`Invalid JSON syntax: ${e.message}. Check quotes, commas, brackets and escape characters.`);
        err.status = 400;
        err.code = 'INVALID_JSON';
        throw err;
      }
      return {
        valid: true,
        data,
        topLevelType: Array.isArray(data) ? 'array' : data === null ? 'null' : typeof data,
        itemCount: Array.isArray(data) ? data.length : data && typeof data === 'object' ? Object.keys(data).length : 1
      };
    }
    case 'xml-reader':
      return await readXml(inputText(safeInput));
    case 'markdown-reader': {
      const text = inputText(safeInput);
      return { structure: markdownStructure(text), text };
    }
    case 'epub-reader':
      return await readEpub(buf);
    case 'email-file-reader':
      return parseEml(inputText(safeInput));
    case 'archive-extractor':
      return await extractArchive(buf, name);
    case 'image-metadata-reader':
      return imageMetadata(buf);
    case 'checksum-generator': {
      const algorithm = String(safeOptions.algorithm || 'sha256').toLowerCase();
      ensure(crypto.getHashes().includes(algorithm), `Unsupported checksum algorithm '${algorithm}'`);
      return { algorithm, checksum: crypto.createHash(algorithm).update(buf).digest('hex'), sizeBytes: buf.length };
    }
    case 'text-normalizer': {
      const original = inputText(safeInput);
      const normalized = normalizeText(original, safeOptions);
      return { text: normalized, originalCharacters: original.length, normalizedCharacters: normalized.length, changed: original !== normalized };
    }
    case 'document-chunker':
      return chunkText(inputText(safeInput), safeOptions);
    default: {
      const err = new Error(`Unknown tool '${tool}'. Call GET /api/v1/tools for supported tools.`);
      err.status = 404;
      err.code = 'UNKNOWN_TOOL';
      throw err;
    }
  }
}

export const TOOL_CATALOG = [
  ['file-type-detector', 'File Type Detector', 'Detects the format from file signatures and content.'],
  ['file-signature-validator', 'File Signature Validator', 'Compares the detected signature with the filename extension.'],
  ['pdf-reader', 'PDF Reader', 'Extracts page text and text-item structure from PDFs.'],
  ['pdf-page-renderer', 'PDF Page Renderer', 'Renders a PDF page to a PNG image.'],
  ['ocr-engine', 'OCR Engine', 'Runs Tesseract OCR on images or a rendered PDF page.'],
  ['document-layout-analyzer', 'Document Layout Analyzer', 'Returns positioned PDF blocks or paragraph/slide blocks.'],
  ['table-extractor', 'Table Extractor', 'Extracts tables from DOCX, XLSX, PPTX, CSV, HTML and text PDFs.'],
  ['word-document-reader', 'Word Document Reader', 'Reads DOCX paragraphs, headers, footers and tables.'],
  ['excel-reader', 'Excel Reader', 'Reads XLSX sheets, rows, cells and shared strings.'],
  ['powerpoint-reader', 'PowerPoint Reader', 'Reads PPTX slide text and tables in slide order.'],
  ['csv-reader', 'CSV Reader', 'Parses RFC 4180-style quoted CSV and delimited text.'],
  ['json-reader', 'JSON Reader', 'Parses and validates JSON.'],
  ['xml-reader', 'XML Reader', 'Validates and parses XML safely.'],
  ['markdown-reader', 'Markdown Reader', 'Extracts headings, lists, links, quotes and fenced code blocks.'],
  ['epub-reader', 'EPUB Reader', 'Reads EPUB spine chapters from the package manifest.'],
  ['email-file-reader', 'Email File Reader', 'Reads EML headers, text/html parts and attachment metadata.'],
  ['archive-extractor', 'Archive Extractor', 'Extracts ZIP, TAR and GZIP-wrapped TAR contents in memory.'],
  ['image-metadata-reader', 'Image Metadata Reader', 'Extracts dimensions and basic metadata from common image formats.'],
  ['checksum-generator', 'Checksum Generator', 'Creates a cryptographic file checksum.'],
  ['text-normalizer', 'Text Normalizer', 'Normalizes Unicode, newlines, whitespace and zero-width characters.'],
  ['document-chunker', 'Document Chunker', 'Splits text with configurable size and overlap for downstream AI context.']
].map(([id, name, description], index) => ({
  number: index + 22,
  id,
  name,
  description,
  input: {
    oneOf: [
      { required: ['text'], fields: ['text'] },
      { required: ['dataBase64'], fields: ['filename', 'mimeType', 'dataBase64'] }
    ],
    note: 'Send text for text processors or a base64 file with filename for file processors.'
  },
  options: ({
    'pdf-reader': ['maxPages', 'includePositions'],
    'pdf-page-renderer': ['page', 'scale'],
    'ocr-engine': ['page', 'scale', 'language'],
    'table-extractor': ['delimiter'],
    'csv-reader': ['delimiter'],
    'checksum-generator': ['algorithm'],
    'text-normalizer': ['form', 'removeZeroWidth', 'normalizeNewlines', 'collapseWhitespace', 'trim'],
    'document-chunker': ['maxTokens', 'maxChars', 'overlapChars']
  })[id] || [],
  output: 'JSON object inside { ok, tool, requestId, durationMs, result }'
}));

export {
  executeTool,
  inputBytes,
  inputText,
  decodeBase64,
  normalizeText,
  chunkText,
  parseCsv,
  detectSignature,
  imageMetadata,
  markdownStructure,
  parseEml
};
