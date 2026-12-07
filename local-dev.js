import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import apiHandler from './api/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const port = Number(process.env.PORT || 3000);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      req.query = { path: url.pathname.replace(/^\/api\//, '').split('/').filter(Boolean) };
      return await apiHandler(req, res);
    }

    let requested;
    try {
      if (url.pathname === '/') requested = '/index.html';
      else if (url.pathname === '/favicon.ico') requested = '/favicon.svg';
      else requested = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders });
      return res.end('Bad request');
    }

    if (requested.includes('\0') || requested.split('/').some(part => part.startsWith('.') || part === 'node_modules')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders });
      return res.end('Forbidden');
    }

    const fullPath = path.resolve(publicDir, `.${requested}`);
    if (fullPath !== publicDir && !fullPath.startsWith(publicDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders });
      return res.end('Forbidden');
    }

    const data = await fs.readFile(fullPath);
    res.writeHead(200, {
      'Content-Type': types[path.extname(fullPath).toLowerCase()] || 'application/octet-stream',
      ...securityHeaders
    });
    res.end(data);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders });
      return res.end('Not found');
    }
    console.error(error);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders });
    res.end('Internal server error');
  }
});

server.listen(port, () => console.log(`Arix-Doc local server: http://localhost:${port}`));
