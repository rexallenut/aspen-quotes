// Website product designer: color, logo, spots, sizes → live price → cart (with a mockup picture).
(function () {
  const el = document.getElementById('designer-data');
  if (!el) return;
  const D = JSON.parse(el.textContent);
  const base = D.base || '';
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const money = n => '$' + Number(n || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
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
    foldColors(true);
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

  // The logo's size in inches, as the customer drags the slider (same math as the price).
  function inchesOf(l, pick) {
    const art = pick.logo || state.logo, a = (art && art.aspect) || TYPICAL, k = pick.scale / 100;
    let w = l.inches.w, h = w / a;
    if (h > l.inches.h) { h = l.inches.h; w = h * a; }
    return { w: Math.round(w * k * 10) / 10, h: Math.round(h * k * 10) / 10 };
  }
  function sizeOut(key) {
    const l = D.locs.find(x => x.key === key), p = state.picks.get(key);
    const out = document.querySelector(`.loc[data-loc="${CSS.escape(key)}"] [data-sizeout]`);
    if (!out || !l || !p || !l.inches) return;
    const i = inchesOf(l, p);
    out.textContent = `${i.w}″ × ${i.h}″`;
  }
  const refreshSizes = () => { for (const key of state.picks.keys()) sizeOut(key); };

  // Colors fold up to the chosen one; "Change color" opens them again.
  const swatchBox = $('swatches'), colorToggle = $('colortoggle');
  function foldColors(fold) {
    if (!swatchBox || !colorToggle) return;
    swatchBox.classList.toggle('folded', fold);
    colorToggle.hidden = false;
    colorToggle.textContent = fold ? `Change color (${D.colors.length})` : 'Done';
    colorToggle.setAttribute('aria-expanded', fold ? 'false' : 'true');
  }
  // All colors show when the page opens; they fold only after the customer picks one.
  if (colorToggle) colorToggle.addEventListener('click', () => foldColors(!swatchBox.classList.contains('folded')));

  // Zoom: the photo starts small enough to show the whole garment; − and + change it.
  const ZOOMS = [0.55, 0.7, 0.85, 1, 1.2, 1.45];
  let zoomAt = 2;
  const stageEl = $('stage');
  function setZoom(i) {
    zoomAt = Math.max(0, Math.min(ZOOMS.length - 1, i));
    stageEl.style.setProperty('--z', ZOOMS[zoomAt]);
    $('zoomout').disabled = zoomAt === 0; $('zoomin').disabled = zoomAt === ZOOMS.length - 1;
    drawBoxes();
  }
  $('zoomout').addEventListener('click', () => setZoom(zoomAt - 1));
  $('zoomin').addEventListener('click', () => setZoom(zoomAt + 1));

  // On a wide screen the price and Add to cart sit under the shirt (which stays on screen); on a phone, after the options.
  const priceBox = $('pricebox'), dock = $('dock'), wide = window.matchMedia('(min-width: 1060px)');
  const placePrice = () => { if (!priceBox || !dock) return; if (wide.matches) dock.appendChild(priceBox); else $('pricehome').appendChild(priceBox); };
  if (priceBox) { const home = document.createElement('div'); home.id = 'pricehome'; priceBox.parentNode.insertBefore(home, priceBox); home.appendChild(priceBox); }
  wide.addEventListener ? wide.addEventListener('change', placePrice) : wide.addListener(placePrice);
  placePrice();

  // A short message under the spots that fades after a few seconds.
  let noteTimer;
  function note(text) {
    const n = $('locnote'); if (!n) return;
    n.textContent = text; clearTimeout(noteTimer); noteTimer = setTimeout(() => { n.textContent = ''; }, 6000);
  }

  // ---------- spots ----------
  // Method names with their minimum when they differ ("Screen print · 12+", "DTF · 4+").
  const mlabel = m => {
    const name = D.methods[m] || m;
    if (!D.screenMin || !D.smallMin || D.screenMin === D.smallMin) return name;
    return `${name} · ${m === 'screen' ? D.screenMin : D.smallMin}+`;
  };
  function locsUI() {
    $('locs').innerHTML = D.locs.map(l => `
      <div class="loc" data-loc="${esc(l.key)}">
        <label class="lhead"><input type="checkbox" data-pick> ${esc(l.name)} <span class="lsize">up to ${esc(l.size)}</span></label>
        <div class="lopts">
          ${l.methods.length > 1 ? `<span class="seg" role="group" aria-label="Decoration">${l.methods.map(m => `<button type="button" data-method="${m}" aria-pressed="false">${esc(mlabel(m))}</button>`).join('')}</span>`
            : `<span>${esc(mlabel(l.methods[0]))}</span>`}
          <label data-inkwrap>Ink colors <select data-inks>${[1, 2, 3, 4, 5, 6].map(n => `<option>${n}</option>`).join('')}</select></label>
          <label>Size <input type="range" min="30" max="100" step="5" value="100" data-scale aria-label="Logo size"> <output data-sizeout class="sizeout"></output></label>
          <button type="button" class="linklike" data-center>Center it</button>
          <span><button type="button" class="linklike" data-other>Use a different logo here</button><input type="file" hidden data-otherfile accept=".png,.jpg,.jpeg,.svg,.pdf,.ai,.eps,.psd,.tif,.tiff"></span>
          <span class="hint" data-othername></span>
        </div>
      </div>`).join('');
    document.querySelectorAll('.loc').forEach(card => {
      const key = card.dataset.loc;
      card.querySelector('[data-pick]').addEventListener('change', () => toggle(key));
      card.querySelectorAll('[data-method]').forEach(b => b.addEventListener('click', () => { const p = state.picks.get(key); if (p) { p.method = b.dataset.method; syncLoc(key); price(); } }));
      card.querySelector('[data-inks]').addEventListener('change', e => { const p = state.picks.get(key); if (p) { p.inks = Number(e.target.value); p.inksSet = true; price(); } });
      const sc = card.querySelector('[data-scale]');
      sc.addEventListener('input', e => { const p = state.picks.get(key); if (p) { p.scale = Number(e.target.value); drawBoxes(); sizeOut(key); price(); } });
      card.querySelector('[data-center]').addEventListener('click', () => { const p = state.picks.get(key); if (p) { p.fx = 0.5; p.fy = 0.5; drawBoxes(); } });
      const of = card.querySelector('[data-otherfile]');
      card.querySelector('[data-other]').addEventListener('click', () => of.click());
      of.addEventListener('change', async () => {
        if (!of.files[0]) return;
        const p = state.picks.get(key); if (!p) return;
        const up = await upload(of.files[0], card.querySelector('[data-othername]'));
        if (up) { p.logo = up; if (!p.inksSet) p.inks = inksFor(up); syncLoc(key); drawBoxes(); sizeOut(key); price(); }
      });
    });
  }
  function toggle(key) {
    const l = D.locs.find(x => x.key === key);
    if (state.picks.has(key)) state.picks.delete(key);
    else {
      const swapping = l.group && D.locs.some(o => o.key !== key && o.group === l.group && state.picks.has(o.key));
      if (state.picks.size >= MAX && !swapping) { $('problem').textContent = `You can pick up to ${MAX} spots online. For more, request a quote.`; syncLoc(key); return; }
      // Full front and left chest: only one. Picking one unticks the other.
      if (l.group) for (const other of D.locs) if (other.key !== key && other.group === l.group && state.picks.has(other.key)) {
        state.picks.delete(other.key); syncLoc(other.key);
        $('problem').textContent = '';
        note(`${other.name} was swapped for ${l.name}. You can have one or the other on the front.`);
      }
      state.picks.set(key, { method: l.methods[0], inks: inksFor(state.logo), scale: l.scale || 100, logo: null, fx: 0.5, fy: l.fy == null ? 0.5 : l.fy });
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
    sizeOut(key);
    card.querySelector('[data-inks]').value = String(p.inks);
    card.querySelector('[data-othername]').textContent = p.logo ? `Logo here: ${p.logo.name}` : '';
  }

  // ---------- logo upload ----------
  const drop = $('drop'), fileIn = $('logofile');

  // ---------- logo: preview pictures for vector files, solid backgrounds, ink colors ----------
  const RASTER = /\.(png|jpe?g|gif|webp)$/i, VECTOR_PDF = /\.(pdf|ai)$/i, SVG = /\.svg$/i;
  const MAXPX = 1200;
  const toBlobUrl = cv => new Promise(res => cv.toBlob(b => res(b ? URL.createObjectURL(b) : null), 'image/png'));
  function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function fitCanvas(src, w, h) {
    const k = Math.min(1, MAXPX / Math.max(w, h)), c = canvasOf(w * k, h * k);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  // PDF and Illustrator (saved with PDF compatibility, the default) files: draw page 1 with PDF.js.
  let pdfjs = null;
  async function renderPdf(file) {
    if (!pdfjs) {
      pdfjs = await import('/static/vendor/pdfjs/pdf.min.js');
      pdfjs.GlobalWorkerOptions.workerSrc = '/static/vendor/pdfjs/pdf.worker.min.js';
    }
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
    const page = await doc.getPage(1), v0 = page.getViewport({ scale: 1 });
    const v = page.getViewport({ scale: Math.min(6, MAXPX / Math.max(v0.width, v0.height)) });
    const c = canvasOf(v.width, v.height);
    await page.render({ canvasContext: c.getContext('2d'), viewport: v, background: 'rgba(0,0,0,0)' }).promise;
    doc.destroy();
    return c;
  }
  async function renderSvg(file) {
    let text = await file.text();
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
    const w = vb ? Number(vb[1]) : 1000, h = vb ? Number(vb[2]) : 1000, k = MAXPX / Math.max(w, h);
    // Give the drawing a real size so every browser draws it sharp.
    text = text.replace(/<svg\b([^>]*)>/i, (m, a) => `<svg${a.replace(/\s(width|height)\s*=\s*["'][^"']*["']/gi, '')} width="${Math.round(w * k)}" height="${Math.round(h * k)}">`);
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    const im = await load(url);
    URL.revokeObjectURL(url);
    if (!im) return null;
    return fitCanvas(im, im.naturalWidth || w * k, im.naturalHeight || h * k);
  }
  // Crop away empty (see-through) margins, like an artboard bigger than the logo.
  function trim(c) {
    const g = c.getContext('2d'), { width: W, height: H } = c, d = g.getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return c;
    if (x0 === 0 && y0 === 0 && x1 === W - 1 && y1 === H - 1) return c;
    const pad = 2, o = canvasOf(x1 - x0 + 1 + pad * 2, y1 - y0 + 1 + pad * 2);
    o.getContext('2d').drawImage(c, x0 - pad, y0 - pad, o.width, o.height, 0, 0, o.width, o.height);
    return o;
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  // A solid background: almost nothing see-through and all four corners the same color.
  function solidBackground(c) {
    const g = c.getContext('2d'), { width: W, height: H } = c, d = g.getImageData(0, 0, W, H).data;
    let clear = 0;
    for (let i = 3; i < d.length; i += 16) if (d[i] < 200) clear++;
    if (clear / (d.length / 16) > 0.01) return null;
    const px = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
    const cs = [px(0, 0), px(W - 1, 0), px(0, H - 1), px(W - 1, H - 1)];
    return cs.every(k => dist(k, cs[0]) < 30) ? cs[0] : null;
  }
  // Make the background see-through: flood fill from the edges through colors close to it.
  function cutBackground(c, bg) {
    const o = canvasOf(c.width, c.height), g = o.getContext('2d');
    g.drawImage(c, 0, 0);
    const { width: W, height: H } = o, img = g.getImageData(0, 0, W, H), d = img.data, seen = new Uint8Array(W * H), stack = [];
    const near = p => Math.abs(d[p * 4] - bg[0]) + Math.abs(d[p * 4 + 1] - bg[1]) + Math.abs(d[p * 4 + 2] - bg[2]) < 75;
    for (let x = 0; x < W; x++) stack.push(x, (H - 1) * W + x);
    for (let y = 0; y < H; y++) stack.push(y * W, y * W + W - 1);
    while (stack.length) {
      const p = stack.pop();
      if (seen[p] || !near(p)) continue;
      seen[p] = 1; d[p * 4 + 3] = 0;
      const x = p % W;
      if (x > 0) stack.push(p - 1); if (x < W - 1) stack.push(p + 1);
      if (p >= W) stack.push(p - W); if (p < W * (H - 1)) stack.push(p + W);
    }
    g.putImageData(img, 0, 0);
    return trim(o);
  }
  // Count the logo's colors: group similar shades (edges blend two colors), ignore tiny specks.
  function countColors(c, skip) {
    const k = Math.min(1, 220 / Math.max(c.width, c.height)), s = canvasOf(c.width * k, c.height * k), g = s.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(c, 0, 0, s.width, s.height);
    const d = g.getImageData(0, 0, s.width, s.height).data, bins = new Map();
    let total = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 200) continue;
      const p = [d[i], d[i + 1], d[i + 2]];
      if (skip && dist(p, skip) < 40) continue;
      const key = (p[0] >> 4) << 8 | (p[1] >> 4) << 4 | (p[2] >> 4), b = bins.get(key) || { n: 0, r: 0, g: 0, b: 0 };
      b.n++; b.r += p[0]; b.g += p[1]; b.b += p[2]; bins.set(key, b); total++;
    }
    if (!total) return { colors: [], photo: false };
    const groups = [];
    for (const b of [...bins.values()].sort((a, z) => z.n - a.n)) {
      const col = [b.r / b.n, b.g / b.n, b.b / b.n], hit = groups.find(gr => dist(gr.c, col) < 60);
      if (hit) { const n = hit.n + b.n; hit.c = hit.c.map((v, j) => (v * hit.n + col[j] * b.n) / n); hit.n = n; }
      else groups.push({ c: col, n: b.n });
    }
    const real = groups.filter(gr => gr.n / total >= 0.025).sort((a, z) => z.n - a.n);
    return { colors: real.map(gr => hex(gr.c)), photo: groups.filter(gr => gr.n / total >= 0.005).length > 10 };
  }
  async function prepareLogo(file) {
    let c = null;
    try {
      if (VECTOR_PDF.test(file.name)) c = trim(await renderPdf(file));
      else if (SVG.test(file.name)) c = await renderSvg(file).then(x => x && trim(x));
      else if (RASTER.test(file.name)) { const u = URL.createObjectURL(file), im = await load(u); URL.revokeObjectURL(u); if (im) c = fitCanvas(im, im.naturalWidth, im.naturalHeight); }
    } catch (e) { c = null; }
    if (!c) return null;
    const bg = solidBackground(c);
    const cut = bg ? cutBackground(c, bg) : null;
    const counted = countColors(cut || c, null);
    const opaque = (() => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 16) if (d[i] < 200) return false; return true; })();
    return { orig: { canvas: c, url: await toBlobUrl(c), aspect: c.width / c.height }, cut: cut ? { canvas: cut, url: await toBlobUrl(cut), aspect: cut.width / cut.height } : null,
      bg: bg ? hex(bg) : null, transparent: !opaque, colors: counted.colors, photo: counted.photo, vector: !RASTER.test(file.name) };
  }
  const inksFor = logo => (logo && logo.colors && logo.colors.length ? Math.min(6, logo.colors.length) : 1);
  function useVariant(logo) {
    const v = logo.nobg && logo.prep.cut ? logo.prep.cut : logo.prep.orig;
    logo.url = v.url; logo.aspect = v.aspect;
  }

  async function upload(file, msgEl) {
    msgEl.className = 'hint'; msgEl.textContent = `Uploading ${file.name}…`;
    if (file.size > 25 * 1024 * 1024) { msgEl.className = 'hint err'; msgEl.textContent = 'That file is over 25 MB. Email it to us instead.'; return null; }
    const fd = new FormData(); fd.append('file', file);
    try {
      const [r, prep] = await Promise.all([fetch(`${base}/art`, { method: 'POST', body: fd, credentials: 'same-origin' }), prepareLogo(file)]);
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'That upload didn\'t work.');
      const logo = { id: j.id, name: file.name, url: null, aspect: null, prep, colors: prep ? prep.colors : [], photo: prep && prep.photo, nobg: !!(prep && prep.cut) };
      if (prep) {
        useVariant(logo);
        // Send our picture of the logo, so the art team sees PDF/AI/SVG files too, and what we found.
        fetch(`${base}/art/${encodeURIComponent(j.id)}/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ image: prep.vector ? prep.orig.canvas.toDataURL('image/png') : null,
            info: { colors: prep.colors, transparent: prep.transparent, solidBg: prep.bg, photo: prep.photo, width: prep.orig.canvas.width, height: prep.orig.canvas.height } }) }).catch(() => {});
        msgEl.textContent = 'Uploaded. Drag your logo on the shirt to move it, and use the size slider to fit it.';
      } else {
        msgEl.textContent = /\.eps$/i.test(file.name)
          ? 'Uploaded. EPS files can\'t be shown here, but our art team will use it for your proof. To see it on the shirt, upload a PDF or PNG copy instead.'
          : 'Uploaded. We can\'t show this file type here, but our art team will use it for your proof.';
      }
      return logo;
    } catch (e) { msgEl.className = 'hint err'; msgEl.textContent = e.message; return null; }
  }
  function logoInfo(logo) {
    const box = $('logoinfo');
    if (!logo || !logo.prep) { box.innerHTML = ''; return; }
    const p = logo.prep, sw = p.colors.map(c => `<span class="sw" style="background:${c}" title="${c}"></span>`).join('');
    box.innerHTML = `
      ${p.colors.length ? `<div>${p.photo ? 'This looks like a photo or has shading, so screen printing may need extra colors. We\'ll confirm.' : `We count <strong>${p.colors.length} color${p.colors.length === 1 ? '' : 's'}</strong> in your logo`} ${sw}</div>` : ''}
      ${p.cut ? `<label class="check"><input type="checkbox" id="nobg" ${logo.nobg ? 'checked' : ''}> Remove the background <span class="sw" style="background:${p.bg}"></span> around my logo</label>` : ''}`;
    const nb = $('nobg');
    if (nb) nb.addEventListener('change', () => { logo.nobg = nb.checked; useVariant(logo); refreshThumb(logo); drawBoxes(); refreshSizes(); });
  }
  function refreshThumb(logo) {
    drop.querySelectorAll('img').forEach(i => i.remove());
    if (logo.url) { const i = document.createElement('img'); i.src = logo.url; i.alt = ''; drop.insertBefore(i, $('droptext')); }
  }
  async function mainLogo(file) {
    const up = await upload(file, $('logomsg'));
    if (!up) return;
    state.logo = up;
    $('droptext').innerHTML = `<strong>${esc(up.name)}</strong><br><span class="muted">Tap to change</span>`;
    refreshThumb(up); logoInfo(up);
    // Screen print spots start with the logo's color count (unless the customer already picked one).
    for (const [key, p] of state.picks) if (!p.logo && !p.inksSet) { p.inks = inksFor(up); syncLoc(key); }
    if (!state.picks.size && D.locs.length) toggle((D.locs.find(l => l.key === 'left-chest' || l.key === 'front') || D.locs[0]).key);
    drawBoxes(); refreshSizes(); price();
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
      const raw = i.value.trim(), ok = raw === '' || /^\d+$/.test(raw);
      i.classList.toggle('bad', !ok);
      state.badQty = !!g.querySelector('input.bad');
      const n = ok && raw ? Number(raw) : 0;
      if (n) state.qty[i.dataset.size] = n; else delete state.qty[i.dataset.size];
      price();
    }));
    g.querySelectorAll('input').forEach(i => i.setAttribute('step', '1'));
    totalQty();
  }
  const totalQty = () => { const n = Object.values(state.qty).reduce((a, b) => a + b, 0); $('qtytotal').textContent = n ? `${n} piece${n === 1 ? '' : 's'}` : ''; return n; };

  // ---------- price ----------
  function body() {
    return { productId: D.productId, colorKey: state.color.key, sizes: state.qty, notes: $('notes').value,
      placements: [...state.picks].map(([loc, p]) => { const a = p.logo || state.logo || {}; return { loc, method: p.method, inks: p.inks, scale: p.scale, art: a.id || null, aspect: a.aspect || null, fx: p.fx, fy: p.fy, nobg: !!(a.prep && a.prep.cut && a.nobg) }; }) };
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
    $('each').innerHTML = j.total != null && j.qty ? `${money(j.each)} each<br>${j.qty} piece${j.qty === 1 ? '' : 's'}` : '';
    $('breakdown').textContent = (j.breakdown || []).map(x => `${x.name}: ${x.method}, about ${x.w}″ × ${x.h}″${x.inks ? `, ${x.inks} color${x.inks > 1 ? 's' : ''}` : ''}${x.stitches ? ` (~${x.stitches.toLocaleString()} stitches)` : ''}`).join(' · ');
    // Price-break tip: a few more pieces would cost less in total.
    const tip = $('moretip');
    if (j.more && !j.error && !j.problem) {
      tip.innerHTML = `💡 Add <strong>${j.more.add} more</strong> (${esc(j.more.size)}) and pay <strong>${money(j.more.save)} less</strong> in total: ${money(j.more.total)} for ${j.qty + j.more.add} pieces. <button type="button" class="linklike" id="addmore">Add ${j.more.add}</button>`;
      $('addmore').addEventListener('click', () => {
        state.qty[j.more.size] = (state.qty[j.more.size] || 0) + j.more.add;
        const inp = document.querySelector(`#sizegrid input[data-size="${CSS.escape(j.more.size)}"]`);
        if (inp) inp.value = state.qty[j.more.size];
        price();
      });
    } else tip.innerHTML = '';
    // Another decoration would work (or cost less): screen print ↔ DTF.
    if (j.other && !j.error) {
      const o = j.other, verb = o.locs.length > 1 ? 'Switch those to' : 'Switch to';
      const extra = document.createElement('div');
      extra.innerHTML = o.needed
        ? `💡 With ${j.qty} pieces, ${esc(o.name)} works: <strong>${money(o.total)}</strong>. <button type="button" class="linklike" data-switch>${verb} ${esc(o.name.replace(/ \(.*\)$/, ''))}</button>`
        : `💡 This might be cheaper with <strong>${esc(o.name)}</strong>: ${money(o.total)}, <strong>${money(o.save)} less</strong>. <button type="button" class="linklike" data-switch>${verb} ${esc(o.name.replace(/ \(.*\)$/, ''))}</button>`;
      tip.appendChild(extra);
      extra.querySelector('[data-switch]').addEventListener('click', () => {
        o.locs.forEach(k => { const p = state.picks.get(k); if (p) { p.method = o.method; syncLoc(k); } });
        price();
      });
    }
    const problem = (state.badQty ? 'Use whole numbers for quantities (no negatives or decimals).' : '') || j.error || j.problem || (noArt ? 'Upload your logo to add this to your cart.' : '');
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

  locsUI(); sizesUI(); showView(); setZoom(zoomAt); price();
})();
