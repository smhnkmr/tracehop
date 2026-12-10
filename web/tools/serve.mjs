#!/usr/bin/env node
// A plain static file server for local development and tests. It sends only a
// Content-Type and Cache-Control: no COOP/COEP or any other special header, the
// same as a plain static host such as GitHub Pages.
//
//   node tools/serve.mjs [--port 8080] [--base /relate-exposure-graph/] [--wasm-type application/wasm]
//                        [--fixtures test-data/live-fixtures.json [--fixtures-port 8081]]
//                        [--fake-model test-data/investigator-scripts.json]
//
// --base serves the web/ directory under a sub-path, the way GitHub Pages serves
// a project site (https://<user>.github.io/<repo>/).
// --wasm-type lets a test check what happens when a host sends the wrong type.
// --fixtures also starts the stand-in Blockscout API (startFixtureApi, below) on a
// second port, for trying live lookup by hand without sending anything anywhere.
// The investigator's relay (api/investigate.js) answers POST <base>api/investigate,
// as it does on Vercel. It uses the real API when ANTHROPIC_API_KEY is set and
// INVESTIGATOR_ENABLED=1, and is "not available" otherwise. --fake-model gives it a
// scripted model instead (tools/fake-model.mjs): no key, no network.

import { createServer } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

/**
 * Returns a request handler serving `root` under `base`. `extra(req, res)` may
 * handle a request first and return true (the test runner uses it for its report endpoint).
 */
export function staticHandler({ root = WEB_ROOT, base = '/', wasmType = 'application/wasm', extra, relay } = {}) {
  if (!base.startsWith('/')) base = '/' + base;
  if (!base.endsWith('/')) base += '/';
  return async (req, res) => {
    try {
      if (extra && (await extra(req, res))) return;
      const url = new URL(req.url, 'http://localhost');
      if (relay && url.pathname === `${base}api/investigate`) { await serveWeb(relay, req, res); return; }
      let path = decodeURIComponent(url.pathname);
      if (path + '/' === base) { res.writeHead(301, { Location: base }); res.end(); return; }
      if (!path.startsWith(base)) { send(res, 404, 'not found'); return; }
      path = path.slice(base.length);
      const file = normalize(join(root, path));
      if (file !== root && !file.startsWith(root + sep)) { send(res, 403, 'forbidden'); return; }
      let target = file;
      let st = statSync(target, { throwIfNoEntry: false });
      if (st?.isDirectory()) { target = join(target, 'index.html'); st = statSync(target, { throwIfNoEntry: false }); }
      if (!st?.isFile()) { send(res, 404, 'not found'); return; }
      const ext = extname(target).toLowerCase();
      const type = ext === '.wasm' ? wasmType : TYPES[ext] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') { res.end(); return; }
      createReadStream(target).pipe(res);
    } catch (err) {
      send(res, 500, String(err));
    }
  };
}

/** Runs a Web-standard handler (Request in, Response out) for a Node request, streaming the body. */
async function serveWeb(handler, req, res) {
  const chunks = [];
  if (req.method !== 'GET' && req.method !== 'HEAD') for await (const c of req) chunks.push(c);
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  const request = new Request(`http://${req.headers.host ?? '127.0.0.1'}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, signal: ac.signal });
  const response = await handler(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) { res.end(); return; }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch { /* the page went away */ }
  res.end();
}

/**
 * The relay handler for this server: { fake: scriptsFile } for the scripted model,
 * { env } for a given environment, or nothing for this process's environment.
 * Resolves to { handler, log } (log: the fake model's requests).
 */
export async function makeRelay({ fake, env } = {}) {
  const { createHandler } = await import('../api/investigate.js');
  if (fake) {
    const { fakeUpstream } = await import('./fake-model.mjs');
    const upstream = fakeUpstream({ file: fake });
    return { handler: createHandler({ env: { INVESTIGATOR_ENABLED: '1', ANTHROPIC_API_KEY: 'fake', ...env }, upstream }), log: upstream.log };
  }
  return { handler: createHandler({ env: env ?? process.env }), log: null };
}

function send(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** Starts a server on 127.0.0.1. Resolves to {server, url}. Port 0 picks a free port. */
export function startServer(options = {}) {
  const { port = 8080, base = '/' } = options;
  const server = createServer(staticHandler(options));
  return new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const b = base.endsWith('/') ? base : base + '/';
      resolveStart({ server, url: `http://127.0.0.1:${server.address().port}${b.startsWith('/') ? b : '/' + b}` });
    });
  });
}

// ------------------------------------------------------------ fixture API
//
// A stand-in for the Blockscout v2 address endpoints, for the live lookup
// tests. It serves the responses in a fixtures file (tools/make-live-fixtures.mjs)
// with the headers the real API sends (CORS, x-ratelimit-*), on its own origin,
// so the page talks to it exactly as it would to https://eth.blockscout.com:
//   /api/v2/addresses/{hash}                                  profile
//   /api/v2/addresses/{hash}/counters                         counters
//   /api/v2/addresses/{hash}/transactions?…&page=N            ETH pages
//   /api/v2/addresses/{hash}/token-transfers?…&token=…&page=N  token pages
// A fixture may fail on purpose: {fail: {endpoint, page, status, headers}} answers
// with that status; {fail: {endpoint, network: true}} drops the connection.
// GET /__log returns every request received, with its time in milliseconds.

const API_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'x-ratelimit-reset, x-ratelimit-limit, x-ratelimit-remaining',
};
const API_RATE = { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '170', 'x-ratelimit-reset': '30000' };

export function fixtureApiHandler({ file, log = [] }) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const fixtures = Object.fromEntries(Object.entries(data.addresses).map(([k, v]) => [k.toLowerCase(), v]));
  const reply = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...API_CORS, ...API_RATE, ...headers });
    res.end(JSON.stringify(body));
  };
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/__log') { reply(res, 200, log); return; }
    if (req.method === 'OPTIONS') { // a simple GET needs no preflight; log one if it ever comes
      log.push({ t: performance.now(), method: 'OPTIONS', path: url.pathname + url.search });
      res.writeHead(204, { ...API_CORS, 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET' });
      res.end();
      return;
    }
    const m = /^\/api\/v2\/addresses\/(0x[0-9a-fA-F]{40})(?:\/(counters|transactions|token-transfers))?$/.exec(url.pathname);
    const hash = m?.[1].toLowerCase();
    const endpoint = !m ? null : m[2] === 'token-transfers' ? 'tokens' : m[2] ?? 'profile';
    const page = Number(url.searchParams.get('page') ?? 1);
    const entry = { t: performance.now(), method: req.method, path: url.pathname + url.search, hash, endpoint, page, token: url.searchParams.get('token')?.toLowerCase() ?? null };
    log.push(entry);
    const fx = hash && fixtures[hash];
    if (!fx) { entry.status = 404; reply(res, 404, { message: 'Not found' }); return; }
    const fail = fx.fail;
    if (fail && fail.endpoint === endpoint && (fail.page ?? 1) === page) {
      if (fail.network) { entry.status = 'dropped'; req.socket.destroy(); return; }
      entry.status = fail.status;
      reply(res, fail.status, fail.body ?? { message: 'error' }, fail.headers);
      return;
    }
    let body = endpoint === 'tokens' ? fx.tokens?.[entry.token] : fx[endpoint];
    if (Array.isArray(body)) body = body[page - 1];
    if (!body || body.__status) { entry.status = body?.__status ?? 404; reply(res, entry.status, body?.body ?? { message: 'Not found' }); return; }
    entry.status = 200;
    reply(res, 200, body, fx.headers?.[endpoint]);
  };
}

/** Starts the fixture API on its own port. Resolves to {server, url (no trailing slash), log}. */
export function startFixtureApi({ file = join(WEB_ROOT, 'test-data', 'live-fixtures.json'), port = 0 } = {}) {
  const log = [];
  const handler = fixtureApiHandler({ file, log });
  const server = createServer(handler);
  return new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveStart({ server, url: `http://127.0.0.1:${server.address().port}`, log }));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
  const relay = await makeRelay({ fake: args['fake-model'] ? resolve(args['fake-model']) : undefined });
  const { url } = await startServer({ port: Number(args.port ?? 8080), base: args.base ?? '/', wasmType: args['wasm-type'] ?? 'application/wasm', relay: relay.handler });
  console.log(`serving ${WEB_ROOT} at ${url}`);
  console.log(`  investigator relay: ${args['fake-model'] ? 'scripted model (no key, no network)' : process.env.INVESTIGATOR_ENABLED === '1' && process.env.ANTHROPIC_API_KEY ? 'Claude API (key from ANTHROPIC_API_KEY)' : 'not available (set INVESTIGATOR_ENABLED=1 and ANTHROPIC_API_KEY)'}`);
  console.log(`  spike page:  ${url}spike.html`);
  console.log(`  test page:   ${url}test/browser-test.html`);
  if (args.fixtures) {
    const api = await startFixtureApi({ file: resolve(args.fixtures), port: Number(args['fixtures-port'] ?? 0) });
    console.log(`  fixture API: ${api.url}  (open ${url}index.html?data=synthetic&liveApi=${encodeURIComponent(api.url)})`);
  }
}
