// The side panel. It shows one of:
//   intro       before a search: what the snapshot holds
//   answer      nothing selected: the searched address, the verdict, the three
//               answers, and the routes of the selected one, leg by leg
//   address     an address selected (on the canvas or in a list)
//   flow        an arrow selected: the transfers behind it
//   not-found, invalid, error, and the live lookup states (ui/live.js)
// Every address in a list is a button that selects it, and every amount a
// button that selects its flow, so the panel is the keyboard and screen-reader
// path to everything the canvas draws for the selected answer.

import { h, copyText } from './dom.js';
import * as F from './format.js';
import { DIRS, DIR_NAME, legsOf, lateLegs, lateBy, moneyOf, routeNote, shortStatus, statusText, tiesText, verdictText } from './answer.js';
import { edgeId } from './graph-model.js';
import { liveTag, flowLiveMark, renderOffer, renderFurther, liveNotice } from './live.js';

const short = F.shortHash;
const CAVEAT = 'A route shows that money could have moved this way, not that it did. Being near a sanctioned address is not evidence of wrongdoing.';

// ------------------------------------------------------------------ small pieces

/** A link to the address on Blockscout, showing the short form. Opens only when followed. */
export function addressLink(hash) {
  return h('a.hash', {
    href: F.addressUrl(hash), target: '_blank', rel: 'noopener noreferrer',
    title: `${hash}\nOpen on Blockscout (new tab)`,
  }, F.shortHash(hash), h('span.vh', null, ' (opens Blockscout in a new tab)'));
}

export const roleOf = (a) => (a?.flagged ? 'flagged' : a?.hub ? 'hub' : 'plain');

/** The mark an address has everywhere: ring (searched), red square (sanctioned), diamond (hub), dot. */
export function mark(a, { start = false } = {}) {
  const role = roleOf(a);
  return h(`span.mk.mk-${start ? `start${role === 'plain' ? '' : `.mk-start-${role}`}` : role}`, { 'aria-hidden': 'true' });
}

/** Words for what an address is. Never colour alone. */
export function roleChips(a) {
  const chips = [];
  if (a.flagged) chips.push(h('span.chip.chip-flagged', { dataset: { chip: 'flagged' } }, 'On the sanctions list'));
  if (a.hub) {
    const why = a.hubReason && a.hubReason !== 'contract' ? `: ${F.hubReasonText(a.hubReason)}` : '';
    chips.push(h('span.chip.chip-hub', { dataset: { chip: 'hub' }, title: 'A high-traffic address. Routes may start or end at a hub but never pass through one.' }, `Hub${why}`));
  }
  if (a.isContract) chips.push(h('span.chip', { dataset: { chip: 'contract' } }, 'Contract'));
  if (a.control) chips.push(h('span.chip.chip-control', { dataset: { chip: 'control' }, title: 'An unrelated address added on purpose, to check that the search does not find routes everywhere.' }, 'Control address'));
  if (a.truncated) chips.push(h('span.chip.chip-truncated', { dataset: { chip: 'truncated' }, title: `${a.liveLookedUp ? 'The live lookup' : 'The crawler'} stopped reading this address's transfers at its page limit, so some of its counterparties may be missing.` }, 'More transfers than were read'));
  const live = liveTag(a);
  if (live) chips.push(live);
  return chips;
}

const roleWords = (a, start) => [start ? 'the address you searched' : '', a.flagged ? 'on the sanctions list' : '', a.hub ? 'a hub' : ''].filter(Boolean).join(', ');

/** An address in a list: a button that selects it, with its mark. */
function addrButton(a, ctx, { start = false } = {}) {
  const hash = a.hash;
  const words = roleWords(a, start);
  return h('button.addr', {
    type: 'button', dataset: { select: hash },
    onclick: () => ctx.select({ kind: 'node', id: hash }, { from: 'panel' }),
    onmouseenter: () => ctx.link([hash]), onmouseleave: () => ctx.link([]),
    onfocus: () => ctx.link([hash]), onblur: () => ctx.link([]),
  }, mark(a, { start }), h('span.mono', null, short(hash)), words ? h('span.vh', null, `, ${words}`) : null,
  a.label ? h('span.name', null, a.label) : null);
}

/** An amount that selects its flow (the arrow from `from` to `to`). */
function amountButton(f, from, to, ctx) {
  const id = edgeId(from, to);
  return h('button.amt', {
    type: 'button', dataset: { flow: id },
    onclick: () => ctx.select({ kind: 'edge', id }, { from: 'panel' }),
  }, F.amount(f.amount, f.asset), h('span.vh', null, `, from ${short(from)} to ${short(to)}: show this flow`));
}

function evidence(f) {
  const txs = Array.isArray(f.txs) ? f.txs : [];
  if (!txs.length) return null;
  return h('p.txs', null,
    h('span.txs-label', null, f.count > txs.length ? `Evidence, largest ${txs.length}:` : 'Evidence:'), ' ',
    txs.map((tx) => h('a.tx', { href: F.txUrl(tx), target: '_blank', rel: 'noopener noreferrer', title: `${tx}\nOpen the transaction on Blockscout (new tab)` }, F.shortHash(tx), h('span.vh', null, ' (transaction, opens Blockscout in a new tab)'))));
}

/** A heading the panel moves focus to when its content changes from the keyboard. */
const heading = (level, text, extra = {}) => h(`h${level}.insp-title`, { tabindex: '-1', ...extra }, text);

function fullHash(hash) {
  const btn = h('button.icon-btn.copy', { type: 'button', title: 'Copy address' }, 'Copy', h('span.vh', null, ` address ${hash}`));
  btn.addEventListener('click', async () => {
    const ok = await copyText(hash);
    btn.firstChild.textContent = ok ? 'Copied' : 'Copy failed';
    btn.dataset.copied = ok ? 'yes' : 'no';
    setTimeout(() => { btn.firstChild.textContent = 'Copy'; delete btn.dataset.copied; }, 1600);
  });
  return h('p.insp-full', null, h('span.mono', null, hash), btn);
}

// ------------------------------------------------------------------ intro

/** Before a search: two or three sentences about what the snapshot holds. */
export function renderIntro({ stats, meta }) {
  const m = meta ?? {};
  return h('section.insp-view', { dataset: { view: 'intro' } },
    heading(2, 'What this snapshot holds'),
    h('p', null,
      `Tracehop searches ${F.count(stats.addresses)} Ethereum addresses and ${F.count(stats.flows)} money flows around the ${F.count(stats.flagged)} ${stats.flagged === 1 ? 'address' : 'addresses'} on the US Treasury (OFAC) sanctions list. `,
      `The snapshot was taken on ${F.date(m.generatedAt)}, from a list dated ${F.date(m.sanctions?.listUpdatedAt)}`,
      stats.firstAt ? `, and its transfers run from ${F.date(stats.firstAt)} to ${F.date(stats.lastAt)}.` : '.'),
    h('p', null, 'Each search answers three questions at once: could money have come to the address from a sanctioned address, could it have gone from the address to one, and do they share counterparties. The search runs in this page, in Relate, a graph database compiled to WebAssembly. Nothing you type is sent anywhere unless you ask for a live lookup or ask the investigator a question.'),
    h('p.caveat', null, CAVEAT));
}

// ------------------------------------------------------------------ answer

/** The three answers, as a list of buttons with their statuses. */
function directionList(ans, ctx) {
  return h('ul.dirs', { 'aria-label': 'The three answers' }, DIRS.map((d) => {
    const a = ans.dirs[d];
    const late = a.paths.length && d !== 'shared' && !a.fits;
    return h('li', null, h('button.dir', {
      type: 'button', 'aria-pressed': String(d === ans.dir), dataset: { dir: d, status: !a.paths.length ? 'none' : d === 'shared' ? 'linked' : a.fits ? 'fits' : 'late' },
      onclick: () => ctx.setDirection(d, { from: 'panel' }),
    },
    h('span.dir-name', null, DIR_NAME[d]),
    h('span.dir-val', null, shortStatus(a)),
    h('small.dir-status', null, late ? h('span.ln.ln-late', { 'aria-hidden': 'true' }) : null, statusText(a, ans.maxHops))));
  }));
}

/** Notes about the searched address itself: on the list, a hub, a control, no flows, more transfers than were read. */
function addressNotes(ans) {
  const { found } = ans;
  const a = found.address;
  const notes = [];
  if ((found.sentFlows ?? 0) + (found.receivedFlows ?? 0) === 0) {
    notes.push(h('p.note', { dataset: { notice: 'no-flows' } },
      h('strong', null, 'This address has no flows in this snapshot,'),
      ' so there is nothing to follow from it here. Its transfers may have been below the size thresholds, in assets the crawler does not read, or moved by contracts, which the crawler does not follow. About the data lists the limits.'));
  }
  if (a.flagged) {
    notes.push(h('p.note.note-flagged', { dataset: { notice: 'flagged' } },
      `It is on the US Treasury (OFAC) sanctions list${ans.meta?.sanctions?.listUpdatedAt ? ` dated ${F.date(ans.meta.sanctions.listUpdatedAt)}` : ''}. The routes below lead from it to other addresses on the list.`));
  }
  if (a.hub) {
    notes.push(h('p.note.note-hub', { dataset: { notice: 'hub' } },
      h('strong', null, `This address is a hub${a.hubReason ? ` (${F.hubReasonText(a.hubReason)})` : ''}.`),
      ' Hubs, such as exchanges, trade with almost everyone. A route may start or end at a hub but never passes through one, so the routes below start here and then go only through ordinary addresses.'));
  }
  if (a.control) {
    notes.push(h('p.note', { dataset: { notice: 'control' } },
      h('strong', null, 'This is a control address.'),
      ' The crawler added it on purpose, picked from unrelated recent activity, to check that the search does not find routes everywhere.'));
  }
  if (a.truncated && !a.liveLookedUp) { // after a live read, the live notice says this
    notes.push(h('p.note', { dataset: { notice: 'truncated' } },
      h('strong', null, 'This address has more transfers than were read.'),
      ' The crawler stopped at its page limit, so some of its counterparties, and routes through them, may be missing.'));
  }
  return notes;
}

function legItem(leg, late, ctx, nodes) {
  const id = edgeId(leg.from, leg.to);
  const node = (hash) => nodes.get(hash) ?? { hash };
  const li = h('li.leg', {
    dataset: { hop: leg.hop + 1, from: leg.from, to: leg.to, late: late ? 'true' : null },
    onmouseenter: () => ctx.link([id]), onmouseleave: () => ctx.link([]),
  },
  h('p.leg-ends', null, addrButton(node(leg.from), ctx, { start: leg.from === ctx.start }), h('span.leg-to', null, ' to '), addrButton(node(leg.to), ctx, { start: leg.to === ctx.start })),
  leg.flows.map((f) => h('div.leg-flow', { dataset: { asset: f.asset, live: f.live ? (f.liveReplaced ? 'updated' : 'added') : null } },
    h('p.leg-amount', null, amountButton(f, leg.from, leg.to, ctx), h('span.usd', null, `≈ ${F.usd(f.usd)}`)),
    h('p.leg-meta', null, `${F.dateRange(f.firstAt, f.lastAt)}, ${F.plural(f.count, 'transfer')}`, f.live ? ' ' : null, flowLiveMark(f)),
    evidence(f))),
  late ? h('p.leg-late', null, h('span.ln.ln-late', { 'aria-hidden': 'true' }),
    `The dates do not fit: its last transfer was ${lateBy(late.days)} before the first transfer of ${late.after === leg.prev ? 'the leg above' : 'an earlier leg'}.`) : null);
  li.addEventListener('focusin', () => ctx.link([id]));
  li.addEventListener('focusout', (e) => { if (!li.contains(e.relatedTarget)) ctx.link([]); });
  return li;
}

function routeItem(p, i, total, dir, ctx, fits) {
  const money = moneyOf(p, dir);
  const ties = tiesText(p, dir, fits);
  const late = lateLegs(p, money) ?? new Map();
  const note = routeNote(p, dir);
  const legs = legsOf(p, money);
  legs.forEach((l, j) => { l.prev = j ? legs[j - 1].hop : -1; });
  const nodes = new Map(p.nodes.map((a) => [a.hash, a]));
  const ids = legs.map((l) => edgeId(l.from, l.to));
  const word = dir === 'received' ? 'from' : 'to';
  const n = `${F.word(p.hops)} ${p.hops === 1 ? 'hop' : 'hops'} ${word}`;
  const head = h('h3.route-head', null,
    total > 1 ? `Route ${i + 1}: ${n}` : `${n[0].toUpperCase()}${n.slice(1)}`, ' ', addrButton(p.target, ctx));
  head.addEventListener('mouseenter', () => ctx.link(ids));
  head.addEventListener('mouseleave', () => ctx.link([]));
  return h('li.route', { dataset: { route: i, hops: p.hops, target: p.target.hash, time: note.kind, nodes: p.nodes.map((a) => a.hash).join(' ') } },
    head,
    h('p.route-note', { dataset: { kind: note.kind } }, note.head ? h('strong', null, note.head) : null, note.head ? ' ' : null, note.body),
    ties ? h('p.route-note', { dataset: { kind: 'ties', equalRoutes: p.equalRoutes, capped: p.equalRoutesCapped ? 'true' : null } }, h('strong', null, ties.head), ' ', ties.body) : null,
    h('ol.legs', { 'aria-label': `Legs of route ${i + 1}, ${money ? 'in the order the money moved' : 'from the address you searched outward'}` },
      legs.map((l) => legItem(l, late.get(l.hop) ? { ...late.get(l.hop), after: late.get(l.hop).after } : null, ctx, nodes))));
}

/**
 * Nothing selected: the answer to the search.
 * @param {object} ans {found, hash, maxHops, dirs, dir, meta, around, liveNext, live}
 * @param {object} ctx {select, link, setDirection, onMore, onSearch, live: {...}}
 */
export function renderAnswer(ans, ctx) {
  const { found } = ans;
  const a = found.address;
  const dir = ans.dir;
  const d = ans.dirs[dir];
  const c = { ...ctx, start: found.hash };
  const none = DIRS.every((x) => !ans.dirs[x].paths.length);
  const view = h('section.insp-view', { dataset: { view: 'answer', hash: found.hash, dir, flagged: String(!!a.flagged), hub: String(!!a.hub), live: a.live ? 'true' : null } },
    heading(2, short(found.hash), { class: 'mono' }),
    fullHash(found.hash),
    roleChips(a).length || a.label ? h('p.chips', null, a.label ? h('span.name', null, a.label) : null, roleChips(a)) : null);
  if (a.flagged) {
    view.append(h('p.verdict', { dataset: { verdict: 'flagged' } }, 'This address is on the sanctions list.'),
      h('p.verdict-sub', null, verdictText(ans.dirs, dir, { flagged: true, maxHops: ans.maxHops })));
  } else {
    view.append(h('p.verdict', null, verdictText(ans.dirs, dir, { flagged: false, maxHops: ans.maxHops })));
  }
  if (none) {
    view.append(h('p.insp-lead', null, 'The crawl kept only the largest counterparties of each address, so no route here is not proof that no connection exists.',
      ans.maxHops < 6 ? ' You can try again with more hops.' : ''));
  }
  view.append(...addressNotes(ans));
  view.append(directionList(ans, c));
  const inv = ctx.investigator?.(); // "Ask about this address" (ui/investigator.js), shown at the end of this view
  if (inv) {
    // the panel sits below the routes, so this button near the top takes the reader to it
    view.append(h('p.inv-jump', null, h('button.btn.btn-small', {
      type: 'button', dataset: { action: 'ask-jump' },
      onclick: () => { inv.scrollIntoView({ block: 'start', behavior: 'smooth' }); inv.querySelector('#inv-q')?.focus({ preventScroll: true }); },
    }, 'Ask Claude about this address')));
  }
  const live = ctx.live;

  if (d.paths.length) {
    const money = d.paths.every((p) => moneyOf(p, dir));
    view.append(h('h3.insp-sub', null, d.paths.length === 1 ? 'This route' : 'These routes', money ? ', in the order the money moved' : ', from this address outward'));
    view.append(h('ol.routes', { dataset: { dir } }, d.paths.map((p, i) => routeItem(p, i, d.paths.length, dir, c, d.fits))));
    if (d.reachable > d.paths.length) {
      view.append(h('p.insp-more', null,
        `${F.count(d.reachable)} sanctioned addresses can be reached this way; ${d.paths.length === 1 ? 'the nearest is' : `the nearest ${F.word(d.paths.length)} are`} shown, one route to each. `,
        d.k < 10 && ctx.onMore ? h('button.btn.btn-small', { type: 'button', dataset: { action: 'more' }, onclick: () => ctx.onMore(dir) }, `Show up to ${Math.min(10, d.reachable)} routes`) : null));
    }
  } else if (!none) {
    view.append(h('p.insp-lead', null, `No ${DIR_NAME[dir]} route within ${F.plural(ans.maxHops, 'hop')}. Choose another answer above to see its routes.`));
  }
  if (ans.around?.found && ans.around.counterparties.length && none) {
    view.append(h('p.insp-lead', { dataset: { notice: 'around' } }, `The graph shows its ${ans.around.counterparties.length === 1 ? 'one counterparty' : `${F.word(ans.around.counterparties.length)} largest counterparties`} by approximate USD. Select one to see its transfers.`));
  }
  if (live) {
    for (const x of [liveNotice(a, live.info(found.hash), { cfg: live.cfg, R: live.rules })].flat()) if (x) view.append(x);
    // An address the crawler never read: offer to read it live.
    if (!a.expanded && !a.liveLookedUp) view.append(renderOffer({ hash: found.hash, address: a, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: (x) => live.onLookup(x, { existed: true }) }));
  }
  if (live && ans.liveNext?.candidates.length && none) {
    view.append(renderFurther({ hash: found.hash, candidates: ans.liveNext.candidates, cypher: ans.liveNext.cypher, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: live.onFurther }));
  }
  if (inv) view.append(inv);
  view.append(h('p.caveat', null, CAVEAT));
  return view;
}

// ------------------------------------------------------------------ address

/**
 * An address selected.
 * @param {object} n the canvas node {hash, address, kind, start, contextOf, dirs}
 * @param {object} ctx {select, link, back, onTrace, edges: arrow[], dir, onCounterparty(cp, n), loadMore(limit)}
 * @returns {{el, setCounterparties(nb, {limit}), setError(err)}}
 */
export function renderAddress(n, ctx) {
  const a = n.address;
  const names = [...n.dirs].map((d) => DIR_NAME[d]);
  const and = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
  const kind = n.start ? 'The address you searched'
    : n.kind === 'context' ? `A counterparty of ${short(n.contextOf)}, added from the side panel`
      : n.kind === 'around' ? 'A counterparty of the address you searched'
        : `On the ${and(names)} ${names.length === 1 ? 'route' : 'routes'}`;
  const copy = h('button.btn', { type: 'button', dataset: { action: 'copy' } }, 'Copy address');
  copy.addEventListener('click', async () => {
    const ok = await copyText(n.hash);
    copy.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { copy.textContent = 'Copy address'; }, 1600);
  });
  const cpBox = h('div.cps-box', { 'aria-live': 'polite', 'aria-busy': 'true' }, h('p.insp-lead', null, 'Asking Relate for its counterparties…'));
  const edges = [...ctx.edges].sort((x, y) => y.usd - x.usd);
  const el = h('section.insp-view', { dataset: { view: 'address', hash: n.hash } },
    h('button.btn.back', { type: 'button', dataset: { action: 'back' }, onclick: () => ctx.back() }, 'Back to the answer'),
    heading(2, short(n.hash), { class: 'mono' }),
    fullHash(n.hash),
    h('p.insp-kind', null, kind),
    roleChips(a).length || a.label ? h('p.chips', null, a.label ? h('span.name', null, a.label) : null, roleChips(a)) : null,
    h('div.actions', null,
      n.start ? null : h('button.btn.btn-go', { type: 'button', dataset: { action: 'trace' }, onclick: () => ctx.onTrace(n.hash) }, 'Trace from this address'),
      copy,
      h('a.btn', { href: F.addressUrl(n.hash), target: '_blank', rel: 'noopener noreferrer', dataset: { action: 'blockscout' } }, 'Open on Blockscout', h('span.vh', null, ' (new tab)'))),
    h('h3.insp-sub', null, 'Transfers shown on the graph'),
    edges.length
      ? h('ul.list.shown', null, edges.map((e) => {
        const out = e.from === n.hash;
        const other = out ? e.to : e.from;
        const otherNode = ctx.nodeOf(other) ?? { hash: other };
        return h('li', { dataset: { flow: e.id } },
          h('p.row', null, h('span.row-what', null, out ? 'Sent to ' : 'Received from ', addrButton(otherNode, ctx, { start: other === ctx.start }))),
          e.flows.map((f) => h('div.row-flow', null,
            h('p.leg-amount', null, amountButton(f, e.from, e.to, ctx), h('span.usd', null, `≈ ${F.usd(f.usd)}`)),
            h('p.leg-meta', null, `${F.dateRange(f.firstAt, f.lastAt)}, ${F.plural(f.count, 'transfer')}`, f.live ? ' ' : null, flowLiveMark(f)))));
      }))
      : h('p.insp-lead', null, 'None.'),
    h('h3.insp-sub', null, 'Largest counterparties in the snapshot'),
    cpBox);

  return {
    el,
    setCounterparties(nb, { limit }) {
      cpBox.removeAttribute('aria-busy');
      if (!nb.found) { cpBox.replaceChildren(h('p.insp-lead', null, 'This address is not in the snapshot.')); return; }
      const list = h('ol.list.cps', null, nb.counterparties.map((cp) => {
        const b = cp.address;
        const drawn = ctx.has(b.hash);
        const flows = [...cp.flows].sort((x, y) => y.usd - x.usd);
        return h('li.cp', { dataset: { hash: b.hash, role: roleOf(b), drawn: drawn ? 'true' : null } },
          h('button.cp-pick', {
            type: 'button', dataset: { pick: b.hash },
            onclick: () => ctx.onCounterparty(cp, nb),
            onmouseenter: () => ctx.link([b.hash]), onmouseleave: () => ctx.link([]),
          }, mark(b, { start: b.hash === ctx.start }), h('span.mono', null, short(b.hash)), b.label ? h('span.name', null, b.label) : null,
          h('span.cp-total', null, `≈ ${F.usd(cp.usd)}`),
          h('span.vh', null, drawn ? ', drawn on the graph: select it' : ', add it to the graph and select it')),
          roleChips(b).length ? h('p.chips.chips-small', null, roleChips(b)) : null,
          h('ul.cp-flows', null, flows.map((f) => {
            const sent = f.from === n.hash;
            return h('li', { dataset: { dir: sent ? 'sent' : 'received', live: f.live ? (f.liveReplaced ? 'updated' : 'added') : null } },
              h('strong', null, `${sent ? 'Sent' : 'Received'} ${F.amount(f.amount, f.asset)}`),
              ` ≈ ${F.usd(f.usd)}, ${F.plural(f.count, 'transfer')}, ${F.dateRange(f.firstAt, f.lastAt)}`, f.live ? ' ' : null, flowLiveMark(f));
          })));
      }));
      cpBox.replaceChildren(
        h('p.insp-lead', null,
          `${F.plural(nb.counterpartyCount, 'counterparty', 'counterparties')} in this snapshot`,
          nb.truncated ? `; the ${F.count(nb.counterparties.length)} largest by approximate USD are listed.` : ', largest first by approximate USD.',
          ' Choose one to add it to the graph and select it. “Sent” and “received” are from this address’s side.'),
        list,
        nb.truncated && limit < 100 ? h('p', null, h('button.btn.btn-small', { type: 'button', dataset: { action: 'more-counterparties' }, onclick: () => ctx.loadMore(100) }, `Show up to ${Math.min(100, nb.counterpartyCount)}`)) : null);
    },
    setError(err) {
      cpBox.removeAttribute('aria-busy');
      cpBox.replaceChildren(h('p.insp-lead', null, `Relate could not list its counterparties: ${err?.message ?? err}. Select the address again to retry.`));
    },
  };
}

// ------------------------------------------------------------------ flow

/**
 * An arrow selected: every flow on it.
 * @param {object} e the canvas edge {id, from, to, kind, flows, dirs, late}
 * @param {object} ctx {select, link, back, dir, timeNote: {kind, text}, nodeOf, start}
 */
export function renderFlow(e, ctx) {
  const node = (hash) => ctx.nodeOf(hash) ?? { hash };
  const total = e.flows.reduce((s, f) => s + (f.usd ?? 0), 0);
  return h('section.insp-view', { dataset: { view: 'flow', flow: e.id } },
    h('button.btn.back', { type: 'button', dataset: { action: 'back' }, onclick: () => ctx.back() }, 'Back to the answer'),
    heading(2, `A flow of ≈ ${F.usd(total)}`),
    h('dl.facts', null,
      h('dt', null, 'From'), h('dd', null, addrButton(node(e.from), ctx, { start: e.from === ctx.start }), h('span.mono.small', null, e.from)),
      h('dt', null, 'To'), h('dd', null, addrButton(node(e.to), ctx, { start: e.to === ctx.start }), h('span.mono.small', null, e.to))),
    h('p.time-note', { dataset: { kind: ctx.timeNote.kind } }, ctx.timeNote.kind === 'late' ? h('span.ln.ln-late', { 'aria-hidden': 'true' }) : null, ctx.timeNote.text),
    e.flows.map((f) => h('section.flow', { dataset: { asset: f.asset, live: f.live ? (f.liveReplaced ? 'updated' : 'added') : null } },
      h('h3.insp-sub', null, f.asset),
      h('dl.facts', null,
        h('dt', null, 'Amount'), h('dd', null, F.amount(f.amount, f.asset)),
        h('dt', null, 'Approximate value'), h('dd', null, F.usd(f.usd)),
        h('dt', null, 'Transfers'), h('dd', null, F.count(f.count)),
        h('dt', null, 'First transfer'), h('dd', null, F.dateTime(f.firstAt)),
        h('dt', null, 'Last transfer'), h('dd', null, F.dateTime(f.lastAt))),
      f.live ? h('p', null, flowLiveMark(f)) : null,
      evidence(f))),
    h('p.caveat', null, 'A flow adds up every transfer of one asset from one address to another in this snapshot.'));
}

// ------------------------------------------------------------------ other states

/** A valid address that is not in the snapshot, with the opt-in live lookup. */
export function renderNotFound(hash, ctx) {
  const live = ctx.live;
  return h('section.insp-view', { dataset: { view: 'not-found', hash } },
    heading(2, short(hash), { class: 'mono' }),
    fullHash(hash),
    h('p.verdict', null, 'This address is not in the snapshot.'),
    h('p', null, `The snapshot holds only addresses near a sanctioned address${ctx.meta?.rules?.rounds ? ` (the crawl went ${F.word(ctx.meta.rules.rounds)} steps out)` : ''}, plus a few control addresses. So this tells you nothing either way about the address.`),
    h('div.actions', null, h('a.btn', { href: F.addressUrl(hash), target: '_blank', rel: 'noopener noreferrer' }, 'Open on Blockscout', h('span.vh', null, ' (new tab)'))),
    live ? renderOffer({ hash, address: null, cfg: live.cfg, R: live.rules, busy: live.busy, onStart: (x) => live.onLookup(x, { existed: false }) }) : null);
}

/** Input that is not an address. `matches` are suggestions for a hub name search. */
export function renderInvalid(text, matches, onPick) {
  return h('section.insp-view', { dataset: { view: 'invalid' } },
    heading(2, matches.length ? 'Pick an address' : 'Not an Ethereum address'),
    matches.length
      ? h('p', null, `Several addresses have a name containing “${text}”. Pick one to trace it:`)
      : h('p', null, 'An Ethereum address is 0x followed by 40 characters, 0 to 9 and a to f. You can also type part of a hub name, such as an exchange, and pick from the suggestions.'),
    matches.length
      ? h('ul.list.pick-list', null, matches.map((m) => h('li', null,
        h('button.cp-pick', { type: 'button', onclick: () => onPick(m.hash) }, mark(m), h('span.mono', null, short(m.hash)), m.label ? h('span.name', null, m.label) : null),
        roleChips(m).length ? h('p.chips.chips-small', null, roleChips(m)) : null)))
      : null);
}

/** A search that failed: timed out, engine restarting, or an engine error. */
export function renderError(err) {
  let title, text;
  if (err?.name === 'TimeoutError' && err.hard) {
    title = 'The search took too long, so the engine is restarting';
    text = 'The database was stopped and is starting again with the same snapshot. This takes a few seconds. Then try again with fewer hops.';
  } else if (err?.name === 'TimeoutError') {
    title = 'The search took too long and was stopped';
    text = 'It ran past its time limit. The data is still loaded. Try again with fewer hops.';
  } else {
    title = 'The search failed';
    text = `Relate reported: ${err?.message ?? err}. Try the search again; if it fails again, reload the page.`;
  }
  return h('section.insp-view', { dataset: { view: err?.name === 'TimeoutError' ? 'timeout' : 'error' } },
    heading(2, title), h('p', null, text));
}
