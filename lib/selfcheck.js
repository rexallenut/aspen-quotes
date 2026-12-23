// On startup, check that every file of the app matches the version that was packaged
// (files-manifest.json). GitHub's web upload takes 100 files at a time, so a big upload can go
// through only partly; this tells the owner which files are missing or old instead of failing oddly.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
module.exports = function selfCheck(root) {
  const result = { checked: false, version: null, missing: [], changed: [] };
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(root, 'files-manifest.json'), 'utf8')); } catch { return result; }
  result.checked = true; result.version = m.version;
  const pkgVersion = (() => { try { return require(path.join(root, 'package.json')).version; } catch { return null; } })();
  if (pkgVersion && m.version !== pkgVersion) result.versionMismatch = { manifest: m.version, package: pkgVersion };
  for (const [f, hash] of Object.entries(m.files || {})) {
    // Not needed to run, or changed by the host on purpose: package-lock.json is rewritten by Render's install,
    // and files starting with a dot are hidden on Macs, so they're often left out of a drag-and-drop upload.
    if (/^(test|scripts)\//.test(f) || /^(README\.md|render\.yaml|package-lock\.json)$/.test(f) || /(^|\/)\./.test(f)) continue;
    let buf;
    try { buf = fs.readFileSync(path.join(root, f)); } catch { result.missing.push(f); continue; }
    if (crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) !== hash) result.changed.push(f);
  }
  result.ok = !result.missing.length && !result.changed.length && !result.versionMismatch;
  if (!result.ok) console.error(`[upload check] Files don't match version ${m.version}: missing ${result.missing.length}, different ${result.changed.length}` +
    (result.versionMismatch ? `, package.json says ${result.versionMismatch.package}` : '') + '\n  ' + [...result.missing, ...result.changed].slice(0, 30).join('\n  '));
  return result;
};
