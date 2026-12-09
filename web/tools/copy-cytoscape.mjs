#!/usr/bin/env node
// Copies the browser build of Cytoscape.js from node_modules/cytoscape into
// vendor/cytoscape/, unchanged, with its licence. The page draws the result
// graph with it (ui/graph.js imports it only when a result needs a drawing).
// Run after `npm install`:  npm run copy-cytoscape
//
// Served at runtime:
//   cytoscape.esm.min.js   dist/cytoscape.esm.min.mjs, byte for byte. Renamed to .js
//                          so every static host serves it as JavaScript (some send
//                          .mjs with a type a module script refuses under nosniff).
// Not served, kept with it:
//   LICENSE                the MIT licence text from the package
//   NOTICE.md              where the file came from (written here)

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'node_modules', 'cytoscape');
const out = join(root, 'vendor', 'cytoscape');
const BUILD = join('dist', 'cytoscape.esm.min.mjs');

if (!existsSync(join(pkg, BUILD))) {
  console.error(`missing ${join(pkg, BUILD)}; run "npm install" first`);
  process.exit(1);
}
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version;
const wanted = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies?.cytoscape;
if (wanted && wanted !== version) {
  console.error(`package.json pins cytoscape ${wanted} but node_modules has ${version}; run "npm install" first`);
  process.exit(1);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
copyFileSync(join(pkg, BUILD), join(out, 'cytoscape.esm.min.js'));
copyFileSync(join(pkg, 'LICENSE'), join(out, 'LICENSE'));
writeFileSync(join(out, 'NOTICE.md'), `# Cytoscape.js

\`cytoscape.esm.min.js\` in this folder is an unmodified copy of
\`dist/cytoscape.esm.min.mjs\` from the npm package \`cytoscape\`, version ${version},
renamed from \`.mjs\` to \`.js\` so that any static host serves it as JavaScript.

- Source: https://github.com/cytoscape/cytoscape.js
- Licence: MIT. The full text is in \`LICENSE\` in this folder.

It is copied here by \`npm run copy-cytoscape\` (see \`web/tools/copy-cytoscape.mjs\`) so
the page can be served as static files with no install step. The page loads it only
when a result has a graph to draw.
`);

const list = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? list(join(dir, n)) : [join(dir, n)]));
console.log(`copied cytoscape ${version} to ${relative(root, out)}:`);
for (const f of list(out)) console.log(`  ${relative(out, f).replaceAll('\\', '/')}  ${statSync(f).size} bytes`);
