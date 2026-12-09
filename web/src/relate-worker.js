// relate-worker.js: a dedicated module worker that owns the Relate engine.
//
// Start it with `new Worker(new URL('./relate-worker.js', import.meta.url), { type: 'module' })`
// (db.js does this). The page never touches the engine; it posts requests and
// gets plain objects back, so a slow statement blocks only this thread, and the
// page can always `terminate()` the worker.
//
// Protocol
//   page -> worker  {id, op, args}
//   worker -> page  {id, ok: true, result}
//                   {id, ok: false, error: {name, message, kind, trap}}
//                   {id, progress: {phase, done, total}}            (during 'load')
// ops: init, load, stats, findAddress, suggest, pathsToFlagged, neighbourhood, query, liveMerge, __hang
//
// The engine files are resolved relative to this file (../vendor/relate/ by
// default), never from the site root, so the site works under a sub-path such
// as https://user.github.io/repo/.

import { GraphStore, InputError } from './graph-store.js';

let relate = null;
let isWasmTrap = () => false;
let store = null;
let dead = false; // set after a trap: the instance cannot be used again

async function init({ engineUrl } = {}) {
  if (relate) return { version: store.version(), initMs: 0 };
  const t0 = performance.now();
  const base = new URL(engineUrl ?? '../vendor/relate/', import.meta.url);
  const [mod, trap] = await Promise.all([
    import(new URL('relate.js', base).href),
    import(new URL('trap.js', base).href),
  ]);
  isWasmTrap = trap.isWasmTrap;
  await mod.default({ module_or_path: new URL('relate_bg.wasm', base) });
  relate = mod;
  store = new GraphStore(relate);
  const initMs = performance.now() - t0;
  return { version: store.version(), initMs };
}

async function load({ url, snapshot, batchSize }, id) {
  if (!store) throw new InputError('call init first');
  const t0 = performance.now();
  let fetchMs = 0, parseMs = 0, bytes = null;
  if (url) {
    const res = await fetch(url, { cache: 'default' });
    if (!res.ok) throw new InputError(`snapshot fetch failed: ${res.status} ${res.statusText}`);
    const text = await res.text();
    bytes = text.length;
    fetchMs = performance.now() - t0;
    const t1 = performance.now();
    snapshot = JSON.parse(text);
    parseMs = performance.now() - t1;
  }
  const result = store.load(snapshot, (progress) => self.postMessage({ id, progress }), { batchSize });
  return { ...result, meta: snapshot.meta, timings: { ...result.timings, fetchMs, parseMs, bytes } };
}

const ops = {
  init,
  load,
  stats: (a) => store.stats(a),
  findAddress: (a) => store.findAddress(a.hash, a),
  suggest: (a) => store.suggest(a.text, a),
  pathsToFlagged: (a) => store.pathsToFlagged(a.hash, a),
  neighbourhood: (a) => store.neighbourhood(a.hash, a),
  query: (a) => store.query(a.statement, a.params ?? null, a),
  // Writes what a live lookup read (the page fetched it; see src/live-lookup.js).
  liveMerge: (a) => store.liveMerge(a.payload, a),
  // Test hook: blocks this thread like a runaway statement would, so the page's
  // hard time budget (terminate + recreate) can be tested deterministically.
  __hang: ({ ms }) => { const end = performance.now() + ms; while (performance.now() < end); return { hungMs: ms }; },
};

self.onmessage = async (event) => {
  const { id, op, args = {} } = event.data ?? {};
  try {
    if (dead) throw Object.assign(new Error('engine trapped earlier; this worker must be replaced'), { trapped: true });
    const fn = ops[op];
    if (!fn) throw new InputError(`unknown op ${op}`);
    if (op !== 'init' && !store) throw new InputError('call init first');
    const result = await fn(args, id);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    const trap = !!err?.trapped || isWasmTrap(err);
    if (trap) dead = true;
    self.postMessage({
      id, ok: false,
      error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), kind: trap ? 'trap' : err?.kind ?? (err instanceof InputError ? 'input' : 'error'), trap },
    });
  }
};
