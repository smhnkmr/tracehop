// Browser test: drives the real worker through src/db.js, runs test/suite.js,
// then tests the time budget (soft engine timeout, hard kill + restart) and a few
// documented engine claims. Opened by test/run-browser-test.mjs in headless Edge
// or Chrome; it POSTs its report to /__report. It can also be opened by hand.
//   ?quick=1  only start the engine, load the snapshot and run one path query

import { RelateClient, TimeoutError } from '../src/db.js';
import { runSuite } from './suite.js';

const params = new URLSearchParams(location.search);
const quick = params.has('quick');
const out = document.getElementById('out');
const statusEl = document.getElementById('status');
const lines = [];
const canReport = params.get('report') !== '0';
const beacon = (path, body) => { if (canReport) fetch(path, { method: 'POST', body, keepalive: true }).catch(() => {}); };
const log = (line) => { lines.push(line); out.textContent = lines.join('\n'); beacon('/__log', line); };
const ms = (t) => +t.toFixed(1);

async function main() {
  const report = { userAgent: navigator.userAgent, url: location.href, quick, timings: {}, checks: [], facts: {} };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok, detail }); log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

  const client = new RelateClient({ timeoutMs: 10000 });
  const states = [];
  client.onState((s) => states.push({ ...s, at: ms(performance.now()) }));

  // 1. engine start
  let t = performance.now();
  const info = await client.init();
  report.timings.engineInitWallMs = ms(performance.now() - t);
  report.timings.engineInitInWorkerMs = ms(info.initMs);
  report.engineVersion = info.version;
  log(`engine ${info.version}: init ${report.timings.engineInitWallMs} ms (wall, incl. worker start), ${report.timings.engineInitInWorkerMs} ms inside the worker`);

  // 2. snapshot load (fetched and parsed in the worker)
  const snapshotUrl = new URL('../test-data/synthetic-snapshot.json', location.href);
  let progressEvents = 0;
  t = performance.now();
  const batchSize = Number(params.get('batch') ?? 2000);
  const load = await client.loadSnapshot(snapshotUrl, () => { progressEvents++; }, { batchSize });
  report.timings.loadWallMs = ms(performance.now() - t);
  report.load = { addresses: load.addresses, flows: load.flows, warnings: load.warningCount, batchSize: load.batchSize, progressEvents, ...Object.fromEntries(Object.entries(load.timings).map(([k, v]) => [k, typeof v === 'number' ? ms(v) : v])) };
  log(`snapshot: ${load.addresses} addresses, ${load.flows} flows in ${report.timings.loadWallMs} ms wall; ${JSON.stringify(report.load)}`);

  // The reference data for the suite is fetched separately by the page.
  const [snapshot, expected] = await Promise.all([
    fetch(snapshotUrl).then((r) => r.json()),
    fetch(new URL('../test-data/synthetic-expected.json', location.href)).then((r) => r.json()),
  ]);
  const P = expected.hashes;
  check('snapshot loaded completely, with progress events', load.addresses === snapshot.addresses.length && load.flows === snapshot.flows.length && load.warningCount === 0 && progressEvents >= 4, `${progressEvents} progress events`);

  if (quick) {
    t = performance.now();
    const r = await client.pathsToFlagged(P.P4, { direction: 'either', maxHops: 4, k: 3 });
    report.timings.onePathQueryMs = ms(performance.now() - t);
    check('quick: planted S4 path found', r.paths.length === 1 && r.paths[0].hops === 3);
    report.passed = report.checks.filter((c) => c.ok).length;
    report.failed = report.checks.length - report.passed;
    return report;
  }

  // 3. the shared suite
  t = performance.now();
  const suite = await runSuite({ api: client, snapshot, expected, log });
  report.timings.suiteMs = ms(performance.now() - t);
  report.suite = { passed: suite.passed, failed: suite.failed };
  report.timings.queries = suite.timings;
  for (const r of suite.results) report.checks.push(r);

  // 4. time budget: soft timeout (engine statement timeout), the store stays usable
  t = performance.now();
  let soft = null;
  try {
    await client.query('MATCH (a:Address), (b:Address), (c:Address) RETURN count(*) AS n', null, { timeoutMs: 300 });
  } catch (e) { soft = e; }
  const softMs = ms(performance.now() - t);
  check('soft budget: a runaway statement ends with TimeoutError(hard=false)', soft instanceof TimeoutError && soft.hard === false, `${softMs} ms for a 300 ms budget: ${soft?.message}`);
  const afterSoft = await client.findAddress(P.P9);
  check('soft budget: the same engine answers the next call (no restart)', afterSoft.found && client.restarts === 0);
  report.timings.softTimeoutMs = softMs;

  // 5. time budget: hard kill. The test hook blocks the worker thread for 8 s,
  // like a statement that never checks its deadline. A path query is queued behind it.
  t = performance.now();
  const hang = client.call('__hang', { ms: 8000 }, { timeoutMs: 300 }).then(() => null, (e) => e);
  const queued = client.pathsToFlagged(P.P4, { direction: 'either', maxHops: 4, k: 3 });
  const hard = await hang;
  const hardMs = ms(performance.now() - t);
  check('hard budget: a hung worker is cut off with TimeoutError(hard=true)', hard instanceof TimeoutError && hard.hard === true, `${hardMs} ms for a 300 ms budget (+ 2000 ms grace)`);
  const queuedResult = await queued;
  const recoverMs = ms(performance.now() - t);
  check('hard budget: the queued call runs on a new worker with the snapshot reloaded', client.restarts === 1 && queuedResult.paths.length === 1 && queuedResult.paths[0].nodes.map((n) => n.hash).join() === [P.P4, P.A4, P.B4, P.F4].join(), `answered ${recoverMs} ms after the hang began`);
  const statsAfter = await client.stats();
  check('hard budget: the reloaded store is complete', statsAfter.addresses === snapshot.addresses.length && statsAfter.flows === snapshot.flows.length);
  report.timings.hardTimeoutMs = hardMs;
  report.timings.recoveryMs = recoverMs;
  report.states = states.map((s) => `${s.at}ms ${s.state}${s.reason ? ' (' + s.reason + ')' : ''}`);

  // 6. documented engine claims, checked in this browser. Last, because a trap restarts the worker.
  const fact = async (name, statement) => {
    try {
      const r = await client.query(statement, null, { timeoutMs: 3000 });
      report.facts[name] = { ok: true, rows: r.rows };
    } catch (e) {
      report.facts[name] = { ok: false, error: `${e.name}: ${e.message}`, kind: e.kind };
    }
    log(`fact  ${name}: ${JSON.stringify(report.facts[name])}`);
  };
  await fact('datetime()', 'RETURN datetime() AS now');
  await fact('randomUUID()', 'RETURN randomUUID() AS u');
  await fact('uuid() with no argument', 'RETURN uuid() AS u');
  await fact('{0,0} quantifier', "MATCH (a:Address {hash: '0x00'}) MATCH p = (a) (()-[:SENT]-()){0,0} ()-[:SENT]-(f) RETURN p");
  await fact('write refused under readOnly', 'CREATE (:Scratch)');
  report.facts.restartsAfterFacts = client.restarts;

  report.passed = report.checks.filter((c) => c.ok).length;
  report.failed = report.checks.length - report.passed;
  client.close();
  return report;
}

main().then(
  (report) => {
    statusEl.textContent = `${report.failed === 0 ? 'ALL PASSED' : 'FAILED'}: ${report.passed} passed, ${report.failed} failed`;
    log(`\n${statusEl.textContent}`);
    beacon('/__report', JSON.stringify(report));
  },
  (err) => {
    statusEl.textContent = `ERROR: ${err?.stack ?? err}`;
    log(statusEl.textContent);
    beacon('/__report', JSON.stringify({ error: String(err?.stack ?? err), failed: 1, passed: 0, checks: [] }));
  },
);
