// Suggestions while typing, for any <input data-suggest>.
//   data-suggest="go"        click a result to open it (header search, search page, customer list)
//   data-suggest="customer"  click a person or company to pick them (new quote): fills the <select data-suggest-target>
// Arrow keys move, Enter opens/picks, Esc closes. Pressing Enter with nothing highlighted still does a normal search.
(function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ICON = { person: '👤', company: '🏢', order: '#' };
  function mark(text, term) {
    const t = String(text || ''), i = t.toLowerCase().indexOf(term.toLowerCase());
    return i < 0 ? esc(t) : `${esc(t.slice(0, i))}<mark>${esc(t.slice(i, i + term.length))}</mark>${esc(t.slice(i + term.length))}`;
  }
  function attach(input) {
    if (input.dataset.suggestReady) return;
    input.dataset.suggestReady = '1';
    const mode = input.dataset.suggest || 'go';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    const wrap = document.createElement('div');
    wrap.className = 'suggestwrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const list = document.createElement('div');
    list.className = 'suggest';
    list.id = 'suggest-' + Math.random().toString(36).slice(2, 8);
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    wrap.appendChild(list);
    input.setAttribute('aria-controls', list.id);
    let items = [], active = -1, timer, seq = 0;

    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; }
    function choose(i) {
      const it = items[i];
      if (!it) return;
      if (mode === 'customer') {
        const sel = document.querySelector(input.dataset.suggestTarget);
        if (sel) {
          let opt = [...sel.options].find(o => o.value === it.value) || [...sel.options].find(o => o.value.split(':')[0] === it.value.split(':')[0]);
          if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change')); }
        }
        input.value = it.company && it.type === 'person' ? `${it.company} · ${it.label}` : it.label;
        close();
        const btn = input.form && input.form.querySelector('button.primary, button:not([type=button])');
        if (btn) btn.focus();
        return;
      }
      location.href = it.url;
    }
    function render(term) {
      if (!items.length) {
        list.innerHTML = `<div class="suggest-empty">No matches yet. Press Enter to search everything.</div>`;
      } else {
        list.innerHTML = items.map((it, i) => `<a role="option" id="${list.id}-${i}" class="suggest-item${i === active ? ' on' : ''}" href="${esc(it.url || '#')}" data-i="${i}" aria-selected="${i === active}">
          <span class="suggest-icon" aria-hidden="true">${ICON[it.type] || ''}</span>
          <span class="suggest-text"><span class="suggest-line"><strong>${mark(it.label, term)}</strong>${it.company && it.type !== 'company' ? ` <span class="suggest-co">· ${mark(it.company, term)}</span>` : ''}</span>
          ${it.detail ? `<span class="suggest-detail">${mark(it.detail, term)}</span>` : ''}</span></a>`).join('');
      }
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-activedescendant', active >= 0 ? `${list.id}-${active}` : '');
    }
    async function lookup() {
      const term = input.value.trim(), my = ++seq;
      if (term.length < 2) { items = []; close(); return; }
      try {
        const r = await fetch(`/search/suggest?q=${encodeURIComponent(term)}${mode === 'customer' ? '&only=customers' : ''}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        const j = await r.json();
        if (my !== seq) return;
        items = (j.items || []).filter(it => mode !== 'customer' || it.type !== 'order');
        active = -1;
        render(term);
      } catch { close(); }
    }
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(lookup, 150); });
    input.addEventListener('focus', () => { if (input.value.trim().length >= 2 && items.length) render(input.value.trim()); });
    input.addEventListener('keydown', e => {
      if (list.hidden) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) return;
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        render(input.value.trim());
      } else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(active); }
      else if (e.key === 'Escape') { close(); }
    });
    list.addEventListener('mousedown', e => {        // before the input loses focus
      const a = e.target.closest('[data-i]');
      if (!a) return;
      e.preventDefault();
      choose(Number(a.dataset.i));
    });
    input.addEventListener('blur', () => setTimeout(close, 150));
  }
  document.querySelectorAll('input[data-suggest]').forEach(attach);
})();
