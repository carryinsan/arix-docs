import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

async function verify() {
  const vercel = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const functionConfig = vercel.functions?.['api/index.js'];
  if (functionConfig?.includeFiles !== 'node_modules/**/*') {
    throw new Error('vercel.json must include node_modules/**/* so runtime worker/native/model assets are packaged.');
  }
  if (!Number.isInteger(functionConfig.maxDuration) || functionConfig.maxDuration > 60) {
    throw new Error('Set api/index.js maxDuration to 60 seconds or less for Vercel Hobby compatibility.');
  }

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
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  console.log('Deployment assets OK: Vercel includes runtime assets; PDF.js, its matching legacy worker, and native canvas are installed.');
}

verify().catch(error => {
  console.error(`PDF runtime check failed: ${error.message}`);
  process.exitCode = 1;
});
