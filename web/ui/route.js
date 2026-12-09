// Draws search results: each path as a vertical route from the address you
// searched (a ring) through intermediate addresses (dots) to an address on the
// sanctions list (a square). Every hop lists each asset that moved, with its
// direction, amount, approximate USD, number of transfers, dates and evidence.

import { h, icon, copyButton } from './dom.js';
import { answered } from './cypher.js';
import * as F from './format.js';
import { liveTag, flowLiveMark, renderOffer, renderFurther, liveNotice } from './live.js';
import { renderGraph } from './graph.js';

/** A link to the address on Blockscout, showing the short form. */
export function addressLink(hash) {
  return h('a.hash', {
    href: F.addressUrl(hash), target: '_blank', rel: 'noopener noreferrer',
    title: `${hash}\nOpen on Blockscout (new tab)`,
  }, F.shortHash(hash), h('span.vh', null, ' (opens Blockscout in a new tab)'));
}

/** Words for what an address is: on the list, a hub, a contract, a control. Never colour alone. */
export function roleTags(a) {
  const tags = [];
  if (a.flagged) tags.push(h('span.tag.tag-flagged', null, 'On the OFAC sanctions list'));
  if (a.hub) {
    const why = a.hubReason && a.hubReason !== 'contract' ? ` (${F.hubReasonText(a.hubReason)})` : '';
    tags.push(h('span.tag.tag-hub', { title: 'A high-traffic address. Paths may start or end at a hub but never pass through one.' }, `Hub${why}`));
  }
  if (a.isContract) tags.push(h('span.tag.tag-contract', null, 'Contract'));
  if (a.control) tags.push(h('span.tag.tag-control', { title: 'An unrelated address added on purpose, to check that the search does not find paths everywhere.' }, 'Control address'));
  if (a.truncated) tags.push(h('span.note-truncated', { title: `${a.liveLookedUp ? 'The live lookup' : 'The crawler'} stopped reading this address's transfers at its page limit, so some of its counterparties may be missing.` }, 'More transfers than were read'));
  const live = liveTag(a);
  if (live) tags.push(live);
  return tags;
}

function roleOf(a) {
  if (a.flagged) return 'flagged';
  if (a.hub) return 'hub';
  return 'plain';
}

function neighboursButton(hash, ctx) {
  return h('button.btn.btn-small', {
    type: 'button', dataset: { neighbours: hash },
    'aria-label': `Show the neighbours of ${F.shortHash(hash)}`,
    onclick: () => ctx.onNeighbours(hash),
  }, 'Neighbours');
}

function station(node, kind, ctx) {
  const tags = roleTags(node);
  const lead = { start: 'Address you searched', end: 'End of path', mid: 'Through' }[kind];
  return h('li.station', { dataset: { hash: node.hash, kind, role: roleOf(node), live: node.live ? (node.liveLookedUp ? 'read' : 'added') : null } },
    h('span.rail', { 'aria-hidden': 'true' }, h('span.marker')),
    h('div.station-body', null,
      h('div.addr-line', null,
        h('span.vh', null, `${lead}: `),
        addressLink(node.hash), copyButton(node.hash), neighboursButton(node.hash, ctx)),
      node.label || tags.length || kind === 'start'
        ? h('div.who', null,
          kind === 'start' ? h('span.who-start', null, 'You searched for this address') : null,
          node.label ? h('span.name', null, node.label) : null,
          tags)
        : null,
    ));
}

function flowRow(f, step) {
  const down = f.from === step.from;
  const txs = Array.isArray(f.txs) ? f.txs : [];
  return h('li.flow', { dataset: { dir: down ? 'down' : 'up', asset: f.asset, live: f.live ? (f.liveReplaced ? 'updated' : 'added') : null } },
    h('span.flow-dir', { title: `From ${F.shortHash(f.from)} to ${F.shortHash(f.to)}` }, icon(down ? 'down' : 'up')),
    h('div.flow-body', null,
      h('span.vh', null, `From ${F.shortHash(f.from)} to ${F.shortHash(f.to)}: `),
      h('span.flow-amount', null, F.amount(f.amount, f.asset)),
      h('span.flow-usd', null, `≈ ${F.usd(f.usd)}`),
      h('span.flow-count', null, F.plural(f.count, 'transfer')),
      h('span.flow-when', null, F.dateRange(f.firstAt, f.lastAt)),
      flowLiveMark(f),
      txs.length
        ? h('span.flow-txs', null,
          h('span.flow-txs-label', null, f.count > txs.length ? `Evidence, largest ${txs.length}:` : 'Evidence:'),
          txs.map((tx) => h('a.tx', { href: F.txUrl(tx), target: '_blank', rel: 'noopener noreferrer', title: `${tx}\nOpen transaction on Blockscout (new tab)` }, F.shortHash(tx), h('span.vh', null, ' (transaction, opens Blockscout in a new tab)'))))
        : null,
    ));
}

function hop(step, i) {
  const dirs = new Set(step.flows.map((f) => (f.from === step.from ? 'down' : 'up')));
  const dir = dirs.size === 2 ? 'both' : dirs.has('down') ? 'down' : 'up';
  const dirWords = { down: 'money moved down the route', up: 'money moved up the route', both: 'money moved both ways' }[dir];
  // tabindex -1: the graph moves focus here when its arrow for this hop is clicked
  return h('li.hop', { dataset: { hop: i + 1, dir }, tabindex: '-1' },
    h('span.rail', { 'aria-hidden': 'true' }, h('span.hop-arrow', null, icon(dir))),
    h('div.hop-body', null,
      h('p.hop-head', null,
        h('span.hop-n', null, `Hop ${i + 1}`),
        h('span.hop-total', null, `≈ ${F.usd(step.usd)} in ${F.plural(step.flows.length, 'flow')}`),
        h('span.vh', null, `, ${dirWords}`)),
      h('ul.flows', null, step.flows.map((f) => flowRow(f, step))),
    ));
}

/** The time-order flag of a path, in words. */
export function timeOrderText(p, direction) {
  const toward = 'from the address you searched toward the address on the list';
  const away = 'from the address on the list toward the address you searched';
  if (p.timeOrdered === true) {
    let which;
    if (direction === 'sent') which = toward;
    else if (direction === 'received') which = away;
    else which = p.timeOrder?.sent === true && p.timeOrder?.received === true ? 'in either direction' : p.timeOrder?.sent === true ? toward : away;
    return { head: 'In time order.', body: `The dates allow money to have moved along the whole route, ${which}, each transfer after the one before.` };
  }
  if (p.timeOrdered === false) {
    return { head: 'Not in time order.', body: 'Every hop is a real transfer, but the dates rule out money moving along the whole route in one go.' };
  }
  return { head: 'Mixed directions.', body: 'The hops point different ways, so this route connects the two addresses but is not a way money could have travelled from one to the other.' };
}

function pathArticle(p, idx, total, ctx) {
  const t = timeOrderText(p, ctx.direction);
  const target = p.target;
  const route = h('ol.route', { 'aria-label': `Route of path ${idx + 1}` });
  p.nodes.forEach((n, i) => {
    route.append(station(n, i === 0 ? 'start' : i === p.nodes.length - 1 ? 'end' : 'mid', ctx));
    if (i < p.steps.length) route.append(hop(p.steps[i], i));
  });
  return h('article.path', { dataset: { hops: p.hops, target: target.hash, timeOrdered: String(p.timeOrdered), pathIndex: idx } },
    h('header.path-head', null,
      h('h3', null,
        total > 1 ? `Path ${idx + 1}: ` : '',
        `${F.word(p.hops)} ${p.hops === 1 ? 'hop' : 'hops'} to `,
        h('span.mono', null, F.shortHash(target.hash)),
        target.label ? h('span.path-target-label', null, ` ${target.label}`) : null),
      h('p.time-order', { dataset: { timeOrdered: String(p.timeOrdered) } }, h('strong', null, t.head), ' ', t.body)),
    route,
  );
}

const directionPhrase = (d, ordered) => ({
  either: 'counting transfers in either direction',
  received: 'following money it could have received from them',
  sent: 'following money it could have sent to them',
}[d] + (ordered ? ', with every hop in time order' : ''));

function byDistance(byHops) {
  const parts = Object.entries(byHops ?? {}).sort((a, b) => a[0] - b[0]).map(([hops, n]) => `${count(n)} at ${F.word(+hops)} ${+hops === 1 ? 'hop' : 'hops'}`);
  return parts.join(', ');
}
const count = F.count;
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** Notes about the searched address itself: on the list, a hub, a control, no flows, truncated. */
function addressNotices(found, meta) {
  const a = found.address;
  const notes = [];
  if ((found.sentFlows ?? 0) + (found.receivedFlows ?? 0) === 0) {
    notes.push(h('p.notice', { dataset: { notice: 'no-flows' } },
      h('strong', null, 'This address has no flows in this snapshot,'),
      ' so there is nothing to follow from it here. Its transfers may have been below the size thresholds, in assets the crawler does not read, or moved by contracts, which the crawler does not follow. See the limits below.'));
  }
  if (a.flagged) {
    notes.push(h('p.notice.notice-flagged', { dataset: { notice: 'flagged' } },
      h('strong', null, 'This address is on the US Treasury (OFAC) sanctions list'),
      meta?.sanctions?.listUpdatedAt ? ` (list dated ${F.date(meta.sanctions.listUpdatedAt)}).` : '.',
      ' Any paths below lead from it to other addresses on the list.'));
  }
  if (a.hub) {
    notes.push(h('p.notice.notice-hub', { dataset: { notice: 'hub' } },
      h('strong', null, `This address is a hub${a.hubReason ? ` (${F.hubReasonText(a.hubReason)})` : ''}.`),
      ' Hubs, such as exchanges, trade with almost everyone. A path may start or end at a hub but never passes through one, so the paths below start here and then go only through ordinary addresses.'));
  }
  if (a.control) {
    notes.push(h('p.notice', { dataset: { notice: 'control' } },
      h('strong', null, 'This is a control address.'),
      ' The crawler added it on purpose, picked from unrelated recent activity, to check that the search does not find paths everywhere.'));
  }
  if (a.truncated && !a.liveLookedUp) { // after a live read, the live notice says this
    notes.push(h('p.notice', { dataset: { notice: 'truncated' } },
      h('strong', null, 'This address has more transfers than were read.'),
      ' The crawler stopped at its page limit, so some of its counterparties, and paths through them, may be missing.'));
  }
  return notes;
}

/** The nearest path in each direction, as buttons that switch to that direction. */
function compareStrip(r, ctx) {
  const c = r.compare;
  if (!c) return null;
  const cur = r.opts.direction;
  return h('div.compare', null,
    h('p.compare-label', { id: 'compare-label' }, `Nearest path in each direction, up to ${F.plural(r.opts.maxHops, 'hop')}:`),
    h('ul.compare-list', { 'aria-labelledby': 'compare-label' }, ['either', 'received', 'sent'].map((d) => {
      const x = c[d];
      if (!x) return null;
      const isCur = d === cur;
      const label = F.DIRECTION[d].short + (isCur && r.opts.requireTimeOrder ? ', in time order' : '');
      return h('li', null, h('button.compare-btn', {
        type: 'button', 'aria-pressed': String(isCur), dataset: { direction: d, hops: x.hops },
        disabled: isCur || null,
        onclick: isCur ? null : () => ctx.onDirection(d),
      }, h('span.compare-dir', null, label), h('span.compare-val', null, x.hops ? F.plural(x.hops, 'hop') : 'no path')));
    })));
}

const CAVEAT = 'A path shows that funds could have moved along that route, not that they did. Being near a sanctioned address is not evidence of wrongdoing.';

/**
 * Renders the answer to one search.
 * @param {object} r
 *   r.found: findAddress result; r.res: pathsToFlagged result (absent when the address is not in the snapshot)
 *   r.opts: {direction, maxHops, requireTimeOrder, k}; r.roundTripMs
 * @param {object} ctx {meta, onNeighbours(hash), onEdit(statement, params), onMore()}
 */
export function renderResult(r, ctx) {
  const { found, res, opts } = r;
  const steps = [
    ...(found.cypher ?? []).map((c) => ({ ...c, title: 'Is the address in the snapshot?' })),
    ...(res?.cypher ?? []).map((c) => ({ ...c, title: `Shortest paths to addresses on the list, up to ${F.plural(opts.maxHops, 'hop')}` })),
  ];
  const others = Object.entries(r.compare ?? {}).filter(([d, x]) => d !== opts.direction && x.engineMs !== undefined);
  const note = others.length
    ? `For the direction comparison, the same statement also ran with direction ${others.map(([d, x]) => `“${d}” (${F.ms(x.engineMs)})`).join(' and ')}, nearest path only.`
    : null;
  // No path: the graph draws the address's largest counterparties, from this statement.
  const around = !res?.paths.length && r.around?.found && r.around.counterparties.length ? r.around : null;
  if (around) steps.push(...(around.cypher ?? []).map((c) => ({ ...c, title: 'Its largest counterparties, drawn in the graph' })));
  // The graph adds statements here when counterparties are added to the drawing.
  let how = answered({ steps, roundTripMs: r.roundTripMs, onEdit: ctx.onEdit, open: true, note });
  let extraKey = '[]';
  const onCypher = (extra) => {
    const key = JSON.stringify(extra.map((s) => [s.title, s.statement, s.params]));
    if (key === extraKey) return;
    extraKey = key;
    const fresh = answered({ steps: [...steps, ...extra], roundTripMs: r.roundTripMs, onEdit: ctx.onEdit, open: how.open, note });
    how.replaceWith(fresh);
    how = fresh;
  };

  const live = ctx.live;
  if (!found.found) {
    return h('div.result', { dataset: { status: 'not-found', hash: found.hash } },
      h('header.result-head', null,
        h('h2', null, 'Not in this snapshot'),
        h('p.result-summary', null, addressLink(found.hash), copyButton(found.hash),
          ' is a valid Ethereum address, but it is not one of the addresses in this snapshot.'),
        h('p', null, `The snapshot holds only addresses near a sanctioned address${ctx.meta?.rules?.rounds ? ` (the crawl went ${F.word(ctx.meta.rules.rounds)} steps out)` : ''}, plus a few control addresses. So this tells you nothing either way about the address. You can open it on Blockscout with the link above.`),
        live ? renderOffer({ hash: found.hash, address: null, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: (x) => live.onLookup(x, { existed: false }) }) : null),
      how);
  }

  const a = found.address;
  const ctxPaths = { ...ctx, direction: opts.direction };
  const paths = res.paths;
  const head = h('header.result-head', null);
  // The graph: the union of the paths, or what is around an address with no path.
  const graph = paths.length || around
    ? renderGraph({ start: a, paths, around, direction: opts.direction }, {
      onSearch: ctx.onSearch, fetchCounterparties: ctx.fetchCounterparties, onCypher,
    })
    : null;
  // the searched address, with its own Neighbours button, whatever the result
  const who = h('div.result-address', null,
    h('div.addr-line', null, addressLink(found.hash), copyButton(found.hash),
      h('button.btn.btn-small', { type: 'button', dataset: { neighbours: found.hash }, 'aria-label': `Show the neighbours of ${F.shortHash(found.hash)}`, onclick: () => ctx.onNeighbours(found.hash) }, 'Neighbours')),
    a.label || roleTags(a).length ? h('div.who', null, a.label ? h('span.name', null, a.label) : null, roleTags(a)) : null);
  if (paths.length) {
    head.append(
      h('h2', null, paths.length === 1 ? 'Path found' : `${cap(F.word(paths.length))} paths found`),
      who,
      h('p.result-summary', null,
        `${res.reachableFlagged === 1 ? `One ${a.flagged ? 'other ' : ''}address` : `${cap(F.word(res.reachableFlagged))} ${a.flagged ? 'other ' : ''}addresses`} on the sanctions list can be reached from this address`,
        ` within ${F.plural(opts.maxHops, 'hop')}, ${directionPhrase(opts.direction, opts.requireTimeOrder)}: ${byDistance(res.reachableByHops)}.`,
        res.reachableFlagged > paths.length ? ` Showing the nearest ${count(paths.length)}, one path to each.` : paths.length > 1 ? ' One path to each is shown, nearest first.' : ''),
    );
    if (res.reachableFlagged > paths.length && opts.k < 10 && ctx.onMore) {
      head.append(h('p', null, h('button.btn.btn-quiet', { type: 'button', onclick: ctx.onMore, dataset: { action: 'more' } }, `Show up to ${Math.min(10, res.reachableFlagged)} paths`)));
    }
    head.append(graph.el);
  } else {
    head.append(
      h('h2', null, 'No path in this snapshot'),
      who,
      h('p.result-summary', null,
        `No ${a.flagged ? 'other ' : ''}address on the sanctions list can be reached from this address`,
        ` within ${F.plural(opts.maxHops, 'hop')}, ${directionPhrase(opts.direction, opts.requireTimeOrder)}, without passing through a hub.`),
      h('p', null, noPathAdvice(opts), ' The crawl kept only the largest counterparties of each address, so no path here is not proof that no connection exists.'),
    );
  }
  head.append(...addressNotices(found, ctx.meta));
  if (live) {
    for (const x of [liveNotice(a, live.info(found.hash), { cfg: live.cfg, R: live.rules })].flat()) if (x) head.append(x);
    // An address the crawler never read: offer to read it live.
    if (!a.expanded && !a.liveLookedUp) head.append(renderOffer({ hash: found.hash, address: a, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: (x) => live.onLookup(x, { existed: true }) }));
  }
  head.append(compareStrip(r, ctx) ?? '');
  if (live && r.liveNext?.candidates.length && !paths.length) {
    head.append(renderFurther({ hash: found.hash, candidates: r.liveNext.candidates, cypher: r.liveNext.cypher, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: live.onFurther }));
  }
  if (paths.length) head.append(h('p.caveat', null, CAVEAT));
  else if (graph) head.append(graph.el);

  const legend = paths.length
    ? h('p.legend', null,
      h('span.legend-item', null, icon('down'), ' money moved down the route'),
      h('span.legend-item', null, icon('up'), ' money moved up the route'),
      h('span.legend-item', null, 'A flow is every transfer of one asset from one address to another, added up.'))
    : null;

  const status = paths.length ? 'paths' : 'none';
  const list = paths.length ? h('div.paths', null, paths.map((p, i) => pathArticle(p, i, paths.length, ctxPaths))) : null;
  if (list && graph) graph.attachList(list);
  return h('div.result', { dataset: { status, hash: found.hash, flagged: String(!!a.flagged), hub: String(!!a.hub), live: a.live ? 'true' : null } },
    head,
    legend,
    list,
    how);
}

function noPathAdvice(opts) {
  const tips = [];
  if (opts.maxHops < 6) tips.push('more hops');
  if (opts.direction !== 'either') tips.push('Either way');
  if (opts.requireTimeOrder) tips.push('without the time-order option');
  return tips.length ? `You can try again with ${tips.join(', or ')}.` : '';
}

/** Input that is not an address. `matches` are suggestions for a label search. */
export function renderInvalid(text, matches, onPick) {
  return h('div.result', { dataset: { status: 'invalid' } },
    h('header.result-head', null,
      h('h2', null, matches.length ? 'Pick an address' : 'Not an Ethereum address'),
      matches.length
        ? h('p', null, `Several addresses have a label containing “${text}”. Pick one:`)
        : h('p', null, 'An Ethereum address is 0x followed by 40 characters, 0 to 9 and a to f. You can also type part of a label, such as an exchange name, and pick from the list.')),
    matches.length
      ? h('ul.pick-list', null, matches.map((m) => h('li', null,
        h('button.btn.btn-quiet', { type: 'button', onclick: () => onPick(m.hash) }, h('span.mono', null, F.shortHash(m.hash)), m.label ? h('span.data-label', null, ` ${m.label}`) : ''),
        ' ', roleTags(m))))
      : null);
}

/** A search that failed: timed out, engine restarting, or an engine error. */
export function renderError(err, { hard } = {}) {
  let title, text;
  if (err?.name === 'TimeoutError' && (hard || err.hard)) {
    title = 'The search took too long, so the engine is restarting';
    text = 'The database was stopped and is starting again with the same snapshot. This takes a few seconds. Then try fewer hops, or one direction instead of Either way.';
  } else if (err?.name === 'TimeoutError') {
    title = 'The search took too long and was stopped';
    text = 'It ran past its time limit. The data is still loaded. Try fewer hops, or one direction instead of Either way.';
  } else {
    title = 'The search failed';
    text = `Relate reported: ${err?.message ?? err}`;
  }
  return h('div.result', { dataset: { status: err?.name === 'TimeoutError' ? 'timeout' : 'error' } },
    h('header.result-head', null, h('h2', null, title), h('p', null, text)));
}
