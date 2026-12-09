#!/usr/bin/env node
// Copies the files the browser loads from node_modules/@relate/relate-wasm into
// vendor/relate/, unchanged and side by side (relate.js resolves relate_bg.wasm
// and snippets/ relative to itself). Run after `npm install`:  npm run copy-engine
//
// Served at runtime:
//   relate.js                                 ES module glue (imports the snippet below)
//   relate_bg.wasm                            the engine (~9.5 MB), must be served as application/wasm
//   snippets/relate-wasm-<hash>/js/opfs.js    imported statically by relate.js, even for in-memory use
//   trap.js                                   isWasmTrap(), imported by src/relate-worker.js
// Not needed at runtime (not copied): *.d.ts, envelope.js, opfs.js (top level), README.md, package.json.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'node_modules', '@relate', 'relate-wasm');
const out = join(root, 'vendor', 'relate');

if (!existsSync(join(pkg, 'relate.js'))) {
  console.error(`missing ${pkg}; run "npm install" first`);
  process.exit(1);
}
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ['relate.js', 'relate_bg.wasm', 'trap.js']) cpSync(join(pkg, f), join(out, f));
cpSync(join(pkg, 'snippets'), join(out, 'snippets'), { recursive: true });

const list = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? list(join(dir, n)) : [join(dir, n)]));
console.log(`copied @relate/relate-wasm ${version} to ${relative(root, out)}:`);
for (const f of list(out)) console.log(`  ${relative(out, f).replaceAll('\\', '/')}  ${statSync(f).size} bytes`);
