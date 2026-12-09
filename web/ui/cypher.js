// Shows Cypher: a small highlighter (DOM nodes, never HTML strings) and the
// "How this was answered" block that goes under every answer on the page.

import { h } from './dom.js';
import * as F from './format.js';

const KEYWORDS = new Set(('MATCH OPTIONAL WHERE RETURN WITH UNWIND ORDER BY LIMIT SKIP AS AND OR XOR NOT IN CASE WHEN THEN ELSE END ' +
  'DISTINCT ANY ALL SHORTEST ACYCLIC COUNT EXISTS CREATE MERGE DELETE DETACH SET REMOVE DESC ASC IS NULL CALL YIELD ' +
  'STARTS ENDS CONTAINS TRUE FALSE UNION FOREACH').split(' '));

const TOKEN = /(\/\/[^\n]*)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(\$\w+)|(:[A-Za-z_]\w*)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_]\w*)/g;

/** Returns a <code> element with the statement split into highlighted spans. */
export function highlight(text) {
  const code = h('code.cypher');
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) code.append(text.slice(last, m.index));
    const [tok, comment, str, param, label, num, word] = m;
    let cls = null;
    if (comment) cls = 'cy-comment';
    else if (str) cls = 'cy-string';
    else if (param) cls = 'cy-param';
    else if (label) cls = 'cy-label';
    else if (num) cls = 'cy-number';
    else if (word && KEYWORDS.has(word.toUpperCase())) cls = 'cy-keyword';
    code.append(cls ? h(`span.${cls}`, null, tok) : tok);
    last = m.index + tok.length;
  }
  if (last < text.length) code.append(text.slice(last));
  return code;
}

/**
 * The "How this was answered" block.
 * @param {object} p
 * @param {Array<{title: string, statement: string, params: object|null, engineMs: number}>} p.steps
 * @param {number} [p.roundTripMs] time from the page's call to its answer, including the worker
 * @param {(statement: string, params: object|null) => void} [p.onEdit] opens a statement in the console
 * @param {boolean} [p.open]
 */
export function answered({ steps, roundTripMs, onEdit, open = false, note = null, intro = null }) {
  const engine = steps.reduce((t, s) => t + (s.engineMs ?? 0), 0);
  const details = h('details.answered', { open: open || null },
    h('summary', null,
      h('span.answered-title', null, 'How this was answered'),
      h('span.answered-sub', null, `${F.plural(steps.length, 'Cypher statement')}, ${F.ms(engine)} inside Relate`)),
  );
  details.append(h('p.answered-intro', null, intro ?? [
    'Relate, the graph database running in this page, ran ',
    steps.length === 1 ? 'this statement' : 'these statements',
    ' against the snapshot. Nothing was sent to a server.']));
  steps.forEach((s, i) => {
    details.append(h('section.statement', { dataset: { step: i + 1 } },
      h('div.statement-head', null,
        h('h4', null, steps.length > 1 ? `${i + 1}. ${s.title}` : s.title),
        h('span.statement-time', null, `${F.ms(s.engineMs)} in Relate`)),
      h('pre.code', { tabindex: '0', 'aria-label': `Cypher: ${s.title}` }, highlight(s.statement.trim())),
      s.params && Object.keys(s.params).length
        ? h('div.params', null, h('span.params-label', null, 'Parameters'), h('pre.code.code-params', { tabindex: '0' }, h('code', null, JSON.stringify(s.params, null, 2))))
        : null,
      onEdit ? h('button.btn.btn-quiet', { type: 'button', onclick: () => onEdit(s.statement.trim(), s.params ?? null) }, 'Edit and run in the query console') : null,
    ));
  });
  if (note) details.append(h('p.answered-foot', null, note));
  if (roundTripMs !== undefined) {
    details.append(h('p.answered-foot', null, `From pressing the button to the answer arriving in this page, including the trip to the database's worker thread: ${F.ms(roundTripMs)}.`));
  }
  return details;
}
