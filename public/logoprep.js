// Logo helpers shared by website pages (16.10): turn an uploaded logo file into a picture the browser can draw
// (PDF/AI via PDF.js, SVG, PNG/JPG), trim it, find a solid background and count ink colors.
// The product designer (designer.js) has its own copy; the promo product page uses this one.
window.LogoPrep = (function () {
  const load = src => new Promise(res => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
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
  return { prepareLogo, load };
})();
