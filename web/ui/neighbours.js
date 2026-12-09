// The neighbourhood panel: one address, its largest counterparties and every
// flow with each, with a way to search for paths from any of them.

import { h, copyButton } from './dom.js';
import { addressLink, roleTags } from './route.js';
import { answered } from './cypher.js';
import { flowLiveMark } from './live.js';
import * as F from './format.js';

export function renderNeighbourhood(n, ctx, { roundTripMs, limit }) {
  if (!n.found) {
    return h('div.nbr', { dataset: { status: 'not-found' } }, h('h2', null, 'Neighbours'), h('p', null, 'That address is not in the snapshot.'));
  }
  const c = n.center;
  const short = F.shortHash(c.hash);
  const tags = roleTags(c);
  const list = h('ol.cps');
  for (const cp of n.counterparties) list.append(counterparty(cp, c.hash, ctx));
  return h('div.nbr', { dataset: { status: 'ok', hash: c.hash } },
    h('h2', { tabindex: '-1' }, 'Neighbours of ', h('span.mono', null, short)),
    h('div.addr-line', null, addressLink(c.hash), copyButton(c.hash),
      h('button.btn.btn-small', { type: 'button', onclick: () => ctx.onSearch(c.hash), dataset: { search: c.hash } }, 'Find paths from here')),
    c.label || tags.length ? h('div.who', null, c.label ? h('span.name', null, c.label) : null, tags) : null,
    h('p.nbr-summary', null,
      `${F.plural(n.counterpartyCount, 'counterparty', 'counterparties')} in this snapshot`,
      n.truncated ? `; the ${F.count(n.counterparties.length)} largest by approximate USD are shown.` : ', largest first by approximate USD.',
      ` “Sent” and “received” are from ${short}'s side.`),
    n.truncated && limit < 100 ? h('p', null, h('button.btn.btn-quiet', { type: 'button', onclick: () => ctx.onNeighbours(c.hash, 100) }, `Show up to ${Math.min(100, n.counterpartyCount)}`)) : null,
    list,
    answered({ steps: (n.cypher ?? []).map((s) => ({ ...s, title: 'Counterparties and flows of one address' })), roundTripMs, onEdit: ctx.onEdit }),
  );
}

function counterparty(cp, centerHash, ctx) {
  const a = cp.address;
  const tags = roleTags(a);
  const flows = [...cp.flows].sort((x, y) => y.usd - x.usd);
  return h('li.cp', { dataset: { hash: a.hash, role: a.flagged ? 'flagged' : a.hub ? 'hub' : 'plain' } },
    h('div.cp-head', null,
      h('span.cp-marker', { 'aria-hidden': 'true' }),
      addressLink(a.hash), copyButton(a.hash),
      h('span.cp-total', null, `≈ ${F.usd(cp.usd)}`)),
    a.label || tags.length ? h('div.who', null, a.label ? h('span.name', null, a.label) : null, tags) : null,
    h('ul.cp-flows', null, flows.map((f) => {
      const sent = f.from === centerHash;
      return h('li', { dataset: { dir: sent ? 'sent' : 'received', live: f.live ? (f.liveReplaced ? 'updated' : 'added') : null } },
        h('span', null, h('strong', null, `${sent ? 'Sent' : 'Received'} ${F.amount(f.amount, f.asset)}`),
          ` ≈ ${F.usd(f.usd)}, ${F.plural(f.count, 'transfer')}, ${F.dateRange(f.firstAt, f.lastAt)}`), f.live ? ' ' : null, flowLiveMark(f));
    })),
    h('div.cp-actions', null,
      h('button.btn.btn-small', { type: 'button', onclick: () => ctx.onSearch(a.hash), dataset: { search: a.hash }, 'aria-label': `Find paths from ${F.shortHash(a.hash)}` }, 'Find paths from here'),
      h('button.btn.btn-small.btn-quiet', { type: 'button', onclick: () => ctx.onNeighbours(a.hash), dataset: { neighbours: a.hash }, 'aria-label': `Show the neighbours of ${F.shortHash(a.hash)}` }, 'Its neighbours')),
  );
}
