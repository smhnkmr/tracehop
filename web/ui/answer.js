// The three answers to one search, in words, and the rules that pick between
// them. Plain functions, no DOM, so they can be read and tested on their own.
//
// Every search runs all three directions (ui/main.js):
//   received  Received from: money that could have come from a sanctioned address
//   sent      Sent to: money that could have gone to a sanctioned address
//   shared    Shared counterparties: transfers in either direction (the old "Either way")
// For received and sent the time-ordered search runs first; when it finds
// nothing, the plain search runs, and its routes are shown as routes whose
// dates do not fit. Both searches are src/queries.js pathsQuery.

import * as F from './format.js';

export const DIRS = ['received', 'sent', 'shared'];
export const DIR_NAME = { received: 'Received from', sent: 'Sent to', shared: 'Shared counterparties' };

const DAY = 86400000;
const ms = (iso) => Date.parse(iso);

/**
 * Which way the hops of a route point: 'sent' when every hop has a flow away
 * from the searched address, 'received' when every hop has one toward it,
 * 'both' when both are true, null when the hops point different ways.
 * Worked out from the flows here: shapePath's flowDirection can say 'sent' or
 * 'received' for a mixed route when the time check fails before the hop that
 * points the other way.
 */
export function wayOf(path) {
  const hashes = path.nodes.map((a) => a.hash);
  const all = (fwd) => path.steps.every((st, i) => st.flows.some((f) => (fwd ? f.from === hashes[i] && f.to === hashes[i + 1] : f.from === hashes[i + 1] && f.to === hashes[i])));
  const out = all(true), inn = all(false);
  return out && inn ? 'both' : out ? 'sent' : inn ? 'received' : null;
}

/**
 * The direction the money moves along a route, or null when its hops point
 * different ways. Directed answers are what they are; a shared-counterparty
 * route can still run one way throughout.
 */
export function moneyOf(path, dir) {
  if (dir === 'received' || dir === 'sent') return dir;
  const way = wayOf(path);
  if (way === 'both') return lateLegs(path, 'received')?.size === 0 && lateLegs(path, 'sent')?.size !== 0 ? 'received' : 'sent';
  return way;
}

/**
 * The legs of a route whose dates do not fit, walking in the order the money
 * moves. The rule is the one in src/flow-time.js (timeOrdered): keep t, the
 * earliest moment the money can have arrived; a leg fits if one of its flows
 * has a transfer on or after t, and the money then leaves no earlier than
 * max(t, that flow's first transfer). A leg that does not fit is recorded, and
 * the walk starts again from it, so every leg that ends before the money could
 * have arrived is found, not only the first.
 * @returns {Map<number, {days: number, after: number}>|null} hop index (path
 *   order) -> how many days its last transfer comes before t, and the hop whose
 *   first transfer set t; null when the route does not run in that direction.
 */
export function lateLegs(path, money) {
  if (money !== 'sent' && money !== 'received') return null;
  const hashes = path.nodes.map((a) => a.hash);
  const order = path.steps.map((_, i) => i);
  if (money === 'received') order.reverse();
  const late = new Map();
  let t = -Infinity, setBy = -1;
  for (const i of order) {
    const [a, b] = money === 'sent' ? [hashes[i], hashes[i + 1]] : [hashes[i + 1], hashes[i]];
    const flows = path.steps[i].flows.filter((f) => f.from === a && f.to === b);
    if (!flows.length) return null;
    let next = Infinity, nextBy = setBy;
    for (const f of flows) {
      if (ms(f.lastAt) < t) continue;
      const leave = Math.max(t, ms(f.firstAt));
      if (leave < next) { next = leave; nextBy = ms(f.firstAt) > t ? i : setBy; }
    }
    if (next === Infinity) {
      const last = Math.max(...flows.map((f) => ms(f.lastAt)));
      late.set(i, { days: (t - last) / DAY, after: setBy });
      t = Math.min(...flows.map((f) => ms(f.firstAt)));
      setBy = i;
    } else {
      t = next;
      setBy = nextBy;
    }
  }
  return late;
}

/** The legs of a route in the order the money moved: [{hop, from, to, flows}]. Path order when it has no single direction. */
export function legsOf(path, money) {
  const hashes = path.nodes.map((a) => a.hash);
  const legs = [];
  path.steps.forEach((st, i) => {
    if (money === 'sent' || money === 'received') {
      const [from, to] = money === 'sent' ? [hashes[i], hashes[i + 1]] : [hashes[i + 1], hashes[i]];
      legs.push({ hop: i, from, to, flows: st.flows.filter((f) => f.from === from && f.to === to) });
    } else {
      // no single direction: one leg per way the money moved on this hop, path order
      for (const [from, to] of [[hashes[i], hashes[i + 1]], [hashes[i + 1], hashes[i]]]) {
        const flows = st.flows.filter((f) => f.from === from && f.to === to);
        if (flows.length) legs.push({ hop: i, from, to, flows });
      }
    }
  });
  if (money === 'received') legs.reverse();
  return legs;
}

/** "1 hop", "4 hops" */
const hops = (n) => F.plural(n, 'hop');

/** The short value shown next to a direction's name: "4 hops", "2 linked", "none". */
export function shortStatus(a) {
  if (!a?.paths.length) return 'none';
  if (a.dir === 'shared') return `${F.count(a.reachable)} linked`;
  return hops(a.paths[0].hops);
}

/** The one-line status of a direction's answer. */
export function statusText(a, maxHops) {
  if (a.dir === 'shared') {
    return a.paths.length ? `${F.plural(a.reachable, 'sanctioned address', 'sanctioned addresses')} linked` : `None linked within ${hops(maxHops)}`;
  }
  if (!a.paths.length) return `No route within ${hops(maxHops)}`;
  return `${hops(a.paths[0].hops)}, the dates ${a.fits ? 'fit' : 'do not fit'}`;
}

/**
 * Which direction to show first: a directed answer whose dates fit (fewer hops
 * wins, Received from on a tie); otherwise a directed answer whose dates do not
 * fit (the same tie rule); otherwise Shared counterparties when it found any;
 * otherwise Received from.
 */
export function defaultDirection(answers) {
  const directed = ['received', 'sent'].map((d) => answers[d]).filter((a) => a?.paths.length);
  const nearest = (list) => [...list].sort((x, y) => x.paths[0].hops - y.paths[0].hops || (x.dir === 'received' ? -1 : 1))[0].dir;
  const fit = directed.filter((a) => a.fits);
  if (fit.length) return nearest(fit);
  if (directed.length) return nearest(directed);
  if (answers.shared?.paths.length) return 'shared';
  return 'received';
}

const transfers = (n) => `${F.word(n)} ${n === 1 ? 'transfer' : 'transfers'}`;

/**
 * The verdict sentence for the selected direction.
 * @param {object} answers {received, sent, shared}
 * @param {string} dir the selected direction
 * @param {{flagged: boolean, maxHops: number}} o
 */
export function verdictText(answers, dir, { flagged = false, maxHops }) {
  const none = DIRS.every((d) => !answers[d]?.paths.length);
  if (none) return `No route to ${flagged ? 'another' : 'a'} sanctioned address within ${hops(maxHops)} in this snapshot.`;
  const a = answers[dir];
  const one = flagged ? 'another sanctioned address' : 'a sanctioned address';
  const n = a.paths[0]?.hops;
  if (dir === 'received') {
    if (!a.paths.length) return `No route leads from ${one} to this address within ${hops(maxHops)} in this snapshot.`;
    return a.fits ? `Money from ${one} could have reached this address in ${transfers(n)}.` : `A route leads from ${one} to this address, but the dates do not fit.`;
  }
  if (dir === 'sent') {
    if (!a.paths.length) return `No route leads from this address to ${one} within ${hops(maxHops)} in this snapshot.`;
    return a.fits ? `Money from this address could have reached ${one} in ${transfers(n)}.` : `This address paid into a route that leads to ${one}, but the dates do not fit.`;
  }
  if (!a.paths.length) return `No ${flagged ? 'other ' : ''}sanctioned address is linked to this address through shared counterparties within ${hops(maxHops)} in this snapshot.`;
  const k = a.reachable;
  return `This address and ${F.word(k)} ${flagged ? 'other ' : ''}sanctioned ${k === 1 ? 'address are' : 'addresses are'} linked through shared counterparties.`;
}

/**
 * When the route shown is one of several equally short routes to the same
 * sanctioned address: which set it was chosen from, and how. null otherwise.
 * The set is what the search behind the answer returned: for a directed answer
 * whose dates fit, the equally short routes whose dates fit; for one whose
 * dates do not fit, every equally short route in that direction (the
 * time-ordered search found none whose dates fit); for Shared counterparties,
 * every equally short route in either direction. See queries.pathsQuery.
 * @param {object} path a shaped path (flow-time.shapePath)
 * @param {'received'|'sent'|'shared'} dir
 * @param {boolean|null} fits the answer's "dates fit"
 * @returns {{head: string, body: string}|null}
 */
export function tiesText(path, dir, fits) {
  const n = path.equalRoutes ?? 1;
  if (n <= 1) return null;
  const of = `1 of ${path.equalRoutesCapped ? 'at least ' : ''}${F.count(n)} equally short routes`;
  const head = dir === 'received' ? `${of} from this sanctioned address${fits ? ' whose dates fit' : ''}.`
    : dir === 'sent' ? `${of} to this sanctioned address${fits ? ' whose dates fit' : ''}.`
      : `${of} to this sanctioned address, in either direction.`;
  const body = `${dir !== 'shared' && !fits ? 'The dates fit on none of them. ' : ''}Shown: the one that carried the most on its smallest hop; on a tie, the most in total, then the first in address order.`;
  return { head, body };
}

/** "39 days", "1 day", "a few hours": how far a leg's last transfer comes before the money could have arrived. */
export function lateBy(days) {
  if (days < 0.5) return 'a few hours';
  const d = Math.round(days);
  return d === 1 ? '1 day' : `${F.count(d)} days`;
}

/**
 * What one route says about time order, in words: {kind, head, body}.
 * kind 'fits' | 'late' | 'mixed' | 'one-way'
 */
export function routeNote(path, dir) {
  const money = moneyOf(path, dir);
  if (!money) {
    return { kind: 'mixed', head: 'Mixed directions.', body: 'The hops point different ways, so this route connects the two addresses but is not a way money could have travelled from one to the other.' };
  }
  const late = lateLegs(path, money);
  const fits = late && late.size === 0;
  const dates = fits
    ? 'The dates fit: each leg has a transfer on or after the first transfer of the leg before it.'
    : 'The dates do not fit: in the transfers this snapshot holds, a leg ends before the leg before it begins. A flow adds up many transfers, and some addresses have more transfers than were read.';
  if (dir === 'shared') {
    const same = wayOf(path) === 'both'
      ? 'Money moved both ways on every hop, so this is the same kind of route as Sent to and Received from.'
      : `Every hop points the same way, so this is the same kind of route as ${DIR_NAME[money]}.`;
    return { kind: fits ? 'one-way' : 'late', head: same, body: dates };
  }
  return { kind: fits ? 'fits' : 'late', head: '', body: dates };
}
