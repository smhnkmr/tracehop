// The investigator's tools, run by the page against the Relate database in the
// tab. Each call returns what is sent back to the model (`result`), the Cypher
// that ran (for the query bar), a row count, and the addresses and arrows to
// highlight on the canvas. A bad call throws ToolError; the page sends its
// message back to the model as a tool result with is_error: true.
//
// `access` is the database: {findAddress, neighbourhood, pathsToFlagged, query}
// (src/db.js in the page). `lookup(hash, {signal})` reads an address live and
// adds it to the graph; the page supplies it, and this module enforces the
// lookup budget.

import { CYPHER_ROW_CAP, LOOKUP_BUDGET, TOOL_RESULT_CHARS, checkToolInput } from './investigator-spec.js';
import { CHECK_FLOWS } from './investigator-check.js';

export class ToolError extends Error {
  constructor(message) { super(message); this.name = 'ToolError'; }
}

const HASH = /^0x[0-9a-f]{40}$/;
const short = (h) => (h && h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const edgeIds = (a, b) => [`${a}>${b}`, `${b}>${a}`];
const round2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x);

function hashOf(x) {
  const h = String(x ?? '').trim().toLowerCase();
  if (!HASH.test(h)) throw new ToolError(`${String(x).slice(0, 60)} is not an Ethereum address (0x followed by 40 hex digits).`);
  return h;
}

const flowBrief = (f) => ({
  id: f.id, from: f.from, to: f.to, asset: f.asset, amount: f.amount, usd: Math.round(f.usd ?? 0), count: f.count,
  firstAt: f.firstAt, lastAt: f.lastAt, txs: f.txs ?? [], ...(f.live ? { live: true } : {}),
});

const addressBrief = (a) => ({
  address: a.hash, label: a.label ?? null, sanctioned: !!a.flagged, hub: !!a.hub, ...(a.hub && a.hubReason ? { hubReason: a.hubReason } : {}),
  expanded: !!a.expanded, truncated: !!a.truncated, ...(a.liveLookedUp ? { lookedUpLive: true } : {}),
});

/** In words, for the step list: what a call is about to do. */
export function describeCall(name, input, { liveHost = 'eth.blockscout.com' } = {}) {
  const i = input ?? {};
  const dir = { received: 'money received from a sanctioned address', sent: 'money sent to a sanctioned address', shared: 'shared counterparties with a sanctioned address' };
  switch (name) {
    case 'trace': return `Trace routes for ${dir[i.direction] ?? 'routes'} from ${short(i.address)}, up to ${plural(i.max_hops, 'hop')}`;
    case 'describe_address': return `Describe ${short(i.address)}: its flags and largest counterparties`;
    case 'flows_between': return `List the flows between ${short(i.a)} and ${short(i.b)}`;
    case 'read_cypher': return 'Run a read-only Cypher query';
    case 'lookup_address': return `Look up ${short(i.address)} live on ${liveHost}`;
    case 'submit_findings': return `Check ${plural(i.findings?.length ?? 0, 'finding')} against the graph`;
    default: return `Call ${name}`;
  }
}

/** Shrinks a result until its JSON fits TOOL_RESULT_CHARS, saying so in the result. */
export function fitResult(result, max = TOOL_RESULT_CHARS) {
  let text = JSON.stringify(result);
  if (text.length <= max) return text;
  const r = structuredClone(result);
  const lists = ['rows', 'routes', 'flows', 'largestSentTo', 'largestReceivedFrom'].filter((k) => Array.isArray(r[k]));
  for (const route of r.routes ?? []) for (const leg of route.legs ?? []) for (const f of leg.flows ?? []) delete f.txs;
  r.note = 'Shortened to fit: some rows, or transaction hashes, were left out.';
  text = JSON.stringify(r);
  while (text.length > max && lists.some((k) => r[k].length > 1)) {
    for (const k of lists) if (r[k].length > 1) r[k] = r[k].slice(0, Math.ceil(r[k].length / 2));
    text = JSON.stringify(r);
  }
  return text.length <= max ? text : JSON.stringify({ note: 'The result was too long to send and was cut.', text: text.slice(0, max - 200) });
}

/**
 * @param {{access: object, lookup?: Function, budget?: number, liveHost?: string}} o
 * @returns {{run(name, input, {signal}): Promise<{result, cypher, rows, highlight, summary}>, lookupsUsed: number}}
 */
export function createTools({ access, lookup = null, budget = LOOKUP_BUDGET }) {
  let used = 0;

  async function found(address) {
    const f = await access.findAddress(address);
    if (!f.valid) throw new ToolError('Not an Ethereum address.');
    if (!f.found) throw new ToolError(`${f.hash} is not in the graph.`);
    return f;
  }

  const tools = {
    async trace({ address, direction, max_hops: maxHops }) {
      const h = hashOf(address);
      const f = await found(h);
      const cypher = [...(f.cypher ?? []).map((c) => ({ ...c, title: `Investigator: is ${short(h)} in the graph?` }))];
      let res, fits = null;
      if (direction === 'shared') {
        res = await access.pathsToFlagged(h, { direction: 'either', maxHops, k: 3 });
        cypher.push(...res.cypher.map((c) => ({ ...c, title: `Investigator: shared counterparties of ${short(h)}, up to ${plural(maxHops, 'hop')}` })));
      } else {
        res = await access.pathsToFlagged(h, { direction, maxHops, k: 3, requireTimeOrder: true });
        cypher.push(...res.cypher.map((c) => ({ ...c, title: `Investigator: ${direction} routes from ${short(h)} whose dates fit, up to ${plural(maxHops, 'hop')}` })));
        if (res.paths.length) fits = true;
        else {
          res = await access.pathsToFlagged(h, { direction, maxHops, k: 3 });
          cypher.push(...res.cypher.map((c) => ({ ...c, title: `Investigator: any ${direction} route from ${short(h)}, because none had dates that fit` })));
          fits = res.paths.length ? false : null;
        }
      }
      const routes = res.paths.map((p) => ({
        hops: p.hops,
        datesFit: direction === 'shared' ? 'not_applicable' : p.timeOrdered === true ? 'fit' : 'do_not_fit',
        // several routes of this length: this is the strongest (largest smallest hop in USD)
        ...(p.equalRoutes > 1 ? { equalRoutes: p.equalRoutes, ...(p.equalRoutesCapped ? { equalRoutesAtLeast: true } : {}) } : {}),
        addresses: p.nodes.map(addressBrief),
        legs: p.steps.map((s) => ({ from: s.from, to: s.to, flows: s.flows.map(flowBrief) })),
      }));
      const nodes = [...new Set(res.paths.flatMap((p) => p.nodes.map((n) => n.hash)))];
      return {
        result: {
          address: h, direction, maxHops, sanctionedReachable: res.reachableFlagged,
          ...(direction === 'shared' ? {} : { datesFit: fits === true ? 'fit' : fits === false ? 'do_not_fit' : null }),
          routes,
          ...(routes.length ? {} : { note: `No ${direction} route to a sanctioned address within ${plural(maxHops, 'hop')} in this snapshot.` }),
        },
        cypher,
        rows: routes.length,
        highlight: { nodes: nodes.length ? nodes : [h], edges: res.paths.flatMap((p) => p.steps.flatMap((s) => edgeIds(s.from, s.to))) },
        summary: routes.length ? `${plural(routes.length, 'route')}${direction === 'shared' ? '' : fits ? ', the dates fit' : ', the dates do not fit'}` : 'no route',
      };
    },

    async describe_address({ address }) {
      const h = hashOf(address);
      const f = await access.findAddress(h);
      if (!f.valid) throw new ToolError('Not an Ethereum address.');
      const cypher = (f.cypher ?? []).map((c) => ({ ...c, title: `Investigator: describe ${short(h)}` }));
      if (!f.found) return { result: { address: h, inGraph: false }, cypher, rows: 0, highlight: { nodes: [], edges: [] }, summary: 'not in the graph' };
      const nb = await access.neighbourhood(h, { limit: 40 });
      cypher.push(...(nb.cypher ?? []).map((c) => ({ ...c, title: `Investigator: largest counterparties of ${short(h)}` })));
      const sideOf = (cp, way) => cp.flows.filter((x) => (way === 'sent' ? x.from === h : x.to === h));
      const top = (way) => nb.counterparties
        .map((cp) => ({ cp, flows: sideOf(cp, way) }))
        .filter((x) => x.flows.length)
        .map((x) => ({ ...addressBrief(x.cp.address), usd: Math.round(x.flows.reduce((s, y) => s + (y.usd ?? 0), 0)), assets: [...new Set(x.flows.map((y) => y.asset))] }))
        .sort((a, b) => b.usd - a.usd)
        .slice(0, 6);
      const a = f.address;
      const largestSentTo = top('sent'), largestReceivedFrom = top('received');
      return {
        result: {
          ...addressBrief(a), inGraph: true, isContract: !!a.isContract, control: !!a.control,
          flowsSent: f.sentFlows, flowsReceived: f.receivedFlows, counterparties: f.counterparties, sanctionedCounterparties: f.flaggedCounterparties,
          largestSentTo, largestReceivedFrom,
          note: 'Counterparties are ranked by approximate USD over the flows in this snapshot, among its 40 largest counterparties.',
        },
        cypher,
        rows: largestSentTo.length + largestReceivedFrom.length,
        highlight: { nodes: [h, ...largestSentTo.map((x) => x.address), ...largestReceivedFrom.map((x) => x.address)], edges: [...largestSentTo, ...largestReceivedFrom].flatMap((x) => edgeIds(h, x.address)) },
        summary: `${plural(f.counterparties, 'counterparty', 'counterparties')}${a.flagged ? ', on the sanctions list' : ''}${a.hub ? ', a hub' : ''}`,
      };
    },

    async flows_between({ a, b }) {
      const x = hashOf(a), y = hashOf(b);
      const r = await access.query(CHECK_FLOWS, { a: x, b: y });
      const flows = r.rows.map(flowBrief);
      return {
        result: { a: x, b: y, flows, ...(flows.length ? {} : { note: 'No flow between these two addresses in the graph.' }) },
        cypher: [{ statement: CHECK_FLOWS, params: { a: x, b: y }, engineMs: r.elapsedMs, title: `Investigator: flows between ${short(x)} and ${short(y)}` }],
        rows: flows.length,
        highlight: { nodes: [x, y], edges: edgeIds(x, y) },
        summary: plural(flows.length, 'flow'),
      };
    },

    async read_cypher({ statement, params_json: paramsJson }) {
      const s = String(statement ?? '').trim();
      if (!s) throw new ToolError('The statement is empty.');
      if (s.length > 4000) throw new ToolError('The statement is longer than 4,000 characters.');
      let params;
      try { params = JSON.parse(paramsJson || '{}'); } catch { throw new ToolError('params_json is not valid JSON.'); }
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ToolError('params_json must be a JSON object.');
      let r;
      try {
        r = await access.query(s, params, { timeoutMs: 5000 });
      } catch (err) {
        const msg = String(err?.message ?? err);
        if (/AccessMode|read access mode/i.test(msg)) throw new ToolError('Refused: this database is read-only here, so statements that change the graph are not allowed.');
        if (err?.name === 'TimeoutError') throw new ToolError('The query ran past its 5 second limit and was stopped. Add a LIMIT or narrow the MATCH.');
        throw new ToolError(`Relate could not run it: ${msg.slice(0, 500)}`);
      }
      const rows = r.rows.slice(0, CYPHER_ROW_CAP);
      const text = JSON.stringify(rows);
      const seen = [...new Set(text.match(/0x[0-9a-f]{40}/g) ?? [])].slice(0, 50);
      return {
        result: { columns: r.columns, rows, totalRows: r.rows.length, ...(r.rows.length > CYPHER_ROW_CAP ? { note: `Only the first ${CYPHER_ROW_CAP} of ${r.rows.length} rows are shown.` } : {}) },
        cypher: [{ statement: s, params, engineMs: r.elapsedMs, title: 'Investigator: a read-only query the model wrote' }],
        rows: r.rows.length,
        highlight: { nodes: seen, edges: [] },
        summary: plural(r.rows.length, 'row'),
      };
    },

    async lookup_address({ address }, { signal }) {
      const h = hashOf(address);
      const f = await found(h);
      const a = f.address;
      if (a.expanded) throw new ToolError(`${h} was already read in full (expanded), so a lookup would add nothing.`);
      if (a.liveLookedUp) throw new ToolError(`${h} was already looked up live in this session.`);
      if (!lookup) throw new ToolError('Live lookup is not available on this page.');
      if (used >= budget) throw new ToolError(`The lookup budget for this investigation is used up (${used} of ${budget}). Finish with what the graph holds.`);
      used++;
      const r = await lookup(h, { signal });
      const m = r.merged;
      return {
        result: {
          address: h, requests: r.requests, lookupsLeft: budget - used,
          ...(m ? { addressesAdded: m.nodesCreated, flowsAdded: m.flowsCreated, flowsReplaced: m.flowsReplaced, flowsKept: m.flowsKept } : { addressesAdded: 0, flowsAdded: 0, note: 'The lookup found nothing above the thresholds to add.' }),
          note2: 'Use trace, describe_address or flows_between to read what was added.',
        },
        cypher: (m?.cypher ?? []).map((c) => ({ ...c, title: `Investigator: add the live lookup of ${short(h)} to the graph` })),
        rows: m ? m.nodesCreated + m.flowsCreated : 0,
        highlight: { nodes: [h], edges: [] },
        summary: m ? `${plural(r.requests, 'request')}, added ${plural(m.nodesCreated, 'address', 'addresses')} and ${plural(m.flowsCreated, 'flow')}` : `${plural(r.requests, 'request')}, nothing to add`,
      };
    },
  };

  return {
    /** Runs one call. Checks the input against its schema first. */
    async run(name, input, { signal } = {}) {
      const ok = checkToolInput(name, input);
      if (!ok.ok) throw new ToolError(ok.error);
      const fn = tools[name];
      if (!fn) throw new ToolError(`No tool named ${name}.`);
      const t0 = performance.now();
      const out = await fn(input, { signal });
      return { ...out, text: fitResult(out.result), ms: performance.now() - t0 };
    },
    get lookupsUsed() { return used; },
  };
}
