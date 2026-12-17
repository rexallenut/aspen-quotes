// Garment form: find a SanMar / S&S style as you type ("NL6210 blue"), pick it, and the form fills itself in.
(function () {
  const input = document.getElementById('styleLookup');
  const box = document.getElementById('lookupResults');
  const form = document.getElementById('itemForm');
  const catField = document.getElementById('catalogField');
  const note = document.getElementById('linkedNote');
  if (!form || !catField) return;
  const f = n => form.querySelector(`[name="${n}"]`);
  const money = n => '$' + Number(n || 0).toFixed(2);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  let results = [], active = -1, timer = null, seq = 0, linkedStyle = '', linkedColor = '';
  let chosenStyle = null;   // an S&S style picked from the suggestions: { id, label }

  function showNote(cat, msg) {
    note.hidden = !cat && !msg; note.textContent = '';
    if (msg) { note.append(el('span', 'muted', msg)); return; }
    if (!cat) return;
    const name = cat.source === 'ss' ? 'S&S' : 'SanMar';
    const costs = Object.entries(cat.sizes || {}).map(([s, v]) => `${s} ${money(v.cost)}`);
    note.append(el('strong', null, `🔗 Linked to ${name}: ${cat.style} · ${cat.color}`), el('span', 'muted', ` Your cost: ${costs.join(' · ')}`));
    const un = el('button', 'link', 'Unlink'); un.type = 'button';
    un.onclick = () => { catField.value = ''; clearSizes(); showNote(null, 'Not linked to a supplier. Blanks for this garment will be ordered by hand.'); };
    note.append(' ', un);
  }
  function clearSizes() { form.querySelectorAll('.sizeinfo').forEach(s => { s.textContent = ''; s.className = 'sizeinfo'; }); form.querySelectorAll('[data-size]').forEach(l => l.classList.remove('nosize')); }
  function markSizes(cat, stock) {
    clearSizes();
    const offered = new Set(Object.keys(cat.sizes || {}));
    form.querySelectorAll('[data-size]').forEach(l => {
      const s = l.dataset.size, info = l.querySelector('.sizeinfo');
      if (!offered.has(s)) { l.classList.add('nosize'); info.textContent = 'not made'; return; }
      const st = stock && stock[s];
      if (st) { info.textContent = st.qty.toLocaleString() + ' in stock'; info.className = 'sizeinfo ' + (st.qty < 24 ? 'low' : 'ok'); info.title = (st.whse || []).filter(w => w.qty).map(w => `${w.name}: ${w.qty}`).join('\n'); }
    });
    const extra = [...offered].filter(s => !form.querySelector(`[data-size="${CSS.escape(s)}"]`));
    if (extra.length) showNoteExtra(extra);
  }
  function showNoteExtra(extra) { note.append(el('div', 'muted', `Also comes in ${extra.join(', ')} (not on your price list).`)); }

  async function loadStock(cat) {
    try {
      const r = await fetch(`/suppliers/stock?source=${encodeURIComponent(cat.source)}&style=${encodeURIComponent(cat.style)}&color=${encodeURIComponent(cat.colorKey)}`, { headers: { Accept: 'application/json' } });
      const j = await r.json();
      markSizes(cat, j.ok ? j.sizes : null);
    } catch { markSizes(cat, null); }
  }

  function pick(c) {
    const cat = { source: c.source, style: c.style, color: c.color, colorKey: c.colorKey, sizes: {} };
    c.sizes.forEach(s => { cat.sizes[s.size] = { cost: s.cost, sku: s.sku, inventoryKey: s.inventoryKey, sizeIndex: s.sizeIndex, supplierSize: s.supplierSize }; });
    catField.value = JSON.stringify(cat);
    f('supplier').value = c.sourceName;
    f('style').value = c.style;
    f('color').value = c.color;
    const title = c.title && !c.title.toLowerCase().includes(String(c.brand).toLowerCase()) ? `${c.brand} ${c.title}` : (c.title || `${c.brand} ${c.style}`);
    f('description').value = title.replace(/<[^>]*>/g, '').trim();
    f('blank_cost').value = c.baseCost.toFixed(2);
    linkedStyle = c.style; linkedColor = c.color;
    close(); input.value = ''; chosenStyle = null;
    showNote(cat); loadStock(cat);
    f('blank_cost').dispatchEvent(new Event('input', { bubbles: true }));
    const first = form.querySelector('[name^="size_"]'); if (first) first.focus();
  }

  // A partial style number shows matching styles first; picking one shows its colors.
  function chooseStyle(st) {
    chosenStyle = { id: st.ssStyleId, label: `${st.brand} ${st.style}` };
    input.value = chosenStyle.label + ' ' + (st.colorWords ? st.colorWords : '');
    input.focus();
    run(st.colorWords || '', st.ssStyleId);
  }
  function renderStyles(styles) {
    box.textContent = ''; results = styles.map(s => ({ ...s, isStyle: true })); active = -1;
    box.append(el('div', 'lookup-msg', 'Matching styles. Pick one to see its colors:'));
    results.forEach((st, i) => {
      const b = el('button', 'lookup-item lookup-style'); b.type = 'button'; b.setAttribute('role', 'option');
      b.append(el('span', 'swatch-blank'));
      const t = el('span', 'lookup-text');
      t.append(el('strong', null, `${st.brand} ${st.style}`), el('span', 'muted', st.title || ''));
      b.append(t, el('span', 'lookup-price muted', 'colors →'), el('span', 'tag', 'S&S'));
      b.onmousedown = ev => ev.preventDefault();
      b.onclick = () => chooseStyle(st);
      box.append(b);
      if (i === 0) b.classList.add('first');
    });
    box.hidden = false; input.setAttribute('aria-expanded', 'true');
  }
  function close() { box.hidden = true; box.textContent = ''; active = -1; input && input.setAttribute('aria-expanded', 'false'); }
  function render(list, msg) {
    box.textContent = ''; results = list; active = -1;
    if (msg) box.append(el('div', 'lookup-msg', msg));
    list.forEach((c, i) => {
      const b = el('button', 'lookup-item'); b.type = 'button'; b.setAttribute('role', 'option');
      if (c.swatch && /^https:\/\//.test(c.swatch)) { const img = el('img'); img.src = c.swatch; img.alt = ''; img.loading = 'lazy'; b.append(img); } else b.append(el('span', 'swatch-blank'));
      const t = el('span', 'lookup-text');
      t.append(el('strong', null, `${c.style} · ${c.color}`), el('span', 'muted', `${c.brand}${c.title ? ' · ' + c.title.replace(/<[^>]*>/g, '') : ''}`));
      b.append(t, el('span', 'lookup-price', c.minCost === c.maxCost ? money(c.minCost) : `${money(c.minCost)}–${money(c.maxCost)}`), el('span', 'tag', c.sourceName === 'SanMar' ? 'SanMar' : 'S&S'));
      b.onmousedown = ev => ev.preventDefault();
      b.onclick = () => pick(c);
      box.append(b);
      if (i === 0) b.classList.add('first');
    });
    box.hidden = !list.length && !msg;
    input.setAttribute('aria-expanded', String(!box.hidden));
  }
  async function run(q, ssStyleId) {
    const my = ++seq;
    render([], 'Searching…');
    try {
      const r = await fetch('/suppliers/search?q=' + encodeURIComponent(q) + (ssStyleId ? '&ss_style=' + encodeURIComponent(ssStyleId) : ''), { headers: { Accept: 'application/json' } });
      const j = await r.json();
      if (my !== seq) return;
      if (j.styles && j.styles.length) return renderStyles(j.styles);
      render(j.results && j.results.length ? j.results : (j.allColors || []), j.message || (j.results && j.results.length ? null : 'Nothing found.'));
    } catch { if (my === seq) render([], 'Couldn\'t search right now.'); }
  }
  if (input) {
    input.addEventListener('input', () => {
      clearTimeout(timer);
      const q = input.value.trim();
      // Still typing after a picked style ("Gildan 5000B nav"): keep that style and filter its colors.
      if (chosenStyle && (q + ' ').toLowerCase().startsWith(chosenStyle.label.toLowerCase() + ' ')) {
        const rest = q.slice(chosenStyle.label.length).trim();
        timer = setTimeout(() => run(rest, chosenStyle.id), 250);
        return;
      }
      chosenStyle = null;
      if (q.length < 2) { close(); return; }
      timer = setTimeout(() => run(q), 350);
    });
    input.addEventListener('keydown', e => {
      const items = [...box.querySelectorAll('.lookup-item')];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); if (!items.length) return;
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items.forEach((x, i) => x.classList.toggle('on', i === active)); items[active].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();                       // never submit the garment form from the search box
        if (results.length) { const r = results[active >= 0 ? active : 0]; r.isStyle ? chooseStyle(r) : pick(r); }
      } else if (e.key === 'Escape') close();
    });
    input.addEventListener('blur', () => setTimeout(close, 150));
  }
  // Changing the style or color by hand unlinks the supplier item (so the wrong blanks can't be ordered).
  ['style', 'color'].forEach(n => f(n) && f(n).addEventListener('input', () => {
    if (catField.value && (f('style').value !== linkedStyle || f('color').value !== linkedColor)) {
      catField.value = ''; clearSizes(); showNote(null, 'Style or color changed by hand, so this garment is no longer linked to a supplier item.');
    }
  }));
  // Editing a garment that was already linked.
  try {
    const cat = catField.value ? JSON.parse(catField.value) : null;
    if (cat) { linkedStyle = f('style').value; linkedColor = f('color').value; showNote(cat); loadStock(cat); }
  } catch {}
})();
