// The label policy, in JavaScript. The same rule as crawler/crawl_logic.py public_label():
// third-party names and tags about real addresses are not stored or shown, except the
// name of a hub, which explains why paths skip it. test/label-policy-test.mjs runs both
// on the same cases and fails if they disagree.

export const LABEL_BLOCKLIST = [
  'launder', 'compromis', 'hack', 'exploit', 'scam', 'phish', 'stolen', 'theft', 'thief',
  'heist', 'drain', 'fraud', 'attacker', 'rug', 'sanction', 'ofac', 'blocked',
];

/**
 * The name that may be stored and shown for an address, or null.
 * Non-hubs get null. A hub keeps its label unless it contains a blocklisted word
 * (case-insensitive) or ends with ".eth". Empty or non-string input gives null.
 */
export function publicLabel(label, hub) {
  if (!hub || typeof label !== 'string') return null;
  const text = label.trim();
  if (!text) return null;
  const low = text.toLowerCase();
  if (low.endsWith('.eth') || LABEL_BLOCKLIST.some((w) => low.includes(w))) return null;
  return label;
}
