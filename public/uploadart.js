// Customer artwork uploads with a progress bar (16.19). UploadArt.send(url, file, msgEl) posts the file and
// resolves with the server's JSON (or throws with its error). While it runs, msgEl shows a bold "Uploading…"
// line and a bar under it that fills as the file goes up.
(function () {
  function send(url, file, msgEl) {
    return new Promise((resolve, reject) => {
      const bar = document.createElement('div'); bar.className = 'upbar'; bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
      const fill = document.createElement('span'); bar.appendChild(fill);
      const label = `Uploading ${file.name}…`;
      msgEl.className = 'hint uploading'; msgEl.textContent = label;
      msgEl.insertAdjacentElement('afterend', bar);
      const done = () => bar.remove();
      const fd = new FormData(); fd.append('file', file);
      const x = new XMLHttpRequest();
      x.open('POST', url); x.withCredentials = true; x.responseType = 'text';
      x.upload.onprogress = e => {
        if (!e.lengthComputable) return;
        const pct = Math.min(100, Math.round(e.loaded / e.total * 100));
        fill.style.width = pct + '%'; bar.setAttribute('aria-valuenow', String(pct));
        msgEl.textContent = pct < 100 ? `${label} ${pct}%` : `Finishing ${file.name}…`;
      };
      x.onload = () => {
        done(); msgEl.className = 'hint';
        let j = {}; try { j = JSON.parse(x.responseText || '{}'); } catch { j = {}; }
        if (x.status >= 400 || j.error) reject(new Error(j.error || 'That upload didn\'t work. Try again.'));
        else resolve(j);
      };
      x.onerror = () => { done(); msgEl.className = 'hint'; reject(new Error('The upload stopped. Check your internet connection and try again.')); };
      x.send(fd);
    });
  }
  window.UploadArt = { send };
})();
