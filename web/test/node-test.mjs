#!/usr/bin/env node
// Runs test/suite.js against the same WASM engine under Node (no browser, no worker):
//   node test/node-test.mjs
// The browser test (npm test) is the one that counts; this one is a quick loop
// for working on the Cypher.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GraphStore } from '../src/graph-store.js';
import { runSuite } from './suite.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = join(web, 'vendor', 'relate');
const t0 = performance.now();
const relate = await import(pathToFileURL(join(engineDir, 'relate.js')).href);
relate.initSync({ module: readFileSync(join(engineDir, 'relate_bg.wasm')) });
const store = new GraphStore(relate);
const initMs = performance.now() - t0;

const t1 = performance.now();
const snapshot = JSON.parse(readFileSync(join(web, 'test-data', 'synthetic-snapshot.json'), 'utf8'));
const expected = JSON.parse(readFileSync(join(web, 'test-data', 'synthetic-expected.json'), 'utf8'));
const parseMs = performance.now() - t1;
const load = store.load(snapshot);
console.log(`engine ${store.version()} init ${initMs.toFixed(0)} ms; parse ${parseMs.toFixed(0)} ms; load ${JSON.stringify(load.timings)} (${load.addresses} addresses, ${load.flows} flows, ${load.warningCount} warnings)`);

const api = {
  stats: async (o) => store.stats(o),
  findAddress: async (h, o) => store.findAddress(h, o),
  suggest: async (t, o) => store.suggest(t, o),
  pathsToFlagged: async (h, o) => store.pathsToFlagged(h, o),
  neighbourhood: async (h, o) => store.neighbourhood(h, o),
};
const report = await runSuite({ api, snapshot, expected, log: (l) => console.log(l) });
console.log(`\n${report.passed} passed, ${report.failed} failed`);
console.log('timings (ms):', JSON.stringify(report.timings));
process.exit(report.failed ? 1 : 0);
