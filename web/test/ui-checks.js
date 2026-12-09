// UI checks for index.html, run inside the real page by test/run-browser-test.mjs
// (--suite ui) through the DevTools protocol:
//   import('./test/ui-checks.js').then((m) => m.runUiChecks({ mode: 'synthetic' }))
// They drive the page the way a person would (type, click, read the DOM) and
// compare what is shown with test-data/synthetic-expected.json. Console errors
// are collected by the runner, not here.
//
// mode 'synthetic': the full set, against the planted scenarios.
// mode 'real': the page loaded data/snapshot.json; checks the header against
//   the file itself and runs each example button.

import * as db from '../src/db.js'; // the page's own client: same module URL, same instance

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 20000, interval = 20, what = 'condition' } = {}) {
  const end = performance.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

function readResult() {
  const r = $('#results .result');
  if (!r) return { status: null, paths: [] };
  return {
    status: r.dataset.status,
    heading: $('h2', r)?.textContent ?? '',
    text: r.textContent,
    notices: $$('[data-notice]', r).map((n) => n.dataset.notice),
    paths: $$('.path', r).map((p) => ({
      hops: Number(p.dataset.hops),
      nodes: $$('.station', p).map((s) => s.dataset.hash),
      hopItems: $$('.hop', p).length,
      flowsPerHop: $$('.hop', p).map((h) => $$('.flow', h).length),
      timeOrdered: p.dataset.timeOrdered,
      timeOrderText: $('.time-order', p)?.textContent ?? '',
    })),
    compare: Object.fromEntries($$('.compare-btn', r).map((b) => [b.dataset.direction, Number(b.dataset.hops)])),
    cypher: $$('.answered pre.code', r).map((p) => p.textContent),
  };
}

/** Waits until a new result has been rendered and the page is idle. */
async function nextResult(before, what) {
  await waitFor(() => $('#results').dataset.run !== before && !$('#results').hasAttribute('aria-busy'), { what: `result of ${what}` });
  return readResult();
}

async function setOptions({ direction = 'either', hops = 4, ordered = false } = {}) {
  const radio = $(`#search-form input[name="direction"][value="${direction}"]`);
  if (!radio.checked) radio.click(); // a real click: fires change, the page enables or disables the time-order box
  const sel = $('#hops');
  if (sel.value !== String(hops)) { sel.value = String(hops); sel.dispatchEvent(new Event('change', { bubbles: true })); }
  const box = $('#ordered');
  if (box.checked !== ordered && !box.disabled) box.click();
}

async function search(text, opts) {
  await setOptions(opts);
  const q = $('#q');
  q.value = text;
  q.dispatchEvent(new Event('input', { bubbles: true }));
  const before = $('#results').dataset.run;
  $('#search-btn').click();
  return nextResult(before, text);
}

async function click(el, what) {
  const before = $('#results').dataset.run;
  el.click();
  return nextResult(before, what);
}

export async function runUiChecks({ mode = 'synthetic' } = {}) {
  const checks = [];
  const facts = {};
  const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); };
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, `threw: ${e?.message ?? e}`); } };
  const t0 = performance.now();

  await waitFor(() => ['ready', 'failed'].includes(document.body.dataset.state), { timeout: 180000, what: 'the page to load' });
  facts.loadedMs = Math.round(performance.now() - t0);
  check('page loads the snapshot and reaches "ready"', document.body.dataset.state === 'ready', $('#load-error')?.textContent ?? '');
  if (document.body.dataset.state !== 'ready') return { checks, facts };

  const snapshotUrl = mode === 'real' ? 'data/snapshot.json' : 'test-data/synthetic-snapshot.json';
  const snapshot = await fetch(snapshotUrl).then((r) => r.json());
  const stat = (k) => $(`[data-stat="${k}"]`);
  const num = (k) => Number((stat(k)?.textContent ?? '').replace(/[^0-9]/g, ''));

  // ---------------------------------------------------------------- header
  await step('header', async () => {
    const want = { addresses: snapshot.addresses.length, flows: snapshot.flows.length, flagged: snapshot.addresses.filter((a) => a.flagged).length };
    const got = { addresses: num('addresses'), flows: num('flows'), flagged: num('flagged') };
    check('header counts (addresses, flows, flagged) match the snapshot file', JSON.stringify(got) === JSON.stringify(want), { got, want });
    const sd = stat('snapshot-date'), ld = stat('list-date');
    check('header shows the snapshot date and the sanctions list date from meta',
      sd?.getAttribute('datetime') === snapshot.meta.generatedAt && ld?.getAttribute('datetime') === snapshot.meta.sanctions.listUpdatedAt
      && sd.textContent.includes(snapshot.meta.generatedAt.slice(0, 4)) && ld.textContent.includes(snapshot.meta.sanctions.listUpdatedAt.slice(0, 4)),
      `${sd?.textContent} / ${ld?.textContent}`);
    const banner = !$('#banner-synthetic').hidden;
    check(mode === 'real' ? 'no synthetic-data banner on the real snapshot' : 'synthetic-data banner is visible', mode === 'real' ? !banner : banner);
    facts.header = $('#loaded').textContent.replace(/\s+/g, ' ').trim();
  });

  // ---------------------------------------------------------------- examples
  await step('examples', async () => {
    const one = $('[data-example="one-hop"]'), multi = $('[data-example="multi-hop"]'), ctl = $('[data-example="control"]');
    check('three example buttons were picked from the loaded graph', !!(one && multi && ctl), $$('[data-example]').map((b) => b.dataset.example).join(', '));
    facts.examples = {};
    if (one) {
      await setOptions({ direction: 'sent', hops: 2 }); // the example must reset these
      const r = await click(one, 'one-hop example');
      facts.examples.oneHop = { hash: one.dataset.hash, hops: r.paths.map((p) => p.hops), compare: r.compare };
      check('example "one hop": a path of one hop, starting at the example address',
        r.status === 'paths' && r.paths[0]?.hops === 1 && r.paths[0].nodes[0] === one.dataset.hash
        && $('#search-form').elements.direction.value === 'either' && $('#hops').value === '4', r.paths.map((p) => p.hops));
    }
    if (multi) {
      const r = await click(multi, 'multi-hop example');
      facts.examples.multiHop = { hash: multi.dataset.hash, hops: r.paths.map((p) => p.hops), compare: r.compare };
      check('example "hops away": nearest path has the advertised hop count (2 or more)',
        r.status === 'paths' && r.paths[0]?.hops >= 2 && r.paths[0].hops === Number(multi.dataset.hops) && r.paths[0].nodes.length === r.paths[0].hops + 1, r.paths.map((p) => p.hops));
    }
    if (ctl) {
      const r = await click(ctl, 'control example');
      facts.examples.control = { hash: ctl.dataset.hash, status: r.status, compare: r.compare };
      check('example "control": no path, and the page says "No path in this snapshot"', r.status === 'none' && /No path in this snapshot/.test(r.heading) && r.notices.includes('control'), r.heading);
    }
  });

  // ---------------------------------------------------------------- wording
  await step('wording', async () => {
    const text = document.body.innerText;
    // Our own words only: third-party explorer labels, table cells and code are data.
    const own = document.body.cloneNode(true);
    for (const el of own.querySelectorAll('[hidden], script, .name, .data-label, .path-target-label, .suggestion-label, td, pre, code, textarea')) el.remove();
    const banned = own.textContent.match(/\b(risk scores?|risk ratings?|ratings?|tainted|dirty|criminal|suspicious)\b/gi);
    check('no banned wording in the page\'s own text (no score, rating, "tainted", "dirty", "criminal", "suspicious")', !banned, banned?.join(', ') ?? '');
    check('the page says a path is not proof, and nearness is not evidence of wrongdoing',
      /could have moved along that route, not that they did/.test(text) && /not evidence of wrongdoing/.test(text));
    check('the list is called the US Treasury (OFAC) sanctions list', /US Treasury \(OFAC\) sanctions list/.test(text));
    check('"What this does and does not show" is rendered from meta.limitations',
      $('#about-title')?.tagName === 'H2' && $$('.limits li').length === (snapshot.meta.limitations ?? []).length && $$('.limits li').length > 0, `${$$('.limits li').length} items`);
  });

  if (mode === 'real') {
    await step('real: flagged and hub states', async () => {
      // a flagged address with no flows, and a flagged hub, chosen from the file
      const deg = new Map();
      for (const f of snapshot.flows) { deg.set(f.from, (deg.get(f.from) ?? 0) + 1); deg.set(f.to, (deg.get(f.to) ?? 0) + 1); }
      const lonely = snapshot.addresses.find((a) => a.flagged && !deg.get(a.hash));
      if (lonely) {
        const r = await search(lonely.hash);
        check('real: a flagged address with no flows says so', r.notices.includes('flagged') && r.notices.includes('no-flows') && r.status === 'none', r.notices);
      }
      const hub = snapshot.addresses.find((a) => a.hub && !a.flagged && deg.get(a.hash) > 3);
      if (hub) {
        const r = await search(hub.hash);
        check('real: a hub shows the hub notice', r.notices.includes('hub'), r.notices);
      }
    });
    await step('real: method text and numbers', async () => {
      const byReason = {};
      for (const a of snapshot.addresses) if (a.hub) byReason[a.hubReason] = (byReason[a.hubReason] ?? 0) + 1;
      const about = $('#about').textContent;
      const fmt = (n) => n.toLocaleString('en-US');
      check('real: the method text gives the hub counts by reason, counted by Relate',
        about.includes(`${fmt(byReason['exchange-label'] ?? 0)} labelled exchanges`) && about.includes(`${fmt(byReason.contract ?? 0)} contracts`) && about.includes(`${fmt(byReason['high-activity'] ?? 0)} very active`), byReason);
      // The largest flow in the file, as its sender's neighbours panel shows it
      // (opened from the result header, which every result has).
      const big = snapshot.flows.reduce((m, f) => (f.usd > m.usd ? f : m));
      await search(big.from);
      $('#results .result-head [data-neighbours]').click();
      await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === big.from, { what: 'neighbours of the largest sender' });
      const want = `Sent ${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(big.amount)} ${big.asset}`;
      facts.largestFlow = { from: big.from, amount: big.amount, asset: big.asset, usd: big.usd, shown: want };
      check(`real: the largest flow is written out in full ("${want}")`, $('#neighbours').textContent.includes(want));
      // and the small end, the crawl's own thresholds
      const F = await import('../ui/format.js');
      const small = [F.amount(snapshot.meta.rules.minEth, 'ETH'), F.amount(snapshot.meta.rules.minStable, 'USDT'), F.amount(60123.456, 'ETH'), F.usd(0.4)];
      check('real: amounts at the thresholds and at size read plainly', JSON.stringify(small) === JSON.stringify(['0.05 ETH', '100 USDT', '60,123.46 ETH', 'under $1']), small);
    });
    return { checks, facts };
  }

  // ================================================================ synthetic only
  const expected = await fetch('test-data/synthetic-expected.json').then((r) => r.json());
  const P = expected.hashes;
  const nodesEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  await step('one hop', async () => {
    const r = await search(P.P1);
    check('planted one hop (S1): one path P1 > F1, one hop, two assets on the hop',
      r.status === 'paths' && r.heading === 'Path found' && r.paths.length === 1 && r.paths[0].hops === 1 && r.paths[0].hopItems === 1
      && nodesEq(r.paths[0].nodes, [P.P1, P.F1]) && nodesEq(r.paths[0].flowsPerHop, [2]), r.paths);
    check('the flagged end of a path is labelled in words', /On the OFAC sanctions list/.test($('.path .station[data-kind="end"]')?.textContent ?? ''));
    check('the URL hash records the search', new URLSearchParams(location.hash.slice(1)).get('address') === P.P1, location.hash);
  });

  await step('multi hop', async () => {
    const r = await search(P.P2);
    check('planted two hops (S2): P2 > M2 > F2 with 3 and 1 flows per hop',
      r.paths.length === 1 && r.paths[0].hops === 2 && nodesEq(r.paths[0].nodes, [P.P2, P.M2, P.F2]) && nodesEq(r.paths[0].flowsPerHop, [3, 1]), r.paths);
    const r9 = await search(P.P9);
    const c9 = expected.cases.find((c) => c.name === 'S9 k=3 ordering');
    check('planted S9: three paths of 1, 2 and 3 hops, in order, nodes as planted',
      r9.paths.length === 3 && c9.paths.every((e, i) => nodesEq(r9.paths[i]?.nodes, e.nodes)) && nodesEq(r9.paths.map((p) => p.hops), [1, 2, 3]), r9.paths.map((p) => p.nodes.length));
    const r10 = await search(P.P10, { hops: 5 });
    check('planted five hops (S10) at a hop limit of 5: P10 > L1 > L2 > L3 > L4 > F10',
      r10.paths.length === 1 && r10.paths[0].hops === 5 && nodesEq(r10.paths[0].nodes, [P.P10, P.L1, P.L2, P.L3, P.L4, P.F10]), r10.paths);
    const r10b = await search(P.P10, { hops: 4 });
    check('planted five hops (S10) at a hop limit of 4: no path', r10b.status === 'none' && /No path in this snapshot/.test(r10b.heading), r10b.heading);
  });

  await step('control', async () => {
    const r = await search(P.C1);
    check('control C1: "No path in this snapshot" and the control notice', r.status === 'none' && r.heading === 'No path in this snapshot' && r.notices.includes('control') && r.paths.length === 0, r.heading);
  });

  await step('hub shortcut', async () => {
    const r = await search(P.P4);
    check('hub shortcut (S4): the 3-hop route P4 > A4 > B4 > F4 is shown, not the 2-hop route through a hub',
      r.paths.length === 1 && r.paths[0].hops === 3 && nodesEq(r.paths[0].nodes, [P.P4, P.A4, P.B4, P.F4]), r.paths);
    const hubHashes = new Set(Object.values(expected.hubs));
    check('no station inside a path is a hub', $$('.path .station[data-kind="mid"]').every((s) => !hubHashes.has(s.dataset.hash) && s.dataset.role !== 'hub'));
  });

  await step('directed cases', async () => {
    const bad = [];
    let n = 0;
    for (const c of expected.cases.filter((x) => x.k === 3)) {
      const r = await search(c.address, { direction: c.direction, hops: c.maxHops ?? 4, ordered: !!c.requireTimeOrder });
      n++;
      const got = r.paths.map((p) => p.nodes);
      if (!nodesEq(got, c.paths.map((p) => p.nodes))) bad.push(`${c.name}: got ${got.length} paths ${JSON.stringify(got.map((g) => g.length))}`);
      c.paths.forEach((e, i) => {
        if ('timeOrdered' in e && r.paths[i] && r.paths[i].timeOrdered !== String(e.timeOrdered)) bad.push(`${c.name}: timeOrdered ${r.paths[i].timeOrdered} != ${e.timeOrdered}`);
      });
      if (!c.paths.length && r.status !== 'none') bad.push(`${c.name}: expected the no-path state, got ${r.status}`);
    }
    check(`every planted case with k=3 (${n} searches through the form, all three directions, time order on and off) shows the expected paths in the DOM`, bad.length === 0, bad.slice(0, 5).join(' | '));

    const s = await search(P.P5, { direction: 'sent' });
    const rc = await search(P.P5, { direction: 'received' });
    check('direction changes the result where expected (S5): sent P5 > X5 > F5b, received P5 > F5a',
      nodesEq(s.paths[0]?.nodes, [P.P5, P.X5, P.F5b]) && nodesEq(rc.paths[0]?.nodes, [P.P5, P.F5a]) && s.paths.length === 1 && rc.paths.length === 1);
    const s1 = await search(P.P1, { direction: 'received' });
    check('direction removes the path where expected (S1 received): no path', s1.status === 'none');
    check('the direction comparison shows the nearest path each way (S1: either 1, received none, sent 1)', s1.compare.either === 1 && s1.compare.received === 0 && s1.compare.sent === 1, s1.compare);
    const switched = await click($('.compare-btn[data-direction="sent"]'), 'switch to sent');
    check('a direction comparison button switches the search to that direction', switched.status === 'paths' && $('#search-form').elements.direction.value === 'sent');
    const o = await search(P.P11, { direction: 'sent', ordered: true });
    check('time order on (S11 sent): the longer in-order route P11 > Y11 > Z11 > F11, described as "In time order"',
      nodesEq(o.paths[0]?.nodes, [P.P11, P.Y11, P.Z11, P.F11]) && /^In time order\./.test(o.paths[0].timeOrderText), o.paths[0]?.timeOrderText);
    const o2 = await search(P.P11, { direction: 'sent', ordered: false });
    check('time order off (S11 sent): the shorter route, described as "Not in time order"', o2.paths[0]?.hops === 2 && /^Not in time order\./.test(o2.paths[0].timeOrderText), o2.paths[0]?.timeOrderText);
    const m = await search(P.P6);
    check('mixed directions (S6 either) are described in words', /^Mixed directions\./.test(m.paths[0]?.timeOrderText ?? ''), m.paths[0]?.timeOrderText);
    await setOptions({ direction: 'either' });
    const boxEither = $('#ordered').disabled;
    await setOptions({ direction: 'received' });
    const boxReceived = $('#ordered').disabled;
    check('"only paths in time order" is available only for Received from and Sent to', boxEither && !boxReceived);
    await setOptions({ direction: 'either' });
  });

  await step('edge states', async () => {
    const nf = await search('0x' + '12'.repeat(20));
    check('an address not in the snapshot gets its own message', nf.status === 'not-found' && /Not in this snapshot/.test(nf.heading), nf.heading);
    const bad = await search('hello');
    check('text that is not an address and matches no label is explained', bad.status === 'invalid' && /Not an Ethereum address/.test(bad.heading), bad.heading);
    const fl = await search(P.F1);
    check('a flagged address says it is on the list', fl.notices.includes('flagged'), fl.notices);
    const hub = await search(expected.hubs.HUB_A);
    check('a hub says it is a hub', hub.notices.includes('hub'), hub.notices);
    const byLabel = await search('planted P9');
    check('a label that matches one address searches that address', byLabel.paths[0]?.nodes[0] === P.P9, byLabel.status);
  });

  await step('how this was answered', async () => {
    const r = await search(P.P4);
    const how = $('#results .answered');
    check('"How this was answered" shows the exact path Cypher, its parameters and its time',
      r.cypher.some((c) => /ANY SHORTEST ACYCLIC/.test(c) && /MATCH \(a:Address \{hash: \$hash\}\)/.test(c))
      && /"hash": "0xfeed000000000000000000000000000000000009"/.test(how.textContent) && /ms in Relate/.test(how.textContent), r.cypher.length);
    // the shown text is the statement that ran: run it through the console and compare
    $$('#results .answered .statement')[1].querySelector('button').click();
    check('"Edit and run in the query console" copies statement and parameters', /ANY SHORTEST/.test($('#cy').value) && JSON.parse($('#cy-params').value).hash === P.P4);
    $('#cy-run').click();
    await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: 'console run' });
    const cols = $$('#cy-out th').map((th) => th.textContent);
    const cells = $$('#cy-out tbody td').map((td) => td.textContent);
    const nodesCell = cells[cols.indexOf('nodes')] ?? '';
    check('running the shown statement in the console gives the same path',
      $('#console').dataset.state === 'done' && Number($('#console').dataset.rows) === 1 && cells[cols.indexOf('hops')] === '3'
      && /^0xfeed…0009.* > 0xfeed…000a.* > 0xfeed…000b.* > 0xbad0…000c/.test(nodesCell), `${$('#cy-status').textContent} ${nodesCell}`);
  });

  await step('console', async () => {
    for (const id of ['roles', 'most-counterparties', 'two-hops', 'largest-into-flagged', 'hubs-near-flagged', 'by-asset']) {
      $('#console').dataset.state = '';
      $(`[data-preset="${id}"]`).click();
      await waitFor(() => ['done', 'error'].includes($('#console').dataset.state), { what: `preset ${id}` });
      const rows = $$('#cy-out tbody tr').length;
      check(`console preset "${id}" renders rows`, $('#console').dataset.state === 'done' && rows > 0, `${rows} rows; ${$('#cy-status').textContent}`);
    }
    $('#cy').value = 'CREATE (:Scratch {x: 1})';
    $('#cy-params').value = '';
    $('#cy-run').click();
    await waitFor(() => $('#console').dataset.state === 'error', { what: 'refused write' });
    check('the console refuses writes and says it is read-only', /read-only/.test($('#cy-status').textContent), $('#cy-status').textContent);
    $('#cy').value = 'UNWIND range(1, 500) AS i RETURN i';
    $('#cy-run').click();
    await waitFor(() => $('#console').dataset.state === 'done' && $('#console').dataset.rows === '500', { what: 'big result' });
    check('the console caps the rows shown at 200', $$('#cy-out tbody tr').length === 200 && /first 200/.test($('#cy-status').textContent));
  });

  await step('neighbours', async () => {
    await search(P.P9);
    $('.path .station[data-kind="start"] [data-neighbours]').click();
    await waitFor(() => $('#neighbours .nbr[data-hash]')?.dataset.hash === P.P9, { what: 'neighbourhood of P9' });
    const cps = $$('#neighbours .cp');
    check('Neighbours shows the counterparties of a node (P9 has 3)', cps.length === 3 && cps.some((c) => c.dataset.hash === P.F9a), cps.length);
    const before = $('#results').dataset.run;
    $(`#neighbours .cp[data-hash="${P.Z9}"] [data-search]`).click();
    const r = await nextResult(before, 'search from a neighbour');
    check('"Find paths from here" on a neighbour runs the search from it', r.paths[0]?.nodes[0] === P.Z9, r.paths[0]?.nodes);
  });

  await step('suggestions', async () => {
    const q = $('#q');
    q.focus();
    q.value = '0xbad0';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !$('#suggestions').hidden && $$('#suggestions [role="option"]').length > 0, { what: 'suggestions' });
    const opts = $$('#suggestions [role="option"]');
    check('suggestions appear as you type, from the graph', opts.every((o) => o.dataset.hash.startsWith('0xbad0')) && q.getAttribute('aria-expanded') === 'true', opts.length);
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    check('arrow keys move through the suggestions', opts[0].getAttribute('aria-selected') === 'true' && q.getAttribute('aria-activedescendant') === opts[0].id);
    const before = $('#results').dataset.run;
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const r = await nextResult(before, 'picked suggestion');
    check('Enter picks a suggestion and searches it', r.paths.length === 0 || r.notices.includes('flagged'), r.status);
  });

  // Last: the engine restart. The test hook blocks the worker like a runaway
  // statement; the client kills it after the hard budget and reloads the data.
  await step('engine restart', async () => {
    const seen = [];
    const off = db.onState((s) => seen.push(s.state));
    const hang = db.client.call('__hang', { ms: 6000 }, { timeoutMs: 300 }).catch((e) => e);
    await waitFor(() => !$('#engine-status').hidden && /restarting/.test($('#engine-status-text').textContent), { timeout: 10000, what: 'restart banner' });
    check('when a query runs out of time the page says the engine is restarting', true, $('#engine-status-text').textContent);
    const err = await hang;
    await waitFor(() => /loaded again/.test($('#engine-status-text').textContent), { timeout: 60000, what: 'reloaded banner' });
    off();
    check('after the restart the page says the data is loaded again', err?.name === 'TimeoutError' && err.hard === true, seen.join(' > '));
    const r = await search(P.P1);
    check('searches work again after the restart', r.paths[0]?.hops === 1);
  });

  facts.totalMs = Math.round(performance.now() - t0);
  return { checks, facts };
}
