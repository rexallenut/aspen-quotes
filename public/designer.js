// Website product designer: color, logo, spots, sizes → live price → cart (with a mockup picture).
(function () {
  const el = document.getElementById('designer-data');
  if (!el) return;
  const D = JSON.parse(el.textContent);
  const base = D.base || '';
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const money = n => '$' + Number(n || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const SHOWABLE = /\.(png|jpe?g|svg|gif|webp)$/i;
  const MAX = 3;
  const load = src => new Promise(res => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });

  const pressed = document.querySelector('[data-swatch][aria-pressed="true"]');
  const state = {
    color: D.colors.find(c => pressed && c.key === pressed.dataset.key && c.front) || D.colors.find(c => c.front),
    view: 'front', logo: null, picks: new Map(), qty: {}
  };
  const stageImg = $('stageimg'), boxes = $('boxes');

  // ---------- color ----------
  document.querySelectorAll('[data-swatch]').forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    const c = D.colors.find(x => x.key === a.dataset.key);
    if (!c || !c.front) { a.title = `${a.dataset.name}: no photo yet. Request a quote for this color.`; return; }
    state.color = c;
    document.querySelectorAll('[data-swatch]').forEach(x => x.setAttribute('aria-pressed', x === a ? 'true' : 'false'));
    $('colorname').textContent = c.name;
    $('quotebtn').href = a.dataset.quote;
    history.replaceState(null, '', a.href);
    if (state.view === 'back' && !c.back) state.view = 'front';
    showView(); sizesUI(); price();
  }));

  // ---------- front / back ----------
  document.querySelectorAll('[data-dview]').forEach(b => b.addEventListener('click', () => { state.view = b.dataset.dview; showView(); }));
  function showView() {
    const src = state.view === 'back' ? state.color.back : state.color.front;
    if (!src) state.view = 'front';
    stageImg.src = state.view === 'back' ? state.color.back : state.color.front;
    document.querySelectorAll('[data-dview]').forEach(b => {
      b.setAttribute('aria-pressed', b.dataset.dview === state.view ? 'true' : 'false');
      if (b.dataset.dview === 'back') b.hidden = !state.color.back;
    });
    drawBoxes();
  }
  // The logo's size inside a box (px), fitted to the box and the size slider. fx/fy (0–1) place it within the
  // room left over, so it can never go outside the print area.
  const TYPICAL = 3.5 / 1.5;
  function logoRect(bw, bh, pick, art) {
    const a = (art && art.aspect) || TYPICAL, k = pick.scale / 100;
    let w = bw, h = w / a;
    if (h > bh) { h = bh; w = h * a; }
    w *= k; h *= k;
    return { w, h, x: (bw - w) * pick.fx, y: (bh - h) * pick.fy };
  }
  function drawBoxes() {
    boxes.innerHTML = '';
    for (const l of D.locs.filter(x => x.view === state.view)) {
      const pick = state.picks.get(l.key), art = pick && (pick.logo || state.logo);
      const b = document.createElement(pick ? 'div' : 'button');
      b.className = 'pbox' + (pick ? ' on' : ' hint');
      b.style.cssText = `left:${l.box.x}%;top:${l.box.y}%;width:${l.box.w}%;height:${l.box.h}%`;
      if (!pick) {
        b.type = 'button';
        b.setAttribute('aria-label', `Add logo: ${l.name}`);
        b.addEventListener('click', () => toggle(l.key));
        boxes.appendChild(b);
        continue;
      }
      boxes.appendChild(b);
      const bw = b.clientWidth, bh = b.clientHeight;
      if (!bw || !bh) continue;
      const r = logoRect(bw, bh, pick, art);
      const g = document.createElement('div');
      g.className = 'plogo';
      g.tabIndex = 0;
      g.setAttribute('role', 'slider');
      g.setAttribute('aria-label', `${l.name} logo position. Drag it, or use the arrow keys.`);
      g.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px`;
      if (art && art.url) { const im = document.createElement('img'); im.src = art.url; im.alt = ''; im.draggable = false; g.appendChild(im); }
      else g.innerHTML = `<span class="ph">${art ? esc(art.name) : 'Your logo'}</span>`;
      b.appendChild(g);
      const place = () => { const q = logoRect(bw, bh, pick, art); g.style.left = q.x + 'px'; g.style.top = q.y + 'px'; };
      g.addEventListener('pointerdown', e => {
        e.preventDefault();
        g.setPointerCapture(e.pointerId);
        const sx = e.clientX, sy = e.clientY, fx0 = pick.fx, fy0 = pick.fy, roomX = bw - r.w, roomY = bh - r.h;
        g.classList.add('dragging');
        const move = ev => {
          pick.fx = roomX > 0.5 ? Math.min(1, Math.max(0, fx0 + (ev.clientX - sx) / roomX)) : 0.5;
          pick.fy = roomY > 0.5 ? Math.min(1, Math.max(0, fy0 + (ev.clientY - sy) / roomY)) : 0.5;
          place();
        };
        const up = () => { g.classList.remove('dragging'); g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up); syncLoc(l.key); };
        g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
      });
      g.addEventListener('keydown', e => {
        const d = { ArrowLeft: [-0.05, 0], ArrowRight: [0.05, 0], ArrowUp: [0, -0.05], ArrowDown: [0, 0.05] }[e.key];
        if (!d) return;
        e.preventDefault();
        pick.fx = Math.min(1, Math.max(0, pick.fx + d[0])); pick.fy = Math.min(1, Math.max(0, pick.fy + d[1]));
        place(); syncLoc(l.key);
      });
    }
  }
  stageImg.addEventListener('load', drawBoxes);
  let rz; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(drawBoxes, 150); });

  // ---------- spots ----------
  function locsUI() {
    $('locs').innerHTML = D.locs.map(l => `
      <div class="loc" data-loc="${esc(l.key)}">
        <label class="lhead"><input type="checkbox" data-pick> ${esc(l.name)} <span class="lsize">up to ${esc(l.size)}</span></label>
        <div class="lopts">
          ${l.methods.length > 1 ? `<span class="seg" role="group" aria-label="Decoration">${l.methods.map(m => `<button type="button" data-method="${m}" aria-pressed="false">${esc(D.methods[m] || m)}</button>`).join('')}</span>`
            : `<span>${esc(D.methods[l.methods[0]] || l.methods[0])}</span>`}
          <label data-inkwrap>Ink colors <select data-inks>${[1, 2, 3, 4, 5, 6].map(n => `<option>${n}</option>`).join('')}</select></label>
          <label>Size <input type="range" min="30" max="100" step="5" value="100" data-scale aria-label="Logo size"></label>
          <button type="button" class="linklike" data-center>Center it</button>
          <span><button type="button" class="linklike" data-other>Use a different logo here</button><input type="file" hidden data-otherfile accept=".png,.jpg,.jpeg,.svg,.pdf,.ai,.eps,.psd,.tif,.tiff"></span>
          <span class="hint" data-othername></span>
        </div>
      </div>`).join('');
    document.querySelectorAll('.loc').forEach(card => {
      const key = card.dataset.loc;
      card.querySelector('[data-pick]').addEventListener('change', () => toggle(key));
      card.querySelectorAll('[data-method]').forEach(b => b.addEventListener('click', () => { const p = state.picks.get(key); if (p) { p.method = b.dataset.method; syncLoc(key); price(); } }));
      card.querySelector('[data-inks]').addEventListener('change', e => { const p = state.picks.get(key); if (p) { p.inks = Number(e.target.value); price(); } });
      const sc = card.querySelector('[data-scale]');
      sc.addEventListener('input', e => { const p = state.picks.get(key); if (p) { p.scale = Number(e.target.value); drawBoxes(); price(); } });
      card.querySelector('[data-center]').addEventListener('click', () => { const p = state.picks.get(key); if (p) { p.fx = 0.5; p.fy = 0.5; drawBoxes(); } });
      const of = card.querySelector('[data-otherfile]');
      card.querySelector('[data-other]').addEventListener('click', () => of.click());
      of.addEventListener('change', async () => {
        if (!of.files[0]) return;
        const p = state.picks.get(key); if (!p) return;
        const up = await upload(of.files[0], card.querySelector('[data-othername]'));
        if (up) { p.logo = up; syncLoc(key); drawBoxes(); price(); }
      });
    });
  }
  function toggle(key) {
    const l = D.locs.find(x => x.key === key);
    if (state.picks.has(key)) state.picks.delete(key);
    else {
      if (state.picks.size >= MAX) { $('problem').textContent = `You can pick up to ${MAX} spots online. For more, request a quote.`; syncLoc(key); return; }
      state.picks.set(key, { method: l.methods[0], inks: 1, scale: l.scale || 100, logo: null, fx: 0.5, fy: l.fy == null ? 0.5 : l.fy });
      if (l.view !== state.view && (l.view === 'front' || state.color.back)) { state.view = l.view; showView(); }
    }
    syncLoc(key); drawBoxes(); price();
  }
  function syncLoc(key) {
    const card = document.querySelector(`.loc[data-loc="${CSS.escape(key)}"]`), p = state.picks.get(key);
    card.classList.toggle('on', !!p);
    card.querySelector('[data-pick]').checked = !!p;
    if (!p) return;
    card.querySelectorAll('[data-method]').forEach(b => b.setAttribute('aria-pressed', b.dataset.method === p.method ? 'true' : 'false'));
    card.querySelector('[data-inkwrap]').hidden = p.method !== 'screen';
    card.querySelector('[data-scale]').value = p.scale;
    card.querySelector('[data-othername]').textContent = p.logo ? `Logo here: ${p.logo.name}` : '';
  }

  // ---------- logo upload ----------
  async function upload(file, msgEl) {
    msgEl.className = 'hint'; msgEl.textContent = `Uploading ${file.name}…`;
    if (file.size > 25 * 1024 * 1024) { msgEl.className = 'hint err'; msgEl.textContent = 'That file is over 25 MB. Email it to us instead.'; return null; }
    const fd = new FormData(); fd.append('file', file);
    try {
      const r = await fetch(`${base}/art`, { method: 'POST', body: fd, credentials: 'same-origin' });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'That upload didn\'t work.');
      const show = SHOWABLE.test(file.name);
      msgEl.textContent = show ? 'Uploaded. Drag the size slider to fit it.' : 'Uploaded. We can\'t preview this file type here, but our art team will use it for your proof.';
      const url = show ? URL.createObjectURL(file) : null;
      let aspect = null;
      if (url) { const im = await load(url); if (im && im.naturalWidth && im.naturalHeight) aspect = im.naturalWidth / im.naturalHeight; }
      return { id: j.id, name: file.name, url, aspect };
    } catch (e) { msgEl.className = 'hint err'; msgEl.textContent = e.message; return null; }
  }
  const drop = $('drop'), fileIn = $('logofile');
  async function mainLogo(file) {
    const up = await upload(file, $('logomsg'));
    if (!up) return;
    state.logo = up;
    $('droptext').innerHTML = `<strong>${esc(up.name)}</strong><br><span class="muted">Tap to change</span>`;
    drop.querySelectorAll('img').forEach(i => i.remove());
    if (up.url) { const i = document.createElement('img'); i.src = up.url; i.alt = ''; drop.insertBefore(i, $('droptext')); }
    if (!state.picks.size && D.locs.length) toggle((D.locs.find(l => l.key === 'left-chest' || l.key === 'front') || D.locs[0]).key);
    drawBoxes(); price();
  }
  fileIn.addEventListener('change', () => fileIn.files[0] && mainLogo(fileIn.files[0]));
  ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) mainLogo(f); });

  // ---------- sizes ----------
  function sizesUI() {
    const g = $('sizegrid');
    g.innerHTML = state.color.sizes.map(s => `<label>${esc(s)}<input type="number" inputmode="numeric" min="0" max="5000" step="1" data-size="${esc(s)}" value="${state.qty[s] || ''}" placeholder="0"></label>`).join('');
    for (const s of Object.keys(state.qty)) if (!state.color.sizes.includes(s)) delete state.qty[s];
    g.querySelectorAll('input').forEach(i => i.addEventListener('input', () => {
      const n = Math.max(0, Math.floor(Number(i.value) || 0));
      if (n) state.qty[i.dataset.size] = n; else delete state.qty[i.dataset.size];
      price();
    }));
    totalQty();
  }
  const totalQty = () => { const n = Object.values(state.qty).reduce((a, b) => a + b, 0); $('qtytotal').textContent = n ? `${n} pieces` : ''; return n; };

  // ---------- price ----------
  function body() {
    return { productId: D.productId, colorKey: state.color.key, sizes: state.qty, notes: $('notes').value,
      placements: [...state.picks].map(([loc, p]) => { const a = p.logo || state.logo || {}; return { loc, method: p.method, inks: p.inks, scale: p.scale, art: a.id || null, aspect: a.aspect || null, fx: p.fx, fy: p.fy }; }) };
  }
  let timer, seq = 0, ready = false;
  function price() {
    totalQty();
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const my = ++seq, b = body();
      ready = false; $('addcart').disabled = true;
      if (!b.placements.length) return show({ problem: state.logo ? 'Pick where your logo goes.' : 'Upload your logo and pick where it goes.' });
      try {
        const r = await fetch(`${base}/price`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), credentials: 'same-origin' });
        const j = await r.json();
        if (my !== seq) return;
        show(j);
      } catch { if (my === seq) show({ problem: 'We couldn\'t get a price just now. Check your connection.' }); }
    }, 250);
  }
  function show(j) {
    const noArt = [...state.picks.values()].some(p => !(p.logo || state.logo));
    $('price').textContent = j.total != null && j.qty ? money(j.total) : '—';
    $('each').innerHTML = j.total != null && j.qty ? `${money(j.each)} each<br>${j.qty} pieces` : '';
    $('breakdown').textContent = (j.breakdown || []).map(x => `${x.name}: ${x.method}, about ${x.w}″ × ${x.h}″${x.inks ? `, ${x.inks} color${x.inks > 1 ? 's' : ''}` : ''}${x.stitches ? ` (~${x.stitches.toLocaleString()} stitches)` : ''}`).join(' · ');
    const problem = j.error || j.problem || (noArt ? 'Upload your logo to add this to your cart.' : '');
    $('problem').textContent = problem;
    ready = !problem && j.total != null;
    $('addcart').disabled = !ready;
  }

  // ---------- mockup picture + add to cart ----------
  async function viewCanvas(view) {
    const src = view === 'back' ? state.color.back : state.color.front;
    const photo = src && await load(src);
    if (!photo) return null;
    const w = Math.min(700, photo.naturalWidth), h = Math.round(photo.naturalHeight * w / photo.naturalWidth);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(photo, 0, 0, w, h);
    for (const l of D.locs.filter(x => x.view === view)) {
      const p = state.picks.get(l.key); if (!p) continue;
      const art = p.logo || state.logo;
      const BW = l.box.w / 100 * w, BH = l.box.h / 100 * h, BX = l.box.x / 100 * w, BY = l.box.y / 100 * h;
      const r = logoRect(BW, BH, p, art);
      const im = art && art.url && await load(art.url);
      if (im) g.drawImage(im, BX + r.x, BY + r.y, r.w, r.h);
      else {
        g.strokeStyle = '#E3A93B'; g.lineWidth = 2; g.setLineDash([6, 4]); g.strokeRect(BX + r.x, BY + r.y, r.w, r.h);
        g.fillStyle = '#8a5a12'; g.font = `bold ${Math.max(11, Math.round(w / 45))}px sans-serif`; g.textAlign = 'center'; g.fillText('Your logo', BX + r.x + r.w / 2, BY + r.y + r.h / 2);
      }
    }
    return c;
  }
  async function mockup() {
    try {
      const views = ['front', 'back'].filter(v => D.locs.some(l => l.view === v && state.picks.has(l.key)));
      const cs = (await Promise.all(views.map(viewCanvas))).filter(Boolean);
      if (!cs.length) return null;
      const H = Math.max(...cs.map(c => c.height)), W = cs.reduce((a, c) => a + c.width, 0);
      const out = document.createElement('canvas'); out.width = W; out.height = H;
      const g = out.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
      let x = 0; for (const c of cs) { g.drawImage(c, x, (H - c.height) / 2); x += c.width; }
      return out.toDataURL('image/png');
    } catch { return null; }
  }
  $('addcart').addEventListener('click', async () => {
    if (!ready) return;
    const btn = $('addcart'); btn.disabled = true; btn.textContent = 'Adding…';
    try {
      const r = await fetch(`${base}/cart/add`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body(), mockup: await mockup() }), credentials: 'same-origin' });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'That didn\'t work.');
      let n = $('cartn');
      if (!n) { n = document.createElement('span'); n.className = 'cartn'; n.id = 'cartn'; document.querySelector('.carticon').appendChild(n); }
      n.textContent = j.count;
      const t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status');
      t.innerHTML = `Added to your cart. <a href="${base}/cart">View cart →</a>`;
      document.body.appendChild(t); setTimeout(() => t.remove(), 7000);
    } catch (e) { $('problem').textContent = e.message; }
    btn.textContent = 'Add to cart'; btn.disabled = !ready;
  });

  locsUI(); sizesUI(); showView(); price();
})();
