// The test suite, shared by the browser test (test/browser-test.js, which drives the
// worker through src/db.js) and the Node test (test/node-test.mjs, which drives
// src/graph-store.js directly). No DOM or Node APIs here.
//
// It checks the engine's answers against two independent sources:
//   1. the planted scenarios in test-data/synthetic-expected.json, whose answers
//      are fixed by construction (tools/make-synthetic.mjs);
//   2. a breadth-first search written in plain JavaScript below, over the
//      snapshot itself, applying the same rules (no hub or flagged node inside a
//      path, direction, hop bound).

/** Shortest hop count to every flagged address reachable from `start` under the path rules. */
export function referenceDistances(index, start, direction, maxHops) {
  const { byHash, out, inn } = index;
  const dist = new Map([[start, 0]]);
  const found = new Map();
  let frontier = [start];
  for (let d = 1; d <= maxHops && frontier.length; d++) {
    const next = [];
    for (const h of frontier) {
      const nbrs = new Set();
      if (direction !== 'received') for (const x of out.get(h) ?? []) nbrs.add(x);
      if (direction !== 'sent') for (const x of inn.get(h) ?? []) nbrs.add(x);
      for (const n of nbrs) {
        if (dist.has(n)) continue;
        dist.set(n, d);
        const a = byHash.get(n);
        if (a.flagged) { found.set(n, d); continue; }
        if (a.hub) continue;
        next.push(n);
      }
    }
    frontier = next;
  }
  return found;
}

/**
 * Shortest hop count to every flagged address over paths whose hops are in time
 * order, for 'sent' (money start -> flagged) or 'received' (flagged -> start).
 * Layered search keeping, per node and layer, the most permissive time:
 *   sent:     earliest moment the money can have arrived (a hop needs lastAt >= t,
 *             then t = max(t, firstAt));
 *   received: latest moment the money can still leave toward the start (walking
 *             outward against the money, a hop needs firstAt <= t, then t = min(t, lastAt)).
 */
export function referenceTimedDistances(index, start, direction, maxHops) {
  const { byHash, flowsFrom, flowsTo } = index;
  const sent = direction === 'sent';
  let layer = new Map([[start, sent ? -Infinity : Infinity]]);
  const found = new Map();
  for (let d = 1; d <= maxHops && layer.size; d++) {
    const next = new Map();
    for (const [u, t] of layer) {
      for (const f of (sent ? flowsFrom.get(u) : flowsTo.get(u)) ?? []) {
        const v = sent ? f.to : f.from;
        if (v === start) continue;
        const first = Date.parse(f.firstAt), last = Date.parse(f.lastAt);
        if (sent ? last < t : first > t) continue;
        const t2 = sent ? Math.max(t, first) : Math.min(t, last);
        const a = byHash.get(v);
        if (a.flagged) { if (!found.has(v)) found.set(v, d); continue; }
        if (a.hub) continue;
        if (!next.has(v) || (sent ? t2 < next.get(v) : t2 > next.get(v))) next.set(v, t2);
      }
    }
    layer = next;
  }
  return found;
}

export function indexSnapshot(snapshot) {
  const byHash = new Map(snapshot.addresses.map((a) => [a.hash, a]));
  const out = new Map(), inn = new Map(), flowsByPair = new Map(), flowsFrom = new Map(), flowsTo = new Map();
  const push = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
  for (const f of snapshot.flows) {
    (out.get(f.from) ?? out.set(f.from, new Set()).get(f.from)).add(f.to);
    (inn.get(f.to) ?? inn.set(f.to, new Set()).get(f.to)).add(f.from);
    push(flowsByPair, f.from + '>' + f.to, f);
    push(flowsFrom, f.from, f);
    push(flowsTo, f.to, f);
  }
  return { byHash, out, inn, flowsByPair, flowsFrom, flowsTo };
}

/**
 * @param {object} p
 * @param {object} p.api async methods: stats, findAddress, suggest, pathsToFlagged, neighbourhood
 * @param {object} p.snapshot the parsed synthetic snapshot
 * @param {object} p.expected the parsed synthetic-expected.json
 * @param {(line: string) => void} [p.log]
 */
export async function runSuite({ api, snapshot, expected, log = () => {} }) {
  const index = indexSnapshot(snapshot);
  const results = [];
  const timings = {};
  const short = (h) => (h ? h.slice(0, 6) + '..' + h.slice(-4) : String(h));
  const nameOf = Object.fromEntries(Object.entries(expected.hashes).map(([n, h]) => [h, n]));
  const label = (h) => nameOf[h] ?? short(h);
  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  };
  const timed = async (kind, fn) => {
    const t0 = performance.now();
    const r = await fn();
    (timings[kind] ??= []).push(performance.now() - t0);
    return r;
  };
  const allPaths = []; // every path returned, for the hub-rule check

  // --- stats
  const s = await timed('stats', () => api.stats());
  const want = {
    addresses: snapshot.addresses.length, flows: snapshot.flows.length,
    flagged: snapshot.addresses.filter((a) => a.flagged).length,
    hubs: snapshot.addresses.filter((a) => a.hub).length,
    controls: snapshot.addresses.filter((a) => a.control).length,
  };
  const gotStats = { addresses: s.addresses, flows: s.flows, flagged: s.flagged, hubs: s.hubs, controls: s.controls };
  record('stats counts match the snapshot', JSON.stringify(gotStats) === JSON.stringify(want), JSON.stringify(gotStats));
  const usd = snapshot.flows.reduce((t, f) => t + f.usd, 0);
  record('stats USD total matches the snapshot', Math.abs(s.usd - usd) < 1e-6 * usd, `${Math.round(s.usd)} vs ${Math.round(usd)}`);

  // --- findAddress / suggest / neighbourhood
  const P = expected.hashes;
  const f1 = await timed('findAddress', () => api.findAddress(P.P9));
  record('findAddress: planted P9 found with its degree', f1.found && f1.sentFlows === 4 && f1.receivedFlows === 1 && f1.counterparties === 3 && f1.flaggedCounterparties === 1, JSON.stringify({ found: f1.found, sent: f1.sentFlows, recv: f1.receivedFlows, cps: f1.counterparties, flaggedCps: f1.flaggedCounterparties }));
  const f2 = await timed('findAddress', () => api.findAddress('  ' + P.P9.toUpperCase().replace('0X', '0x') + ' '));
  record('findAddress: pasted hash is trimmed and lower-cased', f2.found && f2.hash === P.P9);
  const f3 = await timed('findAddress', () => api.findAddress('0x' + '12'.repeat(20)));
  record('findAddress: unknown address is valid but not found', f3.valid && !f3.found);
  const f4 = await api.findAddress('not an address');
  record('findAddress: malformed input is reported invalid', !f4.valid && !f4.found);
  const sg = await timed('suggest', () => api.suggest('0xbad0'));
  record('suggest: hash prefix finds the planted flagged addresses', sg.length > 0 && sg.every((a) => a.hash.startsWith('0xbad0') && a.flagged), `${sg.length} results`);
  const sgl = await timed('suggest', () => api.suggest('exchange 1'));
  record('suggest: label search is case-insensitive', sgl.some((a) => /exchange 1/i.test(a.label ?? '')), `${sgl.length} results`);
  // label policy: the source data has names and tags on non-hubs; none of them may come back
  const srcNames = [...new Set(snapshot.addresses.filter((a) => a.label && !a.hub).map((a) => a.label))];
  const srcTags = [...new Set(snapshot.addresses.flatMap((a) => a.tags ?? []))];
  record('label policy (precondition): the synthetic source data has non-hub names and tags to hide', srcNames.length > 10 && srcTags.length > 0 && snapshot.addresses.some((a) => a.label && !a.hub && a.flagged) && snapshot.addresses.some((a) => a.label && !a.hub && a.control), `${srcNames.length} names, ${srcTags.length} tags`);
  const shown = JSON.stringify([await api.findAddress(P.P9), await api.neighbourhood(P.P9), await api.neighbourhood(P.F9a), await api.pathsToFlagged(P.P9, { direction: 'either', maxHops: 4, k: 3 }), await api.pathsToFlagged(P.C1, { direction: 'either', maxHops: 4, k: 3 })]);
  record('label policy: an address whose source data has a label but is not a hub shows no name, and no tag, anywhere in its results', !srcNames.some((n) => shown.includes(n)) && !srcTags.some((t) => shown.includes(t)) && f1.address.label === null && f1.address.tags.length === 0, srcNames.filter((n) => shown.includes(n)).join());
  const named = await api.suggest('planted P9');
  record('label policy: searching a non-hub source name finds nothing', named.length === 0, `${named.length} results`);
  const hubSrc = snapshot.addresses.find((a) => a.hash === expected.hubs.HUB_A);
  const hubNow = await api.findAddress(expected.hubs.HUB_A);
  const hubNb = await api.neighbourhood(expected.hubs.HUB_A, { limit: 5 });
  record('label policy: the exchange name of a hub is still shown', !!hubSrc.label && hubNow.address.label === hubSrc.label && hubNb.center.label === hubSrc.label && hubNow.address.tags.length === 0, JSON.stringify([hubSrc.label, hubNow.address.label]));
  const nb = await timed('neighbourhood', () => api.neighbourhood(P.P9));
  const f9a = nb.counterparties.find((c) => c.address.hash === P.F9a);
  record('neighbourhood: P9 has 3 counterparties; F9a carries 3 flows both ways', nb.counterpartyCount === 3 && f9a?.flows.length === 3 && f9a.flows.some((f) => f.from === P.F9a) && f9a.flows.some((f) => f.from === P.P9));
  const nbh = await timed('neighbourhood', () => api.neighbourhood(expected.hubs.HUB_A, { limit: 25 }));
  const hubCps = new Set([...(index.out.get(expected.hubs.HUB_A) ?? []), ...(index.inn.get(expected.hubs.HUB_A) ?? [])]).size;
  record('neighbourhood: hub is truncated to the limit, total count exact', nbh.counterparties.length === 25 && nbh.truncated && nbh.counterpartyCount === hubCps, `${nbh.counterpartyCount} counterparties`);
  const nbm = await api.neighbourhood('0x' + '12'.repeat(20));
  record('neighbourhood: unknown address returns found=false', nbm.found === false);

  // --- planted cases
  for (const c of expected.cases) {
    const r = await timed(`paths.${c.direction}${c.requireTimeOrder ? '.timeOrdered' : ''}`, () => api.pathsToFlagged(c.address, { direction: c.direction, k: c.k, maxHops: c.maxHops ?? 4, requireTimeOrder: !!c.requireTimeOrder }));
    allPaths.push(...r.paths.map((p) => ({ p, query: c.address, direction: c.direction })));
    const problems = [];
    if (r.paths.length !== c.paths.length) problems.push(`expected ${c.paths.length} paths, got ${r.paths.length}: ${r.paths.map((p) => p.nodes.map((n) => label(n.hash)).join('>')).join(' | ')}`);
    c.paths.forEach((e, i) => {
      const got = r.paths[i];
      if (!got) return;
      const gotNodes = got.nodes.map((n) => n.hash);
      if (JSON.stringify(gotNodes) !== JSON.stringify(e.nodes)) problems.push(`path ${i}: nodes ${gotNodes.map(label).join('>')} != ${e.nodes.map(label).join('>')}`);
      if (got.hops !== e.nodes.length - 1) problems.push(`path ${i}: hops ${got.hops} != ${e.nodes.length - 1}`);
      if ('timeOrdered' in e && got.timeOrdered !== e.timeOrdered) problems.push(`path ${i}: timeOrdered ${got.timeOrdered} != ${e.timeOrdered}`);
      if ('equalRoutes' in e && (got.equalRoutes !== e.equalRoutes || got.equalRoutesCapped)) problems.push(`path ${i}: equalRoutes ${got.equalRoutes}${got.equalRoutesCapped ? ' (capped)' : ''} != ${e.equalRoutes}`);
      if ('bottleneckUsd' in e && got.bottleneckUsd !== e.bottleneckUsd) problems.push(`path ${i}: bottleneckUsd ${got.bottleneckUsd} != ${e.bottleneckUsd}`);
      if (e.flowsPerHop) {
        const fph = got.steps.map((h) => h.flows.length);
        if (JSON.stringify(fph) !== JSON.stringify(e.flowsPerHop)) problems.push(`path ${i}: flows per hop ${JSON.stringify(fph)} != ${JSON.stringify(e.flowsPerHop)}`);
      }
    });
    record(`case ${c.name} [${c.direction}, k=${c.k}${c.maxHops ? `, maxHops=${c.maxHops}` : ''}${c.requireTimeOrder ? ', requireTimeOrder' : ''}]`, problems.length === 0, problems.join('; '));
  }
  {
    let refused = null;
    try { await api.pathsToFlagged(P.P1, { direction: 'either', requireTimeOrder: true }); } catch (e) { refused = e; }
    record('requireTimeOrder is refused for direction "either"', !!refused && /requireTimeOrder/.test(refused.message), refused?.message ?? 'not refused');
  }

  // --- directed variants differ, on the planted addresses
  {
    const pick = async (h, d) => (await api.pathsToFlagged(h, { direction: d, k: 3 })).paths.map((p) => p.nodes.map((n) => label(n.hash)).join('>'));
    const p5s = await pick(P.P5, 'sent'), p5r = await pick(P.P5, 'received'), p5e = await pick(P.P5, 'either');
    record('directed variants: P5 sent and received are disjoint and their union is "either"',
      p5s.every((x) => !p5r.includes(x)) && [...p5s, ...p5r].sort().join() === [...p5e].sort().join(), `sent ${p5s} | received ${p5r} | either ${p5e}`);
  }

  // --- probes: compare with the reference BFS in every direction
  const probes = [...new Set([...expected.probes, ...Object.values(P)])];
  let probeMismatch = [];
  let probeRuns = 0;
  for (const h of probes) {
    for (const d of ['either', 'sent', 'received']) {
      const ref = referenceDistances(index, h, d, 4);
      const refHops = [...ref.values()].sort((a, b) => a - b);
      const r = await timed(`paths.${d}`, () => api.pathsToFlagged(h, { direction: d, k: 5, maxHops: 4 }));
      probeRuns++;
      allPaths.push(...r.paths.map((p) => ({ p, query: h, direction: d })));
      const gotHops = r.paths.map((p) => p.hops);
      const problems = [];
      if (JSON.stringify(gotHops) !== JSON.stringify(refHops.slice(0, 5))) problems.push(`hops ${JSON.stringify(gotHops)} vs reference ${JSON.stringify(refHops.slice(0, 5))}`);
      if (r.reachableFlagged !== ref.size) problems.push(`reachable ${r.reachableFlagged} vs reference ${ref.size}`);
      const refByHops = {};
      for (const x of ref.values()) refByHops[x] = (refByHops[x] ?? 0) + 1;
      if (JSON.stringify(r.reachableByHops) !== JSON.stringify(refByHops)) problems.push(`byHops ${JSON.stringify(r.reachableByHops)} vs ${JSON.stringify(refByHops)}`);
      for (const p of r.paths) if (ref.get(p.target.hash) !== p.hops) problems.push(`path to ${short(p.target.hash)} has ${p.hops} hops, reference ${ref.get(p.target.hash)}`);
      if (problems.length) probeMismatch.push(`${label(h)} ${d}: ${problems.join('; ')}`);
    }
  }
  record(`reference BFS agrees on ${probeRuns} probe queries (hop counts, reachable counts, per-target distance)`, probeMismatch.length === 0, probeMismatch.slice(0, 5).join(' || '));

  // --- requireTimeOrder: compare with the time-aware reference; every path must also pass the JS flag
  probeMismatch = [];
  probeRuns = 0;
  let notFlaggedOrdered = 0;
  for (const h of probes) {
    for (const d of ['sent', 'received']) {
      const ref = referenceTimedDistances(index, h, d, 4);
      const refHops = [...ref.values()].sort((a, b) => a - b);
      const r = await timed(`paths.${d}.timeOrdered`, () => api.pathsToFlagged(h, { direction: d, k: 5, maxHops: 4, requireTimeOrder: true }));
      probeRuns++;
      allPaths.push(...r.paths.map((p) => ({ p, query: h, direction: d })));
      notFlaggedOrdered += r.paths.filter((p) => p.timeOrdered !== true).length;
      const problems = [];
      if (JSON.stringify(r.paths.map((p) => p.hops)) !== JSON.stringify(refHops.slice(0, 5))) problems.push(`hops ${JSON.stringify(r.paths.map((p) => p.hops))} vs reference ${JSON.stringify(refHops.slice(0, 5))}`);
      if (r.reachableFlagged !== ref.size) problems.push(`reachable ${r.reachableFlagged} vs reference ${ref.size}`);
      for (const p of r.paths) if (ref.get(p.target.hash) !== p.hops) problems.push(`path to ${short(p.target.hash)} has ${p.hops} hops, reference ${ref.get(p.target.hash)}`);
      if (problems.length) probeMismatch.push(`${label(h)} ${d}: ${problems.join('; ')}`);
    }
  }
  record(`requireTimeOrder: time-aware reference agrees on ${probeRuns} probe queries`, probeMismatch.length === 0, probeMismatch.slice(0, 5).join(' || '));
  record('requireTimeOrder: every path it returns passes the JavaScript time-order check', notFlaggedOrdered === 0, `${notFlaggedOrdered} paths not flagged in order`);

  // --- every returned path obeys the path rules
  {
    const bad = [];
    for (const { p, query, direction } of allPaths) {
      const hs = p.nodes.map((n) => n.hash);
      if (hs[0] !== query) bad.push(`starts at ${short(hs[0])} not ${short(query)}`);
      if (!index.byHash.get(hs.at(-1))?.flagged) bad.push(`ends at unflagged ${short(hs.at(-1))}`);
      for (const m of hs.slice(1, -1)) {
        const a = index.byHash.get(m);
        if (a.hub) bad.push(`passes through hub ${short(m)} (query ${short(query)})`);
        if (a.flagged) bad.push(`passes through flagged ${short(m)}`);
      }
      if (new Set(hs).size !== hs.length) bad.push('repeats a node');
      p.steps.forEach((st, i) => {
        if (st.from !== hs[i] || st.to !== hs[i + 1]) bad.push('step endpoints out of order');
        if (st.flows.length === 0) bad.push(`hop ${i} has no flows`);
        // every flow listed must exist, and match the query direction
        const expectFlows = [
          ...(direction !== 'received' ? index.flowsByPair.get(hs[i] + '>' + hs[i + 1]) ?? [] : []),
          ...(direction !== 'sent' ? index.flowsByPair.get(hs[i + 1] + '>' + hs[i]) ?? [] : []),
        ];
        const gotIds = st.flows.map((f) => f.id).sort().join();
        const wantIds = expectFlows.map((f) => f.id).sort().join();
        if (gotIds !== wantIds) bad.push(`hop ${i} of ${short(query)} ${direction}: flows ${gotIds} != ${wantIds}`);
      });
    }
    record(`all ${allPaths.length} returned paths obey the rules (no hub or flagged node inside, start/end right, every parallel flow present)`, bad.length === 0, bad.slice(0, 5).join('; '));
  }

  const summary = {};
  for (const [k, v] of Object.entries(timings)) {
    const sorted = [...v].sort((a, b) => a - b);
    summary[k] = { n: v.length, minMs: +sorted[0].toFixed(1), medianMs: +sorted[Math.floor(sorted.length / 2)].toFixed(1), maxMs: +sorted.at(-1).toFixed(1) };
  }
  const failed = results.filter((r) => !r.ok).length;
  return { passed: results.length - failed, failed, results, timings: summary };
}
