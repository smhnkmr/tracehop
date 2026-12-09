// Suggestions as you type, as an ARIA combobox: up and down arrows move,
// Enter picks, Escape closes. Each keystroke asks Relate (db.suggest) for
// addresses whose hash starts with, or whose label contains, the text.

import { h } from './dom.js';
import { roleChips, mark } from './inspector.js';
import * as F from './format.js';

export function setupSuggest(input, list, db, onPick) {
  let seq = 0, timer = 0, items = [], active = -1;

  const close = () => {
    clearTimeout(timer);
    seq++; // an answer still on its way is dropped
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    items = []; active = -1;
  };

  const setActive = (i) => {
    active = i;
    [...list.children].forEach((li, j) => li.setAttribute('aria-selected', String(j === i)));
    if (i >= 0) {
      input.setAttribute('aria-activedescendant', list.children[i].id);
      list.children[i].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };

  const pick = (i) => {
    const it = items[i];
    if (!it) return;
    input.value = it.hash;
    close();
    onPick(it.hash);
  };

  async function update() {
    const text = input.value.trim();
    const mine = ++seq;
    if (text.length < 3 || /^0x[0-9a-fA-F]{40}$/.test(text)) { close(); return; }
    let found;
    try { found = await db.suggest(text, { limit: 8 }); } catch { return; }
    if (mine !== seq) return;
    if (!found.length) { close(); return; }
    items = found;
    list.replaceChildren(...found.map((a, i) => h('li.suggestion', {
      id: `suggestion-${i}`, role: 'option', 'aria-selected': 'false', dataset: { hash: a.hash },
      onmousedown: (e) => e.preventDefault(), // keep focus in the input
      onclick: () => pick(i),
    }, mark(a), h('span.mono', null, F.shortHash(a.hash)), a.label ? h('span.suggestion-label', null, a.label) : null, roleChips(a))));
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    setActive(-1);
  }

  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 120); });
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(Math.min(items.length - 1, active + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(Math.max(-1, active - 1)); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(active); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  return { close };
}
