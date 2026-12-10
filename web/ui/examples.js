// Picks three example addresses from the loaded graph when the page opens: the
// two longest routes the snapshot has to show, and a control address with no
// route. "Longest" is by the answer the page opens on: the shortest route in one
// direction whose dates fit. On the real snapshot that gives a four-hop and a
// three-hop example. (Counted in either direction, almost every address is one
// or two hops from a sanctioned one, because the crawl goes two hops out.)
// Nothing is hardcoded: each candidate comes from a Cypher query and is then
// checked with the real route search, so a button never promises a result it
// does not give.

import { h } from './dom.js';
import * as F from './format.js';

export const CHECK = { maxHops: 4, k: 1 };
export const CANDIDATES = 10;

// (a)<-[s:SENT]-(:Transit)<-[:SENT]-(:Flagged) for two hops received, and so on.
function chain(hops, direction, last = '') {
  const arrow = (name) => (direction === 'received' ? `<-[${name}:SENT]-` : `-[${name}:SENT]->`);
  let p = `(a)${arrow(last)}`;
  for (let i = 1; i < hops; i++) p += `(:Transit)${arrow('')}`;
  return `${p}(:Flagged)`;
}

/**
 * Addresses with a chain of exactly `hops` flows to or from a sanctioned
 * address through ordinary addresses, and no shorter chain that way. Largest
 * last flow first, so the example has something to show. The dates are not
 * looked at here; the route search below decides.
 */
export function candidateStatement(hops, direction) {
  const lines = [`MATCH ${chain(hops, direction, 's').replace('(a)', '(a:Transit)')}`, 'WHERE NOT a.control'];
  for (let m = 1; m < hops; m++) lines.push(`  AND NOT EXISTS { ${chain(m, direction)} }`);
  lines.push('WITH a, max(s.usd) AS usd', 'ORDER BY usd DESC, a.hash', `LIMIT ${CANDIDATES}`, 'RETURN a.hash AS hash');
  return lines.join('\n');
}

// Controls with the most ordinary (:Transit) counterparties first, then the most
// flows: a route could pass through a Transit address, not through a hub, so
// "no route" means more when it has Transit neighbours.
const CONTROLS = `MATCH (a:Address {control: true})
RETURN a.hash AS hash, COUNT { MATCH (a)-[:SENT]-(t:Transit) RETURN DISTINCT t } AS transit, COUNT { (a)-[:SENT]-() } AS flows
ORDER BY transit DESC, flows DESC, hash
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

/** Hops of the nearest route that way (0 when none, null when the search failed). */
async function nearest(db, hash, direction, requireTimeOrder = false) {
  try {
    const r = await db.pathsToFlagged(hash, { ...CHECK, direction, ...(requireTimeOrder ? { requireTimeOrder } : {}) });
    return r.paths[0]?.hops ?? 0;
  } catch { return null; }
}

/**
 * An address whose answer opens on a route of exactly `hops` hops with dates
 * that fit: the shorter of its Received from and Sent to routes (Received from
 * on a tie, as in ui/answer.js). With `prefer`, looks further down the list for
 * one whose other direction has a route with dates that do not fit, so the date
 * check has something to show.
 * @returns {Promise<{hash, hops, direction}|null>}
 */
async function routeExample(db, hops, steps, { order = ['received', 'sent'], prefer = true } = {}) {
  let first = null;
  for (const listed of order) {
    for (const hash of await candidates(db, candidateStatement(hops, listed), steps)) {
      const fits = { received: await nearest(db, hash, 'received', true), sent: await nearest(db, hash, 'sent', true) };
      const found = [fits.received, fits.sent].filter((n) => n > 0);
      if (!found.length || Math.min(...found) !== hops) continue;
      const direction = fits.received === hops ? 'received' : 'sent';
      const example = { hash, hops, direction };
      if (!prefer) return example;
      first ??= example;
      const other = direction === 'received' ? 'sent' : 'received';
      if (fits[other] === 0 && (await nearest(db, hash, other)) > 0) return example;
    }
    if (first) return first;
  }
  return null;
}

/** @returns {Promise<{routes: Array<{hash, hops, direction}>, control, steps}>} the two longest route examples, longest first */
export async function pickExamples(db) {
  const steps = [];
  const routes = [];
  for (let hops = CHECK.maxHops; hops >= 1 && routes.length < 2; hops--) {
    // The second example looks the other way first, so the two buttons open on different answers when the data allows.
    const order = routes[0]?.direction === 'received' ? ['sent', 'received'] : ['received', 'sent'];
    const example = await routeExample(db, hops, steps, { order, prefer: !routes.length });
    if (example) routes.push(example);
  }

  let control = null;
  for (const hash of await candidates(db, CONTROLS, steps)) {
    if ((await nearest(db, hash, 'either')) === 0) { control = { hash, hops: 0 }; break; }
  }
  return { routes, control, steps };
}

/** The statements that picked the examples, titled for the query bar. */
export const exampleSteps = (ex) => ex.steps.map((s) => ({ ...s, title: 'Candidates for an example' }));

/** "Four hops from a sanctioned address", then "Three hops to one". */
export function exampleTitle(e, first) {
  const n = F.word(e.hops);
  return `${n[0].toUpperCase()}${n.slice(1)} ${e.hops === 1 ? 'hop' : 'hops'} ${e.direction === 'received' ? 'from' : 'to'} ${first ? 'a sanctioned address' : 'one'}`;
}

/**
 * The example buttons. Returns null when none could be picked.
 * @param {object} ex pickExamples() result
 * @param {(hash: string) => void} onPick
 */
export function renderExamples(ex, onPick) {
  const btn = (key, title, e, data = {}) => h('li', null, h('button.example', { type: 'button', dataset: { example: key, hash: e.hash, hops: e.hops, ...data }, onclick: () => onPick(e.hash) },
    h('span.example-title', null, title),
    h('span.example-hash', null, F.shortHash(e.hash))));
  const items = ex.routes.map((e, i) => btn(i === 0 ? 'longest' : 'shorter', exampleTitle(e, i === 0), e, { direction: e.direction }));
  if (ex.control) items.push(btn('control', 'A control address with no route', ex.control));
  return items.length ? h('ul.examples', null, items) : null;
}

/** The intro for the query bar when it shows how the examples were picked. */
export const EXAMPLES_INTRO = 'Relate picked the example addresses with these statements, against the graph in this page. Each candidate was then checked with the route search, up to four hops. The hop count on a button is the shortest route in that direction whose dates fit, which is the answer the page opens on. The same address can have a shorter link through shared counterparties.';
