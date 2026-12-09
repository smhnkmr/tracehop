// The query bar along the bottom. Closed, it is one line: the path statement
// behind the selected answer and its time in Relate. Open, it holds the
// statements that produced the current answer ("How this was answered"), each
// with "Edit and run", and the read-only query console (ui/console.js).

import { h, fill } from './dom.js';
import * as F from './format.js';
import { statementList } from './cypher.js';
import { setupConsole } from './console.js';

/**
 * @param {HTMLElement} root the #query section
 * @param {{query: Function}} db
 */
export function setupQueryBar(root, db) {
  const toggle = root.querySelector('#q-toggle');
  const line = root.querySelector('#q-line');
  const ms = root.querySelector('#q-ms');
  const panel = root.querySelector('#q-panel');
  const how = root.querySelector('#how');
  const howTitle = root.querySelector('#how-title');
  const con = setupConsole(root.querySelector('#console'), db);

  function setOpen(open) {
    panel.hidden = !open;
    root.dataset.open = String(open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.querySelector('.q-word').textContent = open ? 'Close' : 'Open';
  }
  toggle.addEventListener('click', () => setOpen(panel.hidden));
  // the whole line opens and closes it for a pointer; the button is the keyboard way
  root.querySelector('.q-line').addEventListener('click', (e) => { if (!e.target.closest('button')) setOpen(panel.hidden); });
  setOpen(false);

  const api = {
    /** Opens the console with a statement and its parameters. */
    edit(statement, params) {
      setOpen(true);
      con.open(statement, params);
    },
    /** The one-line statement and its time, or a placeholder. */
    setLine(step, placeholder = 'No statement has run yet.') {
      if (step) {
        line.textContent = step.statement.replace(/\s+/g, ' ').trim();
        line.title = step.title ?? '';
        ms.textContent = `${F.ms(step.engineMs)} in Relate`;
        root.dataset.statement = step.key ?? '';
      } else {
        line.textContent = placeholder;
        line.title = '';
        ms.textContent = '';
        delete root.dataset.statement;
      }
    },
    /**
     * What "How this was answered" lists.
     * @param {{title?: string, steps: object[], roundTripMs?: number, intro?: any, note?: string}} o
     */
    setSteps({ title = 'How this was answered', steps, roundTripMs, intro, note }) {
      howTitle.textContent = title;
      fill(how, steps.length ? statementList({ steps, roundTripMs, intro, note, onEdit: (s, p) => api.edit(s, p) }) : h('p.answered-intro', null, 'Nothing has run yet.'));
    },
    setOpen,
    get open() { return !panel.hidden; },
    console: con,
  };
  return api;
}
