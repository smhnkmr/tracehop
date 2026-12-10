#!/usr/bin/env node
// Checks AGENTS.md against the page. Starts the MCP server exactly as
// .mcp.json says (relate serve --mcp stdio ... --read-only on data/tracehop.rl),
// runs the guide's three statements through its read_cypher tool, and compares
// every row with what the page's own query layer (src/graph-store.js, the
// Relate build in vendor/, on data/snapshot.json) returns for the same address,
// with the page's order: time-ordered first, any dates only when that finds
// nothing.
//
//   node test/agents-test.mjs                 # needs `relate` (1.6.0) on the PATH
//   RELATE=C:\path\to\relate.exe node test/agents-test.mjs
//
// Sends nothing outside this machine. DO_NOT_TRACK comes from .mcp.json.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GraphStore } from '../src/graph-store.js';
import { MAX_K } from '../src/queries.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(web, '..');

// The README's example addresses, the one with the most equal routes, and a
// fixed sample of others.
const NAMED = [
  '0x1195775cb9c7f8981d86f9b5d93ac5ff5d03bd22',
  '0x18b0093664d1eb4b4f795f42053b038bfee89634',
  '0x03d7a4304a6026d8b7288192c6088f0f720cee55',
  '0x94182a29f2c3d28435b32c3898fba7f498ff13a4',
  '0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c',
  '0x5a14e72060c11313e38738009254a90968f58f51',
];
const SAMPLE = 30;

let passed = 0, failed = 0;
const check = (name, ok, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

// ---- the guide's statements, as written in AGENTS.md
// A clone made with core.autocrlf=true has CRLF line ends; read it as LF.
const guide = readFileSync(join(root, 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n');
const block = (name) => {
  const m = guide.match(new RegExp(`<!-- tested: ${name} -->\\s*\`\`\`cypher\\n([\\s\\S]*?)\`\`\``));
  if (!m) throw new Error(`AGENTS.md has no tested block "${name}"`);
  return m[1].trim();
};
const received = block('received');
// "the same statement with these two lines in place of their counterparts"
const swap = (base, lines) => {
  const out = base.split('\n');
  for (const line of lines.split('\n')) {
    const key = line.startsWith('MATCH p =') ? 'MATCH p =' : 'WITH f, hops, capped, ns, collect(';
    const at = out.findIndex((l) => l.startsWith(key));
    if (at < 0) throw new Error(`no line starting "${key}" to replace`);
    out[at] = line;
  }
  return out.join('\n');
};
const STATEMENTS = { received, sent: swap(received, block('sent')), shared: swap(received, block('shared')) };

// ---- the MCP server, from .mcp.json
const cfg = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers.tracehop;
const command = process.env.RELATE || cfg.command;
const server = spawn(command, cfg.args, { cwd: root, env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
server.stderr.on('data', (d) => { stderr += d; });
const waiting = new Map();
let nextId = 1;
createInterface({ input: server.stdout }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const w = waiting.get(msg.id);
  if (w) { waiting.delete(msg.id); w(msg); }
});
const exited = new Promise((resolve) => server.on('exit', resolve));
server.on('error', (e) => { console.error(`could not start "${command}": ${e.message}. Put relate 1.6.0 on the PATH or set RELATE.`); process.exit(2); });
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`${method}: no answer in 60 s. stderr: ${stderr}`)), 60000);
  waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const cypher = async (statement, parameters) => {
  const m = await rpc('tools/call', { name: 'read_cypher', arguments: { statement, parameters } });
  const text = m.result?.content?.[0]?.text ?? '';
  if (m.error || m.result?.isError) throw new Error(m.error?.message ?? text);
  return JSON.parse(text).rows;
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tracehop-agents-test', version: '1' } });
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
check('the MCP server from .mcp.json starts and answers initialize', !!init.result?.serverInfo, JSON.stringify(init.result?.serverInfo ?? init.error));
const tools = (await rpc('tools/list', {})).result?.tools?.map((t) => t.name).sort() ?? [];
check('it offers get_schema and read_cypher and nothing else', JSON.stringify(tools) === '["get_schema","read_cypher"]', tools.join(', '));
const write = await rpc('tools/call', { name: 'read_cypher', arguments: { statement: "CREATE (:Address {hash: 'x'})" } });
check('a write statement is refused', write.result?.isError === true || !!write.error, write.result?.content?.[0]?.text ?? write.error?.message);

// ---- the page's query layer
const engineDir = join(web, 'vendor', 'relate');
const relate = await import(pathToFileURL(join(engineDir, 'relate.js')).href);
relate.initSync({ module: readFileSync(join(engineDir, 'relate_bg.wasm')) });
const store = new GraphStore(relate);
const snapshot = JSON.parse(readFileSync(join(web, 'data', 'snapshot.json'), 'utf8'));
store.load(snapshot);

const pageAnswer = (hash, dir) => {
  const opts = { maxHops: 4, k: MAX_K, timeoutMs: 60000 };
  if (dir === 'shared') return { fits: null, res: store.pathsToFlagged(hash, { ...opts, direction: 'either' }) };
  const o = store.pathsToFlagged(hash, { ...opts, direction: dir, requireTimeOrder: true });
  if (o.paths.length) return { fits: true, res: o };
  const u = store.pathsToFlagged(hash, { ...opts, direction: dir });
  return { fits: u.paths.length ? false : null, res: u };
};
const guideAnswer = async (hash, dir) => {
  if (dir === 'shared') return { fits: null, rows: await cypher(STATEMENTS.shared, { hash }) };
  const o = await cypher(STATEMENTS[dir], { hash, anyDates: false });
  if (o.length) return { fits: true, rows: o };
  const u = await cypher(STATEMENTS[dir], { hash, anyDates: true });
  return { fits: u.length ? false : null, rows: u };
};

// a fixed sample: evenly spaced addresses in file order
const sample = snapshot.addresses.filter((_, i) => i % Math.floor(snapshot.addresses.length / SAMPLE) === 7).slice(0, SAMPLE).map((a) => a.hash);
const hashes = [...new Set([...NAMED, ...sample])];
const bad = [];
let rowsCompared = 0, withTies = 0;
for (const hash of hashes) {
  for (const dir of ['received', 'sent', 'shared']) {
    const p = pageAnswer(hash, dir);
    const g = await guideAnswer(hash, dir);
    const where = `${hash.slice(0, 10)} ${dir}`;
    if (p.fits !== g.fits) { bad.push(`${where}: dates fit ${g.fits}, page ${p.fits}`); continue; }
    if (g.rows.length !== p.res.reachableFlagged) bad.push(`${where}: ${g.rows.length} rows, page reaches ${p.res.reachableFlagged}`);
    p.res.paths.forEach((path, i) => {
      const r = g.rows[i];
      rowsCompared++;
      if (path.equalRoutes > 1) withTies++;
      const same = r && r.sanctioned === path.nodes.at(-1).hash && r.hops === path.hops && r.equalRoutes === path.equalRoutes
        && r.capped === path.equalRoutesCapped && JSON.stringify(r.route) === JSON.stringify(path.nodes.map((n) => n.hash))
        && Math.abs(r.bottleneckUsd - path.bottleneckUsd) < 0.01;
      if (!same) bad.push(`${where} row ${i}: guide ${JSON.stringify(r)} | page ${path.hops} hops to ${path.nodes.at(-1).hash}, ${path.equalRoutes} equal, ${path.bottleneckUsd}`);
    });
  }
}
check(`the guide's statements give the page's answers for ${hashes.length} addresses (the ${NAMED.length} named ones and ${hashes.length - NAMED.length} others), three questions each: dates fit or not, how many sanctioned addresses, and each route, hop count, equal-route count and bottleneck`,
  bad.length === 0, bad.length ? bad.slice(0, 4).join(' || ') : `${rowsCompared} rows, ${withTies} with equal routes`);

// the hop-detail statement returns the flows of one hop of a shown route
const route = pageAnswer(NAMED[0], 'received').res.paths[0];
const firstHop = route.steps[0].flows;
const hopStatement = guide.match(/```cypher\n(MATCH \(u:Address \{hash: \$from\}\)[\s\S]*?)```/)[1].trim();
const hop = await cypher(hopStatement, { from: route.nodes[0].hash, to: route.nodes[1].hash });
const usd = (list, key) => list.reduce((t, x) => t + x[key], 0);
check('the hop-detail statement returns the flows the page shows on the first hop of 0x1195...bd22\'s Received from route',
  hop.length > 0 && hop.length === firstHop.length && Math.abs(usd(hop, 's.usd') - usd(firstHop, 'usd')) < 0.01, `${hop.length} rows, page ${firstHop.length}`);

server.stdin.end();
await exited;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
