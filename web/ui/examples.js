// Picks three example addresses from the loaded graph when the page opens:
// one a single hop from a sanctioned address, one two or more hops away, and a
// control address with no path. Nothing is hardcoded: each candidate comes from
// a Cypher query and is then checked with the real path search (either way, up
// to four hops), so a button never promises a result it does not give.

import { h } from './dom.js';
import { answered } from './cypher.js';
import * as F from './format.js';

export const CHECK = { direction: 'either', maxHops: 4, k: 1 };

const ONE_HOP = `MATCH (a:Transit)-[s:SENT]-(:Flagged)
WHERE NOT a.control
WITH a, sum(s.usd) AS usd
ORDER BY usd DESC, a.hash
LIMIT 5
RETURN a.hash AS hash`;

// The crawler's own distance (hop = 2) is a cheap first guess; the path search
// below decides. Largest money first, so the example has something to show.
const TWO_HOPS_BY_CRAWL = `MATCH (a:Transit)
WHERE a.hop = 2 AND NOT a.control
WITH a LIMIT 300
MATCH (a)-[s:SENT]-()
WITH a, sum(s.usd) AS usd
ORDER BY usd DESC, a.hash
LIMIT 8
RETURN a.hash AS hash`;

// Fallback when the crawl distance is missing: the structure itself.
const TWO_HOPS = `MATCH (a:Transit)-[:SENT]-(:Transit)-[:SENT]-(:Flagged)
WHERE NOT a.control AND NOT EXISTS { (a)-[:SENT]-(:Flagged) }
RETURN DISTINCT a.hash AS hash
LIMIT 8`;

// Controls with the most flows first: "no path" means more when there are neighbours.
const CONTROLS = `MATCH (a:Address {control: true})
RETURN a.hash AS hash, COUNT { (a)-[:SENT]-() } AS flows
ORDER BY flows DESC, hash
LIMIT 10`;

async function candidates(db, statement, steps) {
  try {
    const r = await db.query(statement, null, { timeoutMs: 4000 });
    steps.push({ statement, params: null, engineMs: r.elapsedMs });
    return r.rows.map((x) => x.hash);
  } catch {
    return []; // too slow or refused on this data: that button is skipped
  }
}

async function nearest(db, hash, direction = 'either') {
  try {
    const r = await db.pathsToFlagged(hash, { ...CHECK, direction });
    return r.paths[0]?.hops ?? 0;
  } catch { return null; }
}

/** @returns {Promise<{oneHop, multiHop, control, steps}>} each {hash, hops} or null */
export async function pickExamples(db) {
  const steps = [];

  let oneHop = null;
  for (const hash of await candidates(db, ONE_HOP, steps)) {
    if ((await nearest(db, hash)) === 1) { oneHop = { hash, hops: 1 }; break; }
  }

  // Two or more hops; prefer one where following one direction finds a path
  // and the other does not, so the direction comparison has something to show.
  let multiHop = null;
  for (const query of [TWO_HOPS_BY_CRAWL, TWO_HOPS]) {
    let first = null;
    for (const hash of (await candidates(db, query, steps)).slice(0, 6)) {
      const hops = await nearest(db, hash);
      if (!(hops >= 2)) continue;
      first ??= { hash, hops };
      const [sent, received] = [await nearest(db, hash, 'sent'), await nearest(db, hash, 'received')];
      if ((sent > 0) !== (received > 0)) { multiHop = { hash, hops }; break; }
    }
    multiHop ??= first;
    if (multiHop) break;
  }

  let control = null;
  for (const hash of await candidates(db, CONTROLS, steps)) {
    if ((await nearest(db, hash)) === 0) { control = { hash, hops: 0 }; break; }
  }
  return { oneHop, multiHop, control, steps };
}

export function renderExamples(container, ex, onPick, onEdit) {
  const items = [];
  const btn = (key, title, e) => h('li', null, h('button.example', { type: 'button', dataset: { example: key, hash: e.hash, hops: e.hops }, onclick: () => onPick(e.hash) },
    h('span.example-title', null, title),
    h('span.example-hash', null, F.shortHash(e.hash))));
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  if (ex.oneHop) items.push(btn('one-hop', 'One hop from a sanctioned address', ex.oneHop));
  if (ex.multiHop) items.push(btn('multi-hop', `${cap(F.word(ex.multiHop.hops))} hops away`, ex.multiHop));
  if (ex.control) items.push(btn('control', 'A control address, no path', ex.control));
  if (!items.length) { container.hidden = true; return; }
  const how = answered({ steps: ex.steps.map((s) => ({ ...s, title: 'Candidates for an example' })), onEdit, open: false });
  how.classList.add('answered-quiet');
  how.querySelector('.answered-title').textContent = 'How these were picked';
  how.querySelector('.answered-intro')?.append(' Each candidate was then checked with the path search, either way, up to four hops, before its button was shown.');
  container.replaceChildren(
    h('p.examples-lead', null, 'Or try an address from this snapshot. Examples search either way, up to four hops.'),
    h('ul.examples-list', null, items),
    how,
  );
  container.hidden = false;
}
