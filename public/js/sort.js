// Click any column heading in a list to sort by it; click again to reverse.
// Works on every <table class="list"> with a header row. Remembers your choice per page.
(function () {
  const NUM = /^[#$(−-]*\s*[\d,]+(\.\d+)?\)?\s*(%|×|x|days?|pcs|hrs?|h)?$/i;
  const keyOf = td => {
    if (!td) return '';
    if (td.dataset.sort !== undefined) return td.dataset.sort;
    const sel = td.querySelector('select');
    if (sel && sel.selectedOptions[0]) return sel.selectedOptions[0].textContent.trim();
    return td.textContent.replace(/\s+/g, ' ').trim();
  };
  const isBlank = v => v === '' || v === '—' || v === '-';
  const toNum = v => { const neg = /^\(|^[−-]/.test(v); const n = parseFloat(v.replace(/[^\d.]/g, '')); return neg ? -n : n; };
  const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
                  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };

  function setup(table, ti) {
    const head = table.tHead && table.tHead.rows[0], body = table.tBodies[0];
    if (!head || !body || table.classList.contains('nosort')) return;
    const storeKey = 'sort:' + location.pathname + ':' + ti;
    const ths = [...head.cells];
    function sortBy(col, dir) {
      const rows = [...body.rows].filter(r => !r.querySelector('td.empty'));
      if (rows.length < 2) return;
      const vals = rows.map(r => keyOf(r.cells[col]));
      const nonBlank = vals.filter(v => !isBlank(v));
      const numeric = nonBlank.length > 0 && nonBlank.every(v => NUM.test(v));
      const idx = rows.map((r, i) => i);
      idx.sort((a, b) => {
        const va = vals[a], vb = vals[b];
        if (isBlank(va) !== isBlank(vb)) return isBlank(va) ? 1 : -1;   // blanks always last
        const c = numeric ? toNum(va) - toNum(vb) : va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' });
        return (c || a - b) * (isBlank(va) ? 1 : dir);
      });
      const frag = document.createDocumentFragment();
      idx.forEach(i => frag.appendChild(rows[i]));
      body.appendChild(frag);
      ths.forEach(th => { th.removeAttribute('aria-sort'); th.classList.remove('sorted-asc', 'sorted-desc'); });
      ths[col].setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
      ths[col].classList.add(dir > 0 ? 'sorted-asc' : 'sorted-desc');
    }
    ths.forEach((th, col) => {
      if (th.classList.contains('pick') || th.classList.contains('nosort') || !th.textContent.trim()) return;
      th.classList.add('sortable'); th.tabIndex = 0; th.title = 'Sort';
      const go = () => {
        const dir = th.classList.contains('sorted-asc') ? -1 : 1;
        sortBy(col, dir); store.set(storeKey, { col, dir });
      };
      th.addEventListener('click', go);
      th.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
    const saved = store.get(storeKey);
    if (saved && ths[saved.col] && ths[saved.col].classList.contains('sortable')) sortBy(saved.col, saved.dir === -1 ? -1 : 1);
  }
  document.querySelectorAll('table.list').forEach(setup);
})();
