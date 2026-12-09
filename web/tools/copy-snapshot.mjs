#!/usr/bin/env node
// Copies the crawler's ../data/snapshot.json to web/data/snapshot.json, which
// the page loads when it is present (otherwise it falls back to the synthetic
// test file and says so). Reads the source only; never writes outside web/.
//
//   npm run copy-snapshot

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(web, '..', 'data', 'snapshot.json');
const dest = join(web, 'data', 'snapshot.json');

if (!existsSync(src)) {
  console.error(`not found: ${src}\nRun the crawler first (see ../crawler/README.md).`);
  process.exit(1);
}
let snap;
try {
  snap = JSON.parse(readFileSync(src, 'utf8'));
} catch (err) {
  console.error(`${src} is not valid JSON (is the crawler still writing it?): ${err.message}`);
  process.exit(1);
}
if (snap?.meta?.schemaVersion !== 1 || !Array.isArray(snap.addresses) || !Array.isArray(snap.flows)) {
  console.error(`${src} does not look like a schemaVersion 1 snapshot (see ../SNAPSHOT_FORMAT.md)`);
  process.exit(1);
}
mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);
const mb = (statSync(dest).size / 1024 / 1024).toFixed(1);
console.log(`copied ${src}\n    to ${dest} (${mb} MB)`);
console.log(`  ${snap.addresses.length} addresses, ${snap.flows.length} flows, ${snap.addresses.filter((a) => a.flagged).length} flagged; generated ${snap.meta.generatedAt}; sanctions list ${snap.meta.sanctions?.listUpdatedAt}${snap.meta.synthetic ? ' (SYNTHETIC)' : ''}`);
