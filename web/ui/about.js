// "What this does and does not show" and the method, written from the
// snapshot's own meta (limitations, rules, dates) and counts from Relate.

import { h, fill } from './dom.js';
import * as F from './format.js';

const RULE_NAMES = {
  minEth: 'Smallest ETH transfer kept (ETH)',
  minStable: 'Smallest stablecoin transfer kept (units of the coin)',
  tokens: 'Stablecoins read',
  topCounterparties: 'Counterparties kept per address',
  hubTransferThreshold: 'Transactions and token transfers above which an address is a hub',
  rounds: 'Steps out from the sanctioned addresses',
  maxHop1Expansions: 'Most addresses one step out that were read in full',
  pageSize: 'Transfers per explorer page',
  ethOrder: 'Order ETH transfers were read in',
  tokenOrder: 'Order stablecoin transfers were read in',
  ethPagesSeed: 'Pages of ETH transfers read per sanctioned address',
  ethPagesOther: 'Pages of ETH transfers read per other address',
  tokenPagesSeed: 'Pages of transfers per stablecoin read per sanctioned address',
  tokenPagesOther: 'Pages of transfers per stablecoin read per other address',
  seedMaxRowsPerStream: 'Most transfers read per sanctioned address and asset',
};

function ruleValue(k, v) {
  if (k === 'tokens' && v && typeof v === 'object') return Object.entries(v).map(([sym, t]) => `${sym} (${t.address})`).join(', ');
  if (typeof v === 'number') return Number.isInteger(v) ? F.count(v) : String(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/**
 * @param {HTMLElement} root
 * @param {{meta: object, stats: object, hubReasons: Array<{reason: string, n: number}>, engineVersion: string}} p
 */
export function renderAbout(root, { meta, stats, hubReasons, engineVersion, liveHost = 'eth.blockscout.com' }) {
  const rules = meta.rules ?? {};
  const s = meta.sanctions ?? {};
  const tokens = Object.keys(rules.tokens ?? {});
  const hubWords = hubReasons
    .filter((r) => r.reason)
    .map((r) => `${F.count(r.n)} ${{ contract: r.n === 1 ? 'contract' : 'contracts', 'exchange-label': r.n === 1 ? 'labelled exchange or service' : 'labelled exchanges and services', 'high-activity': r.n === 1 ? 'very active address' : 'very active addresses' }[r.reason] ?? r.reason}`);

  const limitations = Array.isArray(meta.limitations) ? meta.limitations : [];
  const p = (...c) => h('p', null, ...c);

  fill(root,
    h('div.about-grid', null,
      h('div.about-col', null,
        h('h3', { id: 'about-limits-title' }, 'What this does and does not show'),
        h('p.about-lead', null,
          'A route shows that money could have moved this way, not that it did. Being near a sanctioned address is not evidence of wrongdoing. Tracehop does not grade addresses. It shows the routes and the transfers behind them, and you judge what they mean.'),
        limitations.length ? h('ul.limits', null, limitations.map((l) => h('li', null, l))) : p('The snapshot lists no limitations.'),
        h('p.about-live', { id: 'about-live' }, h('strong', null, 'Live lookup. '),
          `Only when you press “Look up this address on Blockscout” does this page contact ${liveHost}: it reads only that address's own largest transfers (and, if you ask to go one step further, those of up to five of its counterparties), with the same thresholds as the snapshot. What it adds lasts for this session only, and the counts under Snapshot facts above change to include it.`),
      ),
      h('div.about-col', null,
        h('h3', null, 'How the snapshot was built'),
        p('The starting points are the Ethereum addresses on the US Treasury (OFAC) sanctions list',
          s.listUpdatedAt ? `, as of ${F.date(s.listUpdatedAt)}` : '',
          s.count ? `: ${F.count(s.count)} addresses` : '', '. ',
          s.listUrl && /^https?:/.test(s.listUrl) ? h('a', { href: s.listUrl, target: '_blank', rel: 'noopener noreferrer' }, 'The list file used') : null,
          s.source ? h('span.muted', null, ` (${s.source}).`) : null),
        p(`A crawler read their transfers from the ${meta.transactions?.source ?? 'Blockscout'} explorer: ETH`,
          tokens.length ? ` and the stablecoins ${list(tokens)}` : '',
          rules.minEth !== undefined ? `, skipping transfers under ${rules.minEth} ETH` : '',
          rules.minStable !== undefined ? ` or ${F.count(rules.minStable)} of a stablecoin` : '', '. ',
          rules.topCounterparties ? `It kept the ${F.count(rules.topCounterparties)} largest counterparties of each address` : 'It kept the largest counterparties of each address',
          rules.rounds ? ` and went ${F.word(rules.rounds)} steps out` : '', '. ',
          'All transfers of one asset from one address to another are added up into one flow.'),
        p(h('strong', null, 'Hubs. '),
          'A hub is an address that trades with almost everyone: any contract, any address whose Blockscout name or tag marks an exchange or another service (such as a hot wallet, payment processor or mining pool)',
          rules.hubTransferThreshold ? `, or any address with more than ${F.count(rules.hubTransferThreshold)} transactions and token transfers` : '',
          '. ', hubWords.length ? `This snapshot has ${list(hubWords)}. ` : '',
          'A route may start or end at a hub but never passes through one. Through an exchange, nearly any two addresses are linked, so such a route would say nothing.'),
        p(h('strong', null, 'Control addresses. '),
          `${stats.controls ? `The ${F.word(stats.controls)} control addresses are` : 'Control addresses are'} unrelated addresses picked on purpose. Most of them should show no route; if every address had a route, the search would be too loose to mean anything.`),
        p(h('strong', null, 'Amounts. '),
          'USD figures are approximate',
          meta.ethPriceUsd ? `: ETH at ${F.usd(meta.ethPriceUsd)}, each stablecoin at $1` : '', '. ',
          `The snapshot was taken on ${F.date(meta.generatedAt)}`,
          meta.latestBlock ? ` at block ${F.count(meta.latestBlock)}` : '', '.'),
        p(h('strong', null, 'Where it runs. '),
          `This page loads the snapshot into Relate${engineVersion ? ` ${engineVersion}` : ''}, an embedded graph database compiled to WebAssembly, in a worker thread in your browser. Each address is a node and each flow a SENT relationship. Every answer on this page is a Cypher query against that graph, shown in the Cypher bar at the bottom of the page. Nothing you search for leaves your machine, unless you press the live lookup button, which sends that one address to ${liveHost}, or ask the investigator a question.`),
        p(h('strong', null, 'The investigator. '),
          'Under an answer you can ask Claude, Anthropic\'s model, a question about the address. Claude chooses each step and the page runs it here, in Relate. Your question and the graph rows Claude reads are sent through this site\'s relay to Anthropic; the database and every query stay in this browser. The page checks every finding against the graph before it shows it, and marks any it cannot confirm.'),
        Object.keys(rules).length
          ? h('details.rules', null,
            h('summary', null, 'Every setting the crawler used'),
            h('div.table-wrap', { tabindex: '0', role: 'region', 'aria-label': 'Crawler settings' },
              h('table.data.rules-table', null,
                h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Setting'), h('th', { scope: 'col' }, 'Value'), h('th', { scope: 'col' }, 'Name in the snapshot'))),
                h('tbody', null, Object.entries(rules).map(([k, v]) => h('tr', null,
                  h('td', null, RULE_NAMES[k] ?? k), h('td.rule-value', null, ruleValue(k, v)), h('td', null, h('code', null, k))))))))
          : null,
      ),
    ),
  );
}
