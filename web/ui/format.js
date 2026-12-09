// Formatting for addresses, amounts, money and dates. Plain functions, no DOM.

export const EXPLORER = 'https://eth.blockscout.com';
export const addressUrl = (hash) => `${EXPLORER}/address/${hash}`;
export const txUrl = (hash) => `${EXPLORER}/tx/${hash}`;

/** 0x1234…abcd: enough to tell addresses apart at a glance; the full hash is always one click away. */
export const shortHash = (h) => (h && h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-4)}` : String(h ?? ''));

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const count = (n) => int.format(n ?? 0);

export const plural = (n, one, many = one + 's') => `${count(n)} ${n === 1 ? one : many}`;

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const word = (n) => NUMBER_WORDS[n] ?? count(n);

/** Amount of an asset, with sensible precision: 33,568.15 ETH, 390.5866 ETH, 0.05 ETH, 102,750,000 USDT, 100.5 USDT. */
export function amount(n, asset) {
  const a = Math.abs(n);
  let digits;
  if (asset === 'ETH') digits = a >= 100 ? 2 : a >= 1 ? 4 : 6;
  else digits = 2;
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(n)} ${asset}`;
}

/** Approximate US dollars: $37,500. Below one dollar: under $1. */
export function usd(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'unknown';
  if (n > 0 && n < 1) return 'under $1';
  return '$' + int.format(n);
}

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });

/** 10 Jan 2025 (UTC). Accepts ISO strings or YYYY-MM-DD. */
export function date(iso) {
  if (!iso) return 'unknown date';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? day.format(t) : String(iso);
}
export function dateTime(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? dayTime.format(t) : String(iso ?? '');
}

const hourMinute = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
/** 14:32, in the visitor's own time zone: when something happened in this session. */
export function clock(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? hourMinute.format(t) : '';
}

/** "10 Jan 2025" when both ends fall on the same day, else "10 Jan 2025 to 1 Feb 2025". */
export function dateRange(a, b) {
  const da = date(a), db = date(b);
  return da === db ? da : `${da} to ${db}`;
}

export function ms(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '?';
  if (n < 1) return `${n.toFixed(2)} ms`;
  if (n < 100) return `${n.toFixed(1)} ms`;
  if (n < 10000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

export function bytes(n) {
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Plain words for the crawler's hub reasons. */
export const HUB_REASON = {
  contract: 'a contract',
  'exchange-label': 'labelled as an exchange',
  'high-activity': 'very high activity',
};
export const hubReasonText = (r) => HUB_REASON[r] ?? 'high traffic';

/** Plain words for the three search directions. */
export const DIRECTION = {
  either: { short: 'Either way', hint: 'Transfers in either direction count, and the hops on one path may point different ways.' },
  received: { short: 'Received from', hint: 'Money that could have moved from a sanctioned address to this one, hop by hop.' },
  sent: { short: 'Sent to', hint: 'Money that could have moved from this address to a sanctioned address, hop by hop.' },
};
