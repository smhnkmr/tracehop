// db.js: the page's client for the Relate database layer.
//
//   import * as db from './src/db.js';
//   await db.init();
//   await db.loadSnapshot('data/snapshot.json', (p) => console.log(p.phase, p.done, p.total));
//   const s = await db.stats();
//   const a = await db.findAddress(pasted);          // {valid, found, address, ...}
//   const r = await db.pathsToFlagged(pasted, { direction: 'either', maxHops: 4, k: 3 });
//   const n = await db.neighbourhood(pasted);
//
// Everything runs in a dedicated module worker (relate-worker.js) that owns the
// Relate WASM engine, so the page never freezes. Plain ES module, no build step.
//
// Time budget. Every call has a budget (`timeoutMs`). It is enforced twice:
//   1. soft: the engine's own statement timeout (RelateDb.setStatementTimeout,
//      present in @relate/relate-wasm 1.6.0) ends the statement and the store
//      stays usable; the call rejects with a TimeoutError (hard: false).
//   2. hard: if no answer arrives within budget + grace (the engine checks its
//      deadline only between units of work, and a trap or a bug could hang the
//      thread), the worker is terminated, a new one is started, the snapshot is
//      loaded again, and the call rejects with a TimeoutError (hard: true).
//      Calls queued behind it run once the new worker is ready.
//
// Live lookups. liveMerge() writes what a live lookup read into the loaded
// graph. The client keeps every merge that succeeded (`liveLog`), and a restart
// replays them, in order, after reloading the snapshot, so the session's live
// additions survive it. If a replay fails, the log is dropped and
// `lastRestart.liveLost` says how many lookups were lost, for the page to report.
// Calls are sent one at a time (the engine is single-threaded anyway), so a
// call's budget starts when it is sent, not while it waits in the queue.

export class TimeoutError extends Error {
  constructor(message, { hard }) { super(message); this.name = 'TimeoutError'; this.hard = hard; }
}
export class DbError extends Error {
  constructor(message, kind) { super(message); this.name = 'DbError'; this.kind = kind; }
}

const DEFAULTS = {
  workerUrl: new URL('./relate-worker.js', import.meta.url),
  engineUrl: undefined, // default: ../vendor/relate/ relative to the worker
  timeoutMs: 5000, // default budget for a query
  loadTimeoutMs: 180000, // budget for loading a snapshot
  graceMs: 2000, // minimum extra time before the hard kill (it is max(graceMs, budget / 2))
};

export class RelateClient {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.worker = null;
    this.nextId = 1;
    this.queue = [];
    this.inFlight = null;
    this.gate = false; // while starting or restarting, only internal requests are sent
    this.source = null; // what was loaded, so a restart can load it again
    this.state = 'idle'; // idle | starting | ready | loading | loaded | restarting | failed
    this.listeners = new Set();
    this.restarts = 0;
    this.info = null;
    this.liveLog = []; // payloads of the live merges that succeeded, replayed after a restart
    this.lastRestart = null; // {reason, liveReplayed, liveLost}
  }

  /** Subscribe to state changes: fn({state, restarts, reason}). Returns an unsubscribe function. */
  onState(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Starts the worker and the engine. Resolves to {version, initMs}. Safe to call more than once. */
  init() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          const info = await this.startWorker();
          this.setState('ready');
          return info;
        } catch (err) {
          this.initPromise = null;
          this.setState('failed', String(err?.message ?? err));
          throw err;
        } finally {
          this.gate = false;
          this.pump();
        }
      })();
    }
    return this.initPromise;
  }

  /**
   * Loads a snapshot into the engine.
   * @param {string|URL|object} snapshot a URL (fetched and parsed inside the worker,
   *   which keeps the page thread free) or an already-parsed snapshot object
   * @param {(p: {phase: 'addresses'|'flows', done: number, total: number}) => void} [onProgress]
   * @returns {Promise<{addresses, flows, meta, warnings, timings}>}
   */
  async loadSnapshot(snapshot, onProgress, { batchSize = 2000 } = {}) {
    await this.init();
    const args = typeof snapshot === 'string' || snapshot instanceof URL
      ? { url: new URL(snapshot, globalThis.location?.href).href }
      : { snapshot };
    this.source = { args: { ...args, batchSize }, onProgress };
    this.setState('loading');
    try {
      const result = await this.call('load', this.source.args, { timeoutMs: this.options.loadTimeoutMs, onProgress });
      this.setState('loaded');
      return result;
    } catch (err) {
      this.source = null;
      if (this.state === 'loading') this.setState('ready', String(err?.message ?? err));
      throw err;
    }
  }

  // stats, findAddress, pathsToFlagged and neighbourhood results also carry
  // `cypher`: [{statement, params, engineMs}], every statement that ran for the call.

  /** Header counts: addresses, flagged, hubs, controls, flows, USD, per-asset rows, time range, meta. */
  stats(opts = {}) { return this.call('stats', { ...opts }, opts); }
  /** {valid, found, hash, address, sentFlows, receivedFlows, counterparties, flaggedCounterparties} */
  findAddress(hash, opts = {}) { return this.call('findAddress', { hash, ...opts }, opts); }
  /** Addresses whose hash starts with, or label contains, `text` (at least 3 characters). */
  suggest(text, opts = {}) { return this.call('suggest', { text, ...opts }, opts); }
  /**
   * One shortest path to each of the k nearest flagged addresses.
   * @param {string} hash
   * @param {{direction?: 'either'|'sent'|'received', maxHops?: number, k?: number, timeoutMs?: number}} [opts]
   *   'sent': money from this address toward flagged; 'received': from flagged toward it.
   */
  pathsToFlagged(hash, opts = {}) { return this.call('pathsToFlagged', { hash, ...opts }, opts); }
  /** The address, up to `limit` counterparties (largest USD first) and every flow with each. */
  neighbourhood(hash, opts = {}) { return this.call('neighbourhood', { hash, ...opts }, opts); }
  /** Any statement, read-only unless {readOnly: false}, under the same time budget. */
  query(statement, params = null, opts = {}) { return this.call('query', { statement, params, ...opts }, opts); }
  /**
   * Adds one live lookup round (live-logic.buildMergePayload) to the graph, in
   * one transaction in the worker. Remembered for replay after a restart.
   * @returns {Promise<{at, centers, nodesCreated, flowsCreated, flowsReplaced, flowsKept, engineMs, cypher}>}
   */
  async liveMerge(payload, opts = {}) {
    const r = await this.call('liveMerge', { payload, ...opts }, { timeoutMs: 10000, ...opts });
    this.liveLog.push(payload);
    return r;
  }

  /** Ends the worker and rejects every waiting call. init() may be called again afterwards. */
  close() {
    this.worker?.terminate();
    this.worker = null;
    this.initPromise = null;
    this.source = null;
    this.liveLog = [];
    const err = new DbError('client closed', 'closed');
    for (const r of this.queue.splice(0)) r.reject(err);
    if (this.inFlight) { clearTimeout(this.inFlight.timer); this.inFlight.reject(err); this.inFlight = null; }
    this.setState('idle');
  }

  // ------------------------------------------------------------ internals

  setState(state, reason) {
    this.state = state;
    for (const fn of this.listeners) try { fn({ state, restarts: this.restarts, reason }); } catch { /* listener errors are not ours */ }
  }

  async startWorker() {
    this.gate = true;
    this.setState('starting');
    this.worker = new Worker(this.options.workerUrl, { type: 'module' });
    this.worker.onmessage = (e) => this.onMessage(e.data);
    this.worker.onerror = (e) => { e.preventDefault?.(); this.onWorkerError(e); };
    this.worker.onmessageerror = () => this.onWorkerError({ message: 'message could not be deserialised' });
    this.info = await this.call('init', { engineUrl: this.options.engineUrl?.toString() }, { timeoutMs: 60000, internal: true });
    return this.info;
  }

  call(op, args, { timeoutMs, onProgress, internal = false } = {}) {
    const budget = timeoutMs ?? this.options.timeoutMs;
    return new Promise((resolve, reject) => {
      if (!internal && !this.initPromise) { reject(new DbError('call init() first', 'state')); return; }
      const req = { id: this.nextId++, op, args: { ...args, timeoutMs: budget }, budget, onProgress, internal, resolve, reject };
      this.queue.push(req);
      this.pump();
    });
  }

  pump() {
    if (this.inFlight || !this.worker) return;
    const idx = this.gate ? this.queue.findIndex((r) => r.internal) : this.queue.length ? 0 : -1;
    if (idx < 0) return;
    const [req] = this.queue.splice(idx, 1);
    this.inFlight = req;
    req.timer = setTimeout(() => this.hardTimeout(req), req.budget + Math.max(this.options.graceMs, req.budget / 2));
    this.worker.postMessage({ id: req.id, op: req.op, args: req.args });
  }

  onMessage(msg) {
    const req = this.inFlight;
    if (!req || msg.id !== req.id) return; // a late answer from before a restart
    if (msg.progress) { try { req.onProgress?.(msg.progress); } catch { /* ignore */ } return; }
    clearTimeout(req.timer);
    this.inFlight = null;
    if (msg.ok) req.resolve(msg.result);
    else if (msg.error.kind === 'timeout') req.reject(new TimeoutError(`${req.op} exceeded its ${req.budget} ms budget (${msg.error.message})`, { hard: false }));
    else if (msg.error.trap) { req.reject(new DbError(`engine crashed: ${msg.error.message}`, 'trap')); this.restart('trap'); return; }
    else req.reject(new DbError(msg.error.message, msg.error.kind));
    this.pump();
  }

  onWorkerError(e) {
    const req = this.inFlight;
    this.inFlight = null;
    if (req) { clearTimeout(req.timer); req.reject(new DbError(`worker error: ${e?.message ?? 'unknown'}`, 'worker')); }
    // While starting, the rejected init request is enough: init()/restart() handle it.
    if (!this.gate) this.restart('worker error');
  }

  hardTimeout(req) {
    if (this.inFlight !== req) return;
    this.inFlight = null;
    if (req.op === 'init') { // the engine never came up: stop here rather than loop
      this.worker?.terminate();
      this.worker = null;
      req.reject(new TimeoutError(`engine did not start within ${req.budget} ms`, { hard: true }));
      return;
    }
    req.reject(new TimeoutError(`${req.op} exceeded its ${req.budget} ms budget; the engine was restarted`, { hard: true }));
    this.restart('hard timeout');
  }

  /**
   * Terminates the worker, starts a new one and loads the same snapshot again,
   * then replays this session's live merges.
   */
  restart(reason) {
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = (async () => {
      this.restarts++;
      this.setState('restarting', reason);
      this.worker?.terminate();
      this.worker = null;
      try {
        await this.startWorker();
        if (this.source) {
          this.setState('loading', 'reload after restart');
          await this.call('load', this.source.args, { timeoutMs: this.options.loadTimeoutMs, onProgress: this.source.onProgress, internal: true });
          const info = { reason, liveReplayed: 0, liveLost: 0 };
          if (this.liveLog.length) {
            try {
              for (const payload of this.liveLog) {
                await this.call('liveMerge', { payload }, { timeoutMs: 10000, internal: true });
                info.liveReplayed++;
              }
            } catch (err) {
              // A replay that fails rolls back on its own (one transaction per merge),
              // but earlier ones went in and later ones may build on it: start
              // once more from the bare snapshot, drop them all, and say so.
              info.liveLost = this.liveLog.length;
              info.liveReplayed = 0;
              info.liveError = String(err?.message ?? err);
              this.liveLog = [];
              this.worker?.terminate();
              this.worker = null;
              await this.startWorker();
              this.setState('loading', 'reload after restart');
              await this.call('load', this.source.args, { timeoutMs: this.options.loadTimeoutMs, onProgress: this.source.onProgress, internal: true });
            }
          }
          this.lastRestart = info;
          this.setState('loaded', `restarted (${reason})`);
        } else {
          this.setState('ready', `restarted (${reason})`);
        }
      } catch (err) {
        this.setState('failed', String(err?.message ?? err));
        for (const r of this.queue.splice(0)) r.reject(new DbError(`engine restart failed: ${err?.message ?? err}`, 'restart'));
      } finally {
        this.gate = false;
        this.restartPromise = null;
        this.pump();
      }
    })();
    return this.restartPromise;
  }
}

// A default client, for pages that want plain functions.
const defaultClient = new RelateClient();
export const client = defaultClient;
export const init = (...a) => defaultClient.init(...a);
export const loadSnapshot = (...a) => defaultClient.loadSnapshot(...a);
export const stats = (...a) => defaultClient.stats(...a);
export const findAddress = (...a) => defaultClient.findAddress(...a);
export const suggest = (...a) => defaultClient.suggest(...a);
export const pathsToFlagged = (...a) => defaultClient.pathsToFlagged(...a);
export const neighbourhood = (...a) => defaultClient.neighbourhood(...a);
export const query = (...a) => defaultClient.query(...a);
export const liveMerge = (...a) => defaultClient.liveMerge(...a);
export const onState = (...a) => defaultClient.onState(...a);
