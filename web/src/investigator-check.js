// Checks the investigator's findings against the graph, deterministically,
// before the page shows them. No model is involved: each typed claim is looked
// up with read-only Cypher (and, for an absence, the page's own path search).
//
//   route           every consecutive pair has a SENT flow the right way (sent:
//                   outward, received: inward, shared: either way); every address
//                   between the ends is :Transit (not a hub, not on the list);
//                   the far end is on the list; the hop count matches; and the
//                   claimed date fit matches flow-time.timeOrdered, the rule the
//                   page uses (shared routes have no date fit to claim)
//   flow            a flow from -> to in that asset exists; its amount is within
//                   AMOUNT_TOLERANCE; its first and last dates (UTC) are the ones
//                   claimed; a claimed transaction hash is one of those stored
//   attribute       the address's flag has the claimed value
//   absence         the page's own path query, with no date condition, finds no
//                   route within that hop limit in that direction
//   interpretation  not checked
//
// `access` is {query(statement, params), pathsToFlagged(hash, options)}: src/db.js
// in the page, a GraphStore in the Node tests.

import { timeOrdered } from './flow-time.js';

/** Amounts match when they differ by at most 0.5% of the stored amount or 0.01 units, whichever is larger. */
export const AMOUNT_TOLERANCE = { relative: 0.005, absolute: 0.01 };
export const amountMatches = (claimed, actual) => Math.abs(claimed - actual) <= Math.max(AMOUNT_TOLERANCE.relative * Math.abs(actual), AMOUNT_TOLERANCE.absolute);

export const CHECK_ADDRESSES = `UNWIND $hashes AS h
MATCH (a:Address {hash: h})
RETURN a.hash AS hash, a.flagged AS flagged, a.hub AS hub, a.expanded AS expanded, a.truncated AS truncated,
  'Transit' IN labels(a) AS transit`;

export const CHECK_FLOWS = `MATCH (x:Address {hash: $a})-[s:SENT]-(y:Address {hash: $b})
RETURN startNode(s).hash AS from, endNode(s).hash AS to, s.id AS id, s.asset AS asset, s.amount AS amount,
  s.usd AS usd, s.count AS count, s.firstAt AS firstAt, s.lastAt AS lastAt, s.txs AS txs
ORDER BY from, asset`;

const HASH = /^0x[0-9a-f]{40}$/;
const norm = (h) => String(h ?? '').trim().toLowerCase();
const short = (h) => (h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h);
const day = (iso) => (iso ? String(iso).slice(0, 10) : null);
const edgeIds = (a, b) => [`${a}>${b}`, `${b}>${a}`];

function recorder(access) {
  const cypher = [];
  return {
    cypher,
    async query(statement, params, title) {
      const r = await access.query(statement, params);
      cypher.push({ statement, params, engineMs: r.elapsedMs ?? null, title });
      return r.rows;
    },
    async paths(hash, opts, title) {
      const r = await access.pathsToFlagged(hash, opts);
      for (const c of r.cypher ?? []) cypher.push({ ...c, title });
      return r;
    },
  };
}

async function addresses(rec, hashes) {
  const rows = await rec.query(CHECK_ADDRESSES, { hashes }, 'Check: the addresses a finding names');
  return new Map(rows.map((r) => [r.hash, r]));
}

async function flowsBetween(rec, a, b) {
  return rec.query(CHECK_FLOWS, { a, b }, `Check: flows between ${short(a)} and ${short(b)}`);
}

async function checkRoute(c, rec) {
  const checks = [];
  const hs = (c.addresses ?? []).map(norm);
  const evidence = { nodes: hs, edges: hs.slice(1).flatMap((x, i) => edgeIds(hs[i], x)) };
  const add = (ok, text) => checks.push({ ok, text });
  if (hs.length < 2 || hs.some((x) => !HASH.test(x))) { add(false, 'A route needs at least two full addresses.'); return { checks, evidence }; }
  if (new Set(hs).size !== hs.length) add(false, 'The route visits an address twice.');
  add(c.hops === hs.length - 1, `It has ${hs.length - 1} ${hs.length === 2 ? 'hop' : 'hops'}${c.hops === hs.length - 1 ? ', as claimed' : `, not ${c.hops}`}.`);
  if (hs.length - 1 > 6) add(false, 'Routes have at most 6 hops.');
  const info = await addresses(rec, hs);
  const missing = hs.filter((x) => !info.has(x));
  if (missing.length) { add(false, `Not in the graph: ${missing.map(short).join(', ')}.`); return { checks, evidence }; }
  const far = info.get(hs.at(-1));
  add(!!far.flagged, far.flagged ? `${short(far.hash)}, at the far end, is on the sanctions list.` : `${short(far.hash)}, at the far end, is not on the sanctions list.`);
  for (const x of hs.slice(1, -1)) {
    const a = info.get(x);
    if (!a.transit) add(false, `${short(x)} is ${a.hub ? 'a hub' : 'on the sanctions list'}, and a route never passes through ${a.hub ? 'a hub' : 'a listed address'}.`);
  }
  if (hs.length > 2 && hs.slice(1, -1).every((x) => info.get(x).transit)) add(true, 'Every address between the ends is an ordinary address, not a hub.');
  const hops = [];
  let linked = true;
  for (let i = 0; i < hs.length - 1; i++) {
    const flows = await flowsBetween(rec, hs[i], hs[i + 1]);
    hops.push({ flows });
    const right = c.direction === 'shared' ? flows : flows.filter((f) => (c.direction === 'sent' ? f.from === hs[i] && f.to === hs[i + 1] : f.from === hs[i + 1] && f.to === hs[i]));
    if (!right.length) {
      linked = false;
      add(false, c.direction === 'shared' ? `No flow between ${short(hs[i])} and ${short(hs[i + 1])}.`
        : c.direction === 'sent' ? `No flow from ${short(hs[i])} to ${short(hs[i + 1])}.` : `No flow from ${short(hs[i + 1])} to ${short(hs[i])}.`);
    }
  }
  if (linked) add(true, c.direction === 'shared' ? 'Each pair of neighbours on it has a flow between them.' : `Each leg has a flow in the ${c.direction === 'sent' ? 'outward' : 'inward'} direction.`);
  if (c.direction === 'shared') {
    add(c.dates_fit === 'not_applicable', c.dates_fit === 'not_applicable' ? 'Shared routes have no date order, as claimed.' : 'A shared route has no date order to fit.');
  } else if (linked) {
    const fit = timeOrdered(hops, hs, c.direction);
    const actual = fit === true ? 'fit' : fit === false ? 'do_not_fit' : null;
    add(actual === c.dates_fit, actual === c.dates_fit ? `The dates ${actual === 'fit' ? 'fit' : 'do not fit'}, as claimed.` : `The dates ${actual === 'fit' ? 'fit' : 'do not fit'}, not as claimed.`);
  }
  return { checks, evidence };
}

async function checkFlow(c, rec) {
  const checks = [];
  const from = norm(c.from), to = norm(c.to), asset = String(c.asset ?? '').trim().toUpperCase();
  const evidence = { nodes: [from, to], edges: [`${from}>${to}`] };
  const add = (ok, text) => checks.push({ ok, text });
  if (!HASH.test(from) || !HASH.test(to)) { add(false, 'A flow needs two full addresses.'); return { checks, evidence }; }
  const flows = (await flowsBetween(rec, from, to)).filter((f) => f.from === from && f.to === to && String(f.asset).toUpperCase() === asset);
  if (!flows.length) { add(false, `No ${asset || 'such'} flow from ${short(from)} to ${short(to)} in the graph.`); return { checks, evidence }; }
  const f = flows[0];
  add(true, `A ${asset} flow from ${short(from)} to ${short(to)} exists.`);
  add(amountMatches(c.amount, f.amount), amountMatches(c.amount, f.amount) ? `Its amount is ${f.amount} ${asset}.` : `Its amount is ${f.amount} ${asset}, not ${c.amount}.`);
  add(day(f.firstAt) === c.first_date, day(f.firstAt) === c.first_date ? `Its first transfer was on ${day(f.firstAt)}.` : `Its first transfer was on ${day(f.firstAt)}, not ${c.first_date}.`);
  add(day(f.lastAt) === c.last_date, day(f.lastAt) === c.last_date ? `Its last transfer was on ${day(f.lastAt)}.` : `Its last transfer was on ${day(f.lastAt)}, not ${c.last_date}.`);
  const tx = norm(c.tx_hash);
  if (tx) {
    const has = (f.txs ?? []).map(norm).includes(tx);
    add(has, has ? 'The transaction hash is one of those stored for it.' : 'The transaction hash is not one of those stored for it.');
  }
  return { checks, evidence: { ...evidence, flows: [f.id] } };
}

const ATTR = { sanctioned: 'flagged', hub: 'hub', expanded: 'expanded', truncated: 'truncated' };
const ATTR_WORDS = { sanctioned: ['is on the sanctions list', 'is not on the sanctions list'], hub: ['is a hub', 'is not a hub'], expanded: ['was read in full (expanded)', 'was not read in full (not expanded)'], truncated: ['had more transfers than were read (truncated)', 'is not truncated'] };

async function checkAttribute(c, rec) {
  const hash = norm(c.address);
  const evidence = { nodes: [hash], edges: [] };
  if (!HASH.test(hash)) return { checks: [{ ok: false, text: 'The claim needs a full address.' }], evidence };
  const a = (await addresses(rec, [hash])).get(hash);
  if (!a) return { checks: [{ ok: false, text: `${short(hash)} is not in the graph.` }], evidence };
  const actual = !!a[ATTR[c.attribute]];
  const [yes, no] = ATTR_WORDS[c.attribute];
  return { checks: [{ ok: actual === c.value, text: `${short(hash)} ${actual ? yes : no}${actual === c.value ? ', as claimed' : ''}.` }], evidence };
}

async function checkAbsence(c, rec) {
  const hash = norm(c.address);
  const evidence = { nodes: [hash], edges: [] };
  if (!HASH.test(hash)) return { checks: [{ ok: false, text: 'The claim needs a full address.' }], evidence };
  if (!(await addresses(rec, [hash])).has(hash)) return { checks: [{ ok: false, text: `${short(hash)} is not in the graph.` }], evidence };
  const direction = c.direction === 'shared' ? 'either' : c.direction;
  const r = await rec.paths(hash, { direction, maxHops: c.max_hops, k: 1 }, `Check: any ${c.direction} route within ${c.max_hops} hops`);
  const none = r.paths.length === 0;
  const route = r.paths[0];
  if (route) { evidence.nodes = route.nodes.map((n) => n.hash); evidence.edges = route.steps.flatMap((s) => edgeIds(s.from, s.to)); }
  return { checks: [{ ok: none, text: none ? `The path search finds no ${c.direction} route within ${c.max_hops} ${c.max_hops === 1 ? 'hop' : 'hops'}.` : `The path search finds a ${c.direction} route of ${route.hops} ${route.hops === 1 ? 'hop' : 'hops'}, to ${short(route.target.hash)}.` }], evidence };
}

const CHECKERS = { route: checkRoute, flow: checkFlow, attribute: checkAttribute, absence: checkAbsence };

/**
 * Checks one finding. Never throws for a bad claim: an error while checking makes it "not_confirmed".
 * @returns {Promise<{status: 'confirmed'|'not_confirmed'|'unchecked', checks: Array<{ok, text}>, evidence: {nodes: string[], edges: string[]}, cypher: object[]}>}
 */
export async function checkFinding(finding, access) {
  const c = finding?.claim ?? {};
  const fn = CHECKERS[c.type];
  if (!fn) return { status: 'unchecked', checks: [], evidence: { nodes: [], edges: [] }, cypher: [] };
  const rec = recorder(access);
  try {
    const { checks, evidence } = await fn(c, rec);
    return { status: checks.length && checks.every((x) => x.ok) ? 'confirmed' : 'not_confirmed', checks, evidence, cypher: rec.cypher };
  } catch (err) {
    return { status: 'not_confirmed', checks: [{ ok: false, text: `The check could not run: ${err?.message ?? err}` }], evidence: { nodes: [], edges: [] }, cypher: rec.cypher };
  }
}

/** Checks every finding, one after another (the database runs one statement at a time). */
export async function checkFindings(findings, access) {
  const results = [];
  for (const f of findings ?? []) results.push({ finding: f, ...(await checkFinding(f, access)) });
  const count = (s) => results.filter((r) => r.status === s).length;
  return { results, confirmed: count('confirmed'), notConfirmed: count('not_confirmed'), unchecked: count('unchecked') };
}
