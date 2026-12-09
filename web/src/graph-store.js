// The database layer proper: owns one Relate in-memory store and answers the
// page's questions with Cypher. It has no worker or DOM code, so the worker
// (relate-worker.js) and the Node test (test/node-test.mjs) run the same code.

import * as Q from './queries.js';
import { shapePath } from './flow-time.js';
import { publicLabel } from './label-policy.js';

const HASH_RE = /^0x[0-9a-f]{40}$/;
const DIRECTIONS = ['either', 'sent', 'received'];

export class InputError extends Error {
  constructor(message) { super(message); this.name = 'InputError'; }
}
export class EngineError extends Error {
  constructor(message, kind = 'cypher') { super(message); this.name = 'EngineError'; this.kind = kind; }
}

/** Lower-cases and checks a pasted address. Returns null when it is not a 40-hex address. */
export function normalizeHash(input) {
  const h = String(input ?? '').trim().toLowerCase();
  return HASH_RE.test(h) ? h : null;
}

export class GraphStore {
  /** @param {object} relate the loaded relate.js module (after init) */
  constructor(relate) {
    this.relate = relate;
    this.db = new relate.RelateDb();
    this.loaded = false;
    this.meta = null;
    this.lastTimings = null;
  }

  /**
   * Runs one statement; throws EngineError on an error envelope.
   * `trace`, if given, is an array that receives {statement, params, engineMs}
   * for the page's "how this was answered" view.
   */
  run(statement, params = null, { timeoutMs = 0, readOnly = false, trace = null } = {}) {
    this.db.setStatementTimeout(timeoutMs > 0 ? timeoutMs : 0);
    const text = readOnly
      ? this.db.execute(statement, params ? JSON.stringify(params) : null, { readOnly: true })
      : this.db.execute(statement, params ? JSON.stringify(params) : null);
    const env = JSON.parse(text);
    if (env.error) {
      const kind = /timed out/i.test(env.error) ? 'timeout' : 'cypher';
      throw new EngineError(env.error, kind);
    }
    trace?.push({ statement, params, engineMs: env.elapsed_ms });
    return env;
  }

  version() {
    return this.run("CALL dbms.components() YIELD name, versions WHERE name = 'Relate' RETURN versions[0] AS v").rows[0]?.v ?? null;
  }

  /**
   * Inserts a snapshot (SNAPSHOT_FORMAT.md). Batches of `batchSize` rows go in
   * through `UNWIND $rows` with one auto-committed statement per batch.
   * @param {object} snapshot parsed snapshot JSON
   * @param {(p: {phase: string, done: number, total: number}) => void} [onProgress]
   */
  load(snapshot, onProgress = () => {}, { batchSize = 2000 } = {}) {
    if (this.loaded) throw new InputError('a snapshot is already loaded; create a new store to load another');
    if (!snapshot || !Array.isArray(snapshot.addresses) || !Array.isArray(snapshot.flows)) throw new InputError('snapshot must have addresses[] and flows[]');
    if (snapshot.meta?.schemaVersion !== 1) throw new InputError(`unsupported snapshot schemaVersion ${snapshot.meta?.schemaVersion}`);
    const t0 = now();
    const warnings = [];

    // Addresses: normalise, de-duplicate (a duplicate would fail its whole batch
    // on the uniqueness constraint), attach the role labels.
    const seen = new Map();
    for (const a of snapshot.addresses) {
      const hash = normalizeHash(a.hash);
      if (!hash) { warnings.push(`skipped address with invalid hash ${String(a.hash).slice(0, 50)}`); continue; }
      if (seen.has(hash)) { warnings.push(`duplicate address ${hash} (kept the first)`); continue; }
      seen.set(hash, {
        hash, flagged: !!a.flagged, hop: a.hop ?? null, control: !!a.control, isContract: a.isContract ?? null,
        hub: !!a.hub, hubReason: a.hubReason ?? null, label: publicLabel(a.label, !!a.hub), tags: [], // label policy: no tags, names only for hubs
        expanded: !!a.expanded, truncated: !!a.truncated, txCount: a.txCount ?? null, tokenTransferCount: a.tokenTransferCount ?? null,
        labels: Q.roleLabels(a),
      });
    }
    const addresses = [...seen.values()];
    const flows = [];
    for (const f of snapshot.flows) {
      const from = normalizeHash(f.from), to = normalizeHash(f.to);
      if (!from || !to || !seen.has(from) || !seen.has(to) || from === to) { warnings.push(`skipped flow ${f.id}: endpoint missing or invalid`); continue; }
      const firstAt = isoSeconds(f.firstAt), lastAt = isoSeconds(f.lastAt);
      if (!firstAt || !lastAt) { warnings.push(`skipped flow ${f.id}: bad firstAt/lastAt`); continue; }
      flows.push({ id: f.id, from, to, asset: f.asset, amount: f.amount, usd: f.usd, count: f.count, firstAt, lastAt, txs: Array.isArray(f.txs) ? f.txs : [] });
    }
    const tPrep = now();

    try {
      for (const s of Q.SCHEMA) this.run(s);
      let done = 0;
      onProgress({ phase: 'addresses', done, total: addresses.length });
      for (let i = 0; i < addresses.length; i += batchSize) {
        const rows = addresses.slice(i, i + batchSize);
        this.run(Q.INSERT_ADDRESSES, { rows });
        done += rows.length;
        onProgress({ phase: 'addresses', done, total: addresses.length });
      }
      const tNodes = now();
      let created = 0;
      done = 0;
      onProgress({ phase: 'flows', done, total: flows.length });
      for (let i = 0; i < flows.length; i += batchSize) {
        const rows = flows.slice(i, i + batchSize);
        created += this.run(Q.INSERT_FLOWS, { rows }).stats.relationships_created ?? 0;
        done += rows.length;
        onProgress({ phase: 'flows', done, total: flows.length });
      }
      const tRels = now();
      if (created !== flows.length) warnings.push(`created ${created} relationships for ${flows.length} flows`);
      this.loaded = true;
      this.meta = snapshot.meta;
      this.lastTimings = { prepareMs: tPrep - t0, addressesMs: tNodes - tPrep, flowsMs: tRels - tNodes, totalMs: tRels - t0 };
      return { addresses: addresses.length, flows: created, warnings: warnings.slice(0, 50), warningCount: warnings.length, timings: this.lastTimings, batchSize };
    } catch (err) {
      this.db.reset(); // never leave a half-loaded graph behind
      throw err;
    }
  }

  requireLoaded() { if (!this.loaded) throw new InputError('no snapshot loaded'); }

  /** Counts for the page header, all computed by Relate. */
  stats({ timeoutMs = 5000 } = {}) {
    this.requireLoaded();
    const cypher = [];
    const a = this.run(Q.STATS_ADDRESSES, null, { timeoutMs, readOnly: true, trace: cypher }).rows[0];
    const byAsset = this.run(Q.STATS_FLOWS, null, { timeoutMs, readOnly: true, trace: cypher }).rows;
    const flows = byAsset.reduce((s, r) => s + r.flows, 0);
    const usd = byAsset.reduce((s, r) => s + r.usd, 0);
    const firstAt = byAsset.map((r) => r.firstAt).sort()[0] ?? null;
    const lastAt = byAsset.map((r) => r.lastAt).sort().at(-1) ?? null;
    const liveFlowsAdded = byAsset.reduce((s, r) => s + (r.liveAdded ?? 0), 0);
    const liveFlowsReplaced = byAsset.reduce((s, r) => s + (r.liveReplaced ?? 0), 0);
    return { ...a, flows, usd, firstAt, lastAt, liveFlowsAdded, liveFlowsReplaced, byAsset, meta: this.meta, cypher };
  }

  /** Whether a pasted address is in the snapshot, with its properties and degree. */
  findAddress(input, { timeoutMs = 3000 } = {}) {
    this.requireLoaded();
    const hash = normalizeHash(input);
    if (!hash) return { valid: false, found: false, hash: null, cypher: [] };
    const cypher = [];
    const row = this.run(Q.FIND_ADDRESS, { hash }, { timeoutMs, readOnly: true, trace: cypher }).rows[0];
    if (!row) return { valid: true, found: false, hash, cypher };
    const { address, ...degree } = row;
    return { valid: true, found: true, hash, address, ...degree, cypher };
  }

  /** Up to `limit` addresses whose hash starts with, or whose label contains, `text`. */
  suggest(text, { limit = 10, timeoutMs = 3000 } = {}) {
    this.requireLoaded();
    const t = String(text ?? '').trim().toLowerCase();
    if (t.length < 3) return [];
    const isHexPrefix = /^0x[0-9a-f]*$/.test(t);
    const params = { prefix: isHexPrefix ? t : '~', text: isHexPrefix ? '' : t, limit: clampInt(limit, 1, 50) };
    return this.run(Q.SUGGEST, params, { timeoutMs, readOnly: true }).rows.map((r) => r.address);
  }

  /**
   * Shortest paths from an address to flagged addresses, one per flagged
   * address, nearest first. See queries.pathsQuery for the Cypher.
   * @param {string} input address hash
   * @param {{direction?: 'either'|'sent'|'received', maxHops?: number, k?: number,
   *          requireTimeOrder?: boolean, timeoutMs?: number}} options
   *   requireTimeOrder (sent/received only): search only paths whose hops are in time order
   */
  pathsToFlagged(input, { direction = 'either', maxHops = 4, k = 3, requireTimeOrder = false, timeoutMs = 5000, candidates = 60 } = {}) {
    this.requireLoaded();
    const hash = normalizeHash(input);
    if (!hash) throw new InputError('not an Ethereum address (0x followed by 40 hex digits)');
    if (!DIRECTIONS.includes(direction)) throw new InputError(`direction must be one of ${DIRECTIONS.join(', ')}`);
    if (requireTimeOrder && direction === 'either') throw new InputError('requireTimeOrder needs direction "sent" or "received"');
    maxHops = clampInt(maxHops, 1, Q.MAX_HOPS_LIMIT);
    k = clampInt(k, 1, Q.MAX_K);
    const t0 = now();
    const cypher = [];
    const env = this.run(Q.pathsQuery(direction, maxHops, { requireTimeOrder: !!requireTimeOrder }), { hash, k, candidates: Math.max(k, clampInt(candidates, 1, 500)) }, { timeoutMs, readOnly: true, trace: cypher });
    const rows = env.rows;
    const byHops = {};
    for (const h of rows[0]?.hopList ?? []) byHops[h] = (byHops[h] ?? 0) + 1;
    return {
      hash, direction, maxHops, k, requireTimeOrder: !!requireTimeOrder,
      // every flagged address reachable within maxHops under the hub rule, by hop count
      reachableFlagged: rows[0]?.reachable ?? 0,
      reachableByHops: byHops,
      paths: rows.map((r) => shapePath(r, direction)),
      engineMs: env.elapsed_ms,
      totalMs: now() - t0,
      cypher, // [{statement, params, engineMs}]: exactly what ran
    };
  }

  /** The address, its counterparties (largest USD first, up to `limit`) and all flows with each. */
  neighbourhood(input, { limit = 50, timeoutMs = 3000 } = {}) {
    this.requireLoaded();
    const hash = normalizeHash(input);
    if (!hash) throw new InputError('not an Ethereum address (0x followed by 40 hex digits)');
    const cypher = [];
    const row = this.run(Q.NEIGHBOURHOOD, { hash, limit: clampInt(limit, 1, 1000) }, { timeoutMs, readOnly: true, trace: cypher }).rows[0];
    if (!row) return { hash, found: false, center: null, counterpartyCount: 0, counterparties: [], cypher };
    return { hash, found: true, ...row, truncated: row.counterpartyCount > row.counterparties.length, cypher };
  }

  /** Escape hatch for the page: any read-only statement, bounded by a timeout. */
  query(statement, params = null, { timeoutMs = 5000, readOnly = true } = {}) {
    const env = this.run(statement, params, { timeoutMs, readOnly });
    return { columns: env.columns, rows: env.rows, stats: env.stats, elapsedMs: env.elapsed_ms };
  }

  /**
   * Adds what one live lookup round read (live-logic.buildMergePayload) to the
   * loaded graph, in one explicit transaction: every statement commits
   * together, or, on any error, none does. See queries.LIVE_MERGE_* for the Cypher.
   * @param {{at: string, centers: object[], nodes: object[], flows: object[]}} payload
   * @returns {{at, centers, nodesCreated, flowsCreated, flowsReplaced, flowsKept, engineMs, cypher}}
   */
  liveMerge(payload, { timeoutMs = 10000 } = {}) {
    this.requireLoaded();
    const p = checkLivePayload(payload);
    const cypher = [];
    const opts = { timeoutMs };
    const t0 = now();
    const touched = [...new Set([...p.centers.map((c) => c.hash), ...p.nodes.map((n) => n.hash)])];
    this.db.begin();
    try {
      const before = new Map(this.run(Q.LIVE_EXISTING_ADDRESSES, { hashes: touched }, opts).rows.map((r) => [r.hash, r]));
      const flowsBefore = new Map(this.run(Q.LIVE_EXISTING_FLOWS, { flows: p.flows.map(({ id, from, to }) => ({ id, from, to })) }, opts).rows.map((r) => [r.id, r.count]));
      this.run(Q.LIVE_MERGE_CENTERS, { at: p.at, centers: p.centers }, { ...opts, trace: cypher });
      this.run(Q.LIVE_MERGE_COUNTERPARTIES, { at: p.at, nodes: p.nodes }, { ...opts, trace: cypher });
      const merged = this.run(Q.LIVE_MERGE_FLOWS, { at: p.at, flows: p.flows }, { ...opts, trace: cypher }).rows[0]?.flows ?? 0;
      if (merged !== p.flows.length) throw new EngineError(`only ${merged} of ${p.flows.length} flows found both their addresses; nothing was added`, 'live');
      const mismatched = this.run(Q.LIVE_CHECK_ROLES, { hashes: touched }, { ...opts, trace: cypher }).rows[0]?.mismatched ?? 0;
      if (mismatched) throw new EngineError(`${mismatched} addresses would have role labels that do not match their properties; nothing was added`, 'live');
      this.db.commit();
      const centers = p.centers.map((c) => ({ hash: c.hash, existed: !!before.get(c.hash)?.existed, wasExpanded: !!before.get(c.hash)?.expanded, hubBefore: before.get(c.hash)?.hub ?? null, hub: c.hub, hubReason: c.hubReason, expanded: c.expanded }));
      let flowsCreated = 0, flowsReplaced = 0, flowsKept = 0;
      for (const f of p.flows) {
        const had = flowsBefore.get(f.id);
        if (had === null || had === undefined) flowsCreated++;
        else if (f.count > had) flowsReplaced++;
        else flowsKept++;
      }
      return {
        at: p.at, centers,
        nodesCreated: touched.filter((h) => !before.get(h)?.existed).length,
        counterparties: p.nodes.length,
        counterpartiesExisting: p.nodes.filter((n) => before.get(n.hash)?.existed).length,
        flows: p.flows.length, flowsCreated, flowsReplaced, flowsKept,
        engineMs: now() - t0, cypher,
      };
    } catch (err) {
      try { this.db.rollback(); } catch { /* the transaction may already be gone */ }
      throw err;
    }
  }
}

/** Validates and normalises a live merge payload; throws InputError. */
function checkLivePayload(payload) {
  if (!payload || !Array.isArray(payload.centers) || !Array.isArray(payload.nodes) || !Array.isArray(payload.flows)) throw new InputError('live payload must have centers[], nodes[] and flows[]');
  const at = isoSeconds(payload.at);
  if (!at) throw new InputError('live payload needs a fetch time (at)');
  const hash = (h) => { const x = normalizeHash(h); if (!x) throw new InputError(`invalid address in live payload: ${String(h).slice(0, 50)}`); return x; };
  const str = (v) => (v === null || v === undefined ? null : String(v));
  const centers = payload.centers.map((c) => ({
    hash: hash(c.hash), profiled: !!c.profiled, isContract: c.isContract ?? null, label: publicLabel(str(c.label), !!c.hub), tags: [], // label policy: the hub decision was made earlier, from the live names and tags
    txCount: Number.isFinite(c.txCount) ? c.txCount : null, tokenTransferCount: Number.isFinite(c.tokenTransferCount) ? c.tokenTransferCount : null,
    hub: !!c.hub, hubReason: str(c.hubReason), expanded: !!c.expanded, truncated: !!c.truncated,
  }));
  const centerSet = new Set(centers.map((c) => c.hash));
  const nodes = payload.nodes.map((n) => {
    const hub = !!n.hub;
    return { hash: hash(n.hash), isContract: n.isContract ?? null, label: publicLabel(str(n.label), hub), tags: [], hub, hubReason: str(n.hubReason), labels: Q.roleLabels({ flagged: false, hub }) };
  }).filter((n) => !centerSet.has(n.hash));
  const flows = payload.flows.map((f) => {
    const from = hash(f.from), to = hash(f.to);
    if (from === to) throw new InputError(`live flow ${f.id} has the same sender and receiver`);
    const firstAt = isoSeconds(f.firstAt), lastAt = isoSeconds(f.lastAt);
    if (!firstAt || !lastAt) throw new InputError(`live flow ${f.id} has a bad firstAt/lastAt`);
    if (!['ETH', 'USDT', 'USDC', 'DAI'].includes(f.asset) && !/^[A-Z0-9]{1,12}$/.test(f.asset)) throw new InputError(`live flow ${f.id} has a bad asset`);
    const id = `${from}-${to}-${f.asset}`;
    return { id, from, to, asset: f.asset, amount: Number(f.amount), usd: Number(f.usd), count: Math.trunc(Number(f.count)), firstAt, lastAt, txs: Array.isArray(f.txs) ? f.txs.map(String).slice(0, 3) : [] };
  });
  if (new Set(flows.map((f) => f.id)).size !== flows.length) throw new InputError('live payload repeats a flow id');
  return { at, centers, nodes, flows };
}

/** ISO 8601 UTC at whole seconds ("2026-11-08T03:28:23Z"), so string order is time order. */
function isoSeconds(value) {
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z') : null;
}

function clampInt(v, lo, hi) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
