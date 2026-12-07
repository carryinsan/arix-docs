import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

async function verify() {
  const canvas = await import('@napi-rs/canvas');
  globalThis.DOMMatrix ??= canvas.DOMMatrix;
  globalThis.ImageData ??= canvas.ImageData;
  globalThis.Path2D ??= canvas.Path2D;

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

  if (typeof canvas.createCanvas !== 'function') {
    throw new Error('@napi-rs/canvas did not expose createCanvas().');
  }
  if (typeof pdfjs.getDocument !== 'function' || !pdfjs.GlobalWorkerOptions) {
    throw new Error('pdfjs-dist legacy build did not expose its expected API.');
  }

  const workerUrl = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const workerPath = fileURLToPath(workerUrl);
  await access(workerPath);
  await import(workerUrl);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  console.log('PDF runtime OK: PDF.js, matching legacy worker, and native canvas are installed.');
}

verify().catch(error => {
  console.error(`PDF runtime check failed: ${error.message}`);
  process.exitCode = 1;
});
