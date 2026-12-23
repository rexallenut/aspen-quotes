// Writes files-manifest.json: every file of the app with a fingerprint, so the app can tell
// if an upload went through only partly. Run before packaging: node scripts/manifest.js
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execSync } = require('child_process');
const root = path.join(__dirname, '..');
const files = execSync('git ls-files', { cwd: root }).toString().split('\n').filter(f => f && f !== 'files-manifest.json');
const out = { version: require('../package.json').version, files: {} };
for (const f of files) out.files[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex').slice(0, 16);
fs.writeFileSync(path.join(root, 'files-manifest.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`files-manifest.json: ${files.length} files, version ${out.version}`);
