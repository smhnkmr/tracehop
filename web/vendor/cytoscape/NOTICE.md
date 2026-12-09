# Cytoscape.js

`cytoscape.esm.min.js` in this folder is an unmodified copy of
`dist/cytoscape.esm.min.mjs` from the npm package `cytoscape`, version 3.35.0,
renamed from `.mjs` to `.js` so that any static host serves it as JavaScript.

- Source: https://github.com/cytoscape/cytoscape.js
- Licence: MIT. The full text is in `LICENSE` in this folder.

It is copied here by `npm run copy-cytoscape` (see `web/tools/copy-cytoscape.mjs`) so
the page can be served as static files with no install step. The page loads it only
when a result has a graph to draw.
