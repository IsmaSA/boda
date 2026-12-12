// Local stand-in for GitHub Pages + Supabase, for the browser tests.
//   PORT=8095 node tests/quiz/server.mjs
// · Serves site/ (the quiz lives at /quiz/).
// · /quiz/config.js points the app at this same server.
// · POST /rest/v1/rpc/<fn> runs the real SQL functions in real Postgres (PGlite)
//   as the anon role, like Supabase's Data API, and checks the key headers the
//   way Supabase expects them for a publishable key.
// · /__sql, /__fail and /__reset are test hooks.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, rpc } from './db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const site = path.join(root, 'site');
const port = Number(process.env.PORT || 8095);
const KEY = 'sb_publishable_TEST-KEY';
const PIN = process.env.QUIZ_PIN || 'clave-secreta';
const POLL = Number(process.env.POLL_MS || 400);

let db = await createDb({ pin: PIN });
let failing = false;
let delayMs = 0;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json' };

const body = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => res(b)); });
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/quiz/config.js') {
      res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
      return res.end(`export const config = { supabaseUrl: ${JSON.stringify(`http://${req.headers.host}`)}, supabaseKey: '${KEY}', publicUrl: 'https://ismasa.github.io/boda/quiz/', pollMs: ${POLL} };`);
    }
    if (url.pathname.startsWith('/rest/v1/rpc/') && req.method === 'POST') {
      if (req.headers.apikey !== KEY) return json(res, 401, { message: 'Invalid API key' });
      if (req.headers.authorization) return json(res, 401, { message: 'publishable keys must not go in Authorization' });
      if (failing) return json(res, 503, { message: 'down' });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const fn = url.pathname.split('/').pop();
      const args = JSON.parse((await body(req)) || '{}');
      try { return json(res, 200, await rpc(db, fn, args)); } catch (e) { return json(res, 400, { message: e.message }); }
    }
    if (url.pathname === '/__sql' && req.method === 'POST') {
      const { sql, params } = JSON.parse(await body(req));
      return json(res, 200, (await db.query(sql, params || [])).rows);
    }
    if (url.pathname === '/__fail') { failing = url.searchParams.get('on') === '1'; return json(res, 200, { failing }); }
    if (url.pathname === '/__delay') { delayMs = Number(url.searchParams.get('ms') || 0); return json(res, 200, { delayMs }); }
    if (url.pathname === '/__reset') { db = await createDb({ pin: PIN }); return json(res, 200, { ok: true }); }

    let file = path.normalize(path.join(site, decodeURIComponent(url.pathname)));
    if (!file.startsWith(site)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 500, { message: e.message });
  }
}).listen(port, () => console.log('quiz test server on ' + port));
