// Static wiring check: every element id the renderer touches must exist in index.html,
// and the engine/main/preload must expose all required TB Drive APIs.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'src', 'engine.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const stub = fs.readFileSync(path.join(root, 'build', 'stub-preload.js'), 'utf8');

const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const used = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
const missing = [...used].filter((id) => !htmlIds.has(id));

console.log('ids in html        :', htmlIds.size);
console.log('ids used by app.js :', used.size);
console.log('missing in html    :', missing.length ? missing.join(', ') : '(none)');

const checks = {
  'engine.apiKeySource': /apiKeySource\(\)\s*\{/.test(engine),
  'engine.setApiKey': /async setApiKey\(/.test(engine),
  'engine.clearApiKey': /async clearApiKey\(/.test(engine),
  'state exposes apiKey': /apiKey:\s*this\.apiKeySource\(\)/.test(engine),
  'ipc salvarChaveApi': /ipcMain\.handle\('salvarChaveApi'/.test(main),
  'ipc listarItens': /ipcMain\.handle\('listarItens'/.test(main),
  'ipc backupQrIniciar': /ipcMain\.handle\('backupQrIniciar'/.test(main),
  'preload exposes key fns': /salvarChaveApi:/.test(preload) && /limparChaveApi:/.test(preload),
  'preload exposes backup fns': /backupQrIniciar:/.test(preload) && /checarSaude:/.test(preload),
  'preload exposes updater fns': /appUpdateCheck:/.test(preload) && /appUpdateDownload:/.test(preload) && /appUpdateInstall:/.test(preload),
  'stub-preload matches': ['listarItens', 'criarPasta', 'backupQrIniciar', 'checarSaude', 'setTheme', 'appUpdateCheck', 'appUpdateDownload', 'appUpdateInstall'].every((k) => stub.includes(k)),
  'no updater left': !/verificarAtualizacao|ignorarAtualizacao|abrirAtualizacao|atualizacao/i.test(main + js + html + preload),
  'no legacy brand': !/Tele2Drive|TeleDisco|Xerife|dimzfrantic/i.test(main + js + html + preload + engine),
  'footer credit Rubel': /Developed by <b>Rubel<\/b>/.test(html),
};
let bad = 0;
for (const [k, v] of Object.entries(checks)) { console.log((v ? 'ok   ' : 'FAIL ') + k); if (!v) bad++; }
process.exit(missing.length || bad ? 1 : 0);
