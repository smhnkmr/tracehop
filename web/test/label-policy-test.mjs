#!/usr/bin/env node
// The label policy exists twice: crawler/crawl_logic.py public_label() and
// src/label-policy.js publicLabel(). This runs both on the shared cases in
// test-data/label-policy-cases.json (every kind of dropped label, plus empty and
// null input) and fails if either differs from the expected value or from the other.
//   node test/label-policy-test.mjs

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicLabel, LABEL_BLOCKLIST } from '../src/label-policy.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const crawler = join(web, '..', 'crawler');
const cases = JSON.parse(readFileSync(join(web, 'test-data', 'label-policy-cases.json'), 'utf8'));

let passed = 0, failed = 0;
const record = (name, ok, detail = '') => { ok ? passed++ : failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + detail}`); };

// the Python function on the same inputs, as JSON through stdin
const py = spawnSync(process.env.PYTHON || 'python', ['-B', '-I', '-c',
  'import sys, json; sys.path.insert(0, sys.argv[1]); import crawl_logic as L; cs = json.load(sys.stdin); '
  + 'print(json.dumps({"out": [L.public_label(c["label"], c["hub"]) for c in cs], "blocklist": list(L.LABEL_BLOCKLIST)}))', crawler],
  { input: JSON.stringify(cases), encoding: 'utf8' });
record('python ran the shared cases', py.status === 0, py.stderr || String(py.error));
const pyOut = py.status === 0 ? JSON.parse(py.stdout) : { out: [], blocklist: [] };

record(`${cases.length} shared cases`, cases.length >= 30);
for (const [i, c] of cases.entries()) {
  const js = publicLabel(c.label, c.hub);
  record(`js matches expected: ${c.why}`, js === c.expected, `${JSON.stringify(c.label)} hub=${c.hub}: got ${JSON.stringify(js)}, want ${JSON.stringify(c.expected)}`);
  record(`python matches js: ${c.why}`, pyOut.out[i] === js, `python ${JSON.stringify(pyOut.out[i])}, js ${JSON.stringify(js)}`);
}
record('the blocklists are the same words in the same order', JSON.stringify(LABEL_BLOCKLIST) === JSON.stringify(pyOut.blocklist), JSON.stringify(pyOut.blocklist));
const kinds = new Set(LABEL_BLOCKLIST.map((w) => cases.find((c) => c.hub && c.expected === null && typeof c.label === 'string' && c.label.toLowerCase().includes(w))));
record('every blocklisted word has a case', !kinds.has(undefined), [...LABEL_BLOCKLIST].filter((w) => !cases.some((c) => c.hub && typeof c.label === 'string' && c.label.toLowerCase().includes(w))).join());

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
