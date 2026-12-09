// The read-only query console: any Cypher, run by Relate in this page, with
// presets that show what the graph can answer. Results render as a table.

import { h, fill } from './dom.js';
import * as F from './format.js';

export const MAX_ROWS = 200;

export const PRESETS = [
  {
    id: 'most-counterparties',
    name: 'Sanctioned addresses with the most counterparties',
    statement: `MATCH (f:Flagged)-[:SENT]-(c:Address)
RETURN f.hash AS address, f.label AS label,
  count(DISTINCT c) AS counterparties
ORDER BY counterparties DESC
LIMIT 10`,
  },
  {
    id: 'largest-into-flagged',
    name: 'Largest flows into sanctioned addresses',
    statement: `MATCH (a:Address)-[s:SENT]->(f:Flagged)
RETURN a.hash AS sender, f.hash AS recipient, s.asset AS asset,
  s.amount AS amount, round(s.usd) AS usd, s.count AS transfers,
  s.firstAt AS first, s.lastAt AS last
ORDER BY s.usd DESC
LIMIT 15`,
  },
  {
    id: 'two-hops',
    name: 'Two hops from a sanctioned address, through an ordinary address',
    statement: `// :Transit marks ordinary addresses: not on the list, not a hub.
// x trades with m, m trades with a sanctioned address f,
// and x has no direct link to any sanctioned address.
MATCH (f:Flagged)-[:SENT]-(m:Transit)-[:SENT]-(x:Transit)
WHERE NOT EXISTS { (x)-[:SENT]-(:Flagged) }
RETURN x.hash AS address, x.label AS label,
  count(DISTINCT m) AS via, count(DISTINCT f) AS sanctioned
ORDER BY via DESC, address
LIMIT 15`,
  },
  {
    id: 'roles',
    name: 'Addresses by role',
    statement: `MATCH (a:Address)
RETURN CASE
    WHEN a.flagged THEN 'On the sanctions list'
    WHEN a.control THEN 'Control address'
    WHEN a.hub THEN 'Hub: ' + a.hubReason
    ELSE 'Ordinary address'
  END AS role,
  count(*) AS addresses
ORDER BY addresses DESC`,
  },
  {
    id: 'hubs-near-flagged',
    name: 'Hubs that trade with the most sanctioned addresses',
    statement: `// Why paths may not pass through hubs: one exchange
// links many sanctioned addresses to everyone else.
MATCH (h:Hub)-[:SENT]-(f:Flagged)
WHERE h <> f
RETURN h.hash AS hub, h.label AS label, h.hubReason AS reason,
  count(DISTINCT f) AS sanctionedCounterparties
ORDER BY sanctionedCounterparties DESC
LIMIT 10`,
  },
  {
    id: 'by-asset',
    name: 'Money by asset',
    statement: `MATCH ()-[s:SENT]->()
RETURN s.asset AS asset, count(s) AS flows,
  sum(s.count) AS transfers, round(sum(s.usd)) AS usd,
  min(s.firstAt) AS earliest, max(s.lastAt) AS latest
ORDER BY usd DESC`,
  },
];

const HASH = /^0x[0-9a-f]{40}$/;
const TX = /^0x[0-9a-f]{64}$/;

function short(v, max = 160) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function describeEntity(v) {
  if (v.kind === 'node') {
    const p = v.properties ?? {};
    return `(:${(v.labels ?? []).join(':')} ${p.hash ? F.shortHash(p.hash) : '#' + v.id}${p.label ? ` “${p.label}”` : ''})`;
  }
  if (v.kind === 'relationship') {
    const p = v.properties ?? {};
    return `[:${v.type}${p.asset ? ` ${F.amount(p.amount, p.asset)}` : ''}]`;
  }
  // a projected address map, such as a {.hash, .label} map from a path query
  if (typeof v.hash === 'string' && HASH.test(v.hash)) return `${F.shortHash(v.hash)}${v.label ? ` “${v.label}”` : ''}`;
  return null;
}

/** One table cell for any value Relate returns. */
export function cell(v) {
  if (v === null || v === undefined) return h('td.v-null', null, 'null');
  if (typeof v === 'number') return h('td.v-num', null, Number.isInteger(v) ? F.count(v) : new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 }).format(v));
  if (typeof v === 'boolean') return h('td.v-bool', null, String(v));
  if (typeof v === 'string') {
    if (HASH.test(v)) return h('td.v-hash', null, h('a', { href: F.addressUrl(v), target: '_blank', rel: 'noopener noreferrer', title: `${v}\nOpen on Blockscout (new tab)` }, F.shortHash(v)));
    if (TX.test(v)) return h('td.v-hash', null, h('a', { href: F.txUrl(v), target: '_blank', rel: 'noopener noreferrer', title: 'Open transaction on Blockscout (new tab)' }, F.shortHash(v)));
    return h('td', { title: v.length > 160 ? v : null }, short(v));
  }
  if (Array.isArray(v)) {
    const ents = v.map((x) => (x && typeof x === 'object' ? describeEntity(x) : null));
    if (v.length && ents.every(Boolean)) return h('td.v-json', { title: JSON.stringify(v).slice(0, 2000) }, ents.join(v.every((x) => x.kind !== 'relationship' && !x.kind) ? ' > ' : ' '));
    return h('td.v-json', { title: JSON.stringify(v) }, short(v));
  }
  if (typeof v === 'object') {
    const e = describeEntity(v);
    return h('td.v-json', { title: JSON.stringify(v) }, e ?? short(v));
  }
  return h('td', null, String(v));
}

export function resultTable(r, maxRows = MAX_ROWS) {
  const rows = r.rows.slice(0, maxRows);
  return h('div.table-wrap', { tabindex: '0', role: 'region', 'aria-label': 'Query results' },
    h('table.data', null,
      h('thead', null, h('tr', null, r.columns.map((c) => h('th', { scope: 'col' }, c)))),
      h('tbody', null, rows.map((row) => h('tr', null, r.columns.map((c) => cell(row[c])))))));
}

function errorText(err) {
  if (err?.name === 'TimeoutError') {
    return err.hard
      ? 'The query ran past its time limit, so the engine was stopped and is restarting with the same snapshot. This takes a few seconds.'
      : 'The query ran past its time limit and was stopped. The data is still loaded. Add a LIMIT, or narrow the MATCH.';
  }
  const msg = String(err?.message ?? err);
  if (/AccessMode|read access mode/i.test(msg)) return 'This console is read-only, so statements that change the graph, such as CREATE, SET or DELETE, are refused.';
  return null;
}

/**
 * Wires the console inside `root`.
 * @param {HTMLElement} root the #console section
 * @param {{query: Function}} db
 * @returns {{open(statement: string, params?: object|null): void, run(): Promise<void>}}
 */
export function setupConsole(root, db, { timeoutMs = 8000 } = {}) {
  const ta = root.querySelector('#cy');
  const pa = root.querySelector('#cy-params');
  const out = root.querySelector('#cy-out');
  const status = root.querySelector('#cy-status');
  const runBtn = root.querySelector('#cy-run');
  const presets = root.querySelector('#cy-presets');
  let seq = 0;

  for (const p of PRESETS) {
    presets.append(h('li', null, h('button.btn.btn-preset', {
      type: 'button', dataset: { preset: p.id },
      onclick: () => { ta.value = p.statement; pa.value = ''; run(); },
    }, p.name)));
  }

  async function run() {
    const statement = ta.value.trim();
    if (!statement) { status.textContent = 'Type a Cypher statement first, or pick one above.'; return; }
    let params = null;
    if (pa.value.trim()) {
      try { params = JSON.parse(pa.value); } catch {
        status.textContent = 'The parameters are not valid JSON. Write them like {"hash": "0x…"}.';
        root.dataset.state = 'error';
        return;
      }
    }
    const mine = ++seq;
    runBtn.disabled = true;
    root.dataset.state = 'running';
    status.textContent = 'Running…';
    const t0 = performance.now();
    try {
      const r = await db.query(statement, params, { timeoutMs });
      if (mine !== seq) return;
      const rt = performance.now() - t0;
      const shown = Math.min(r.rows.length, MAX_ROWS);
      status.textContent = `${F.plural(r.rows.length, 'row')} in ${F.ms(r.elapsedMs)} inside Relate (${F.ms(rt)} round trip from this page).` +
        (r.rows.length > MAX_ROWS ? ` Showing the first ${F.count(shown)}.` : '');
      fill(out, r.rows.length ? resultTable(r) : h('p.muted', null, 'The statement ran and returned no rows.'));
      root.dataset.state = 'done';
      root.dataset.rows = String(r.rows.length);
    } catch (err) {
      if (mine !== seq) return;
      const plain = errorText(err);
      status.textContent = plain ?? 'Relate could not run this statement.';
      fill(out, plain ? null : h('pre.code.code-error', null, String(err?.message ?? err)));
      root.dataset.state = 'error';
    } finally {
      if (mine === seq) runBtn.disabled = false;
    }
  }

  runBtn.addEventListener('click', run);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); }
  });

  return {
    run,
    open(statement, params = null) {
      ta.value = statement;
      pa.value = params ? JSON.stringify(params, null, 2) : '';
      root.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
      ta.focus({ preventScroll: true });
    },
  };
}
