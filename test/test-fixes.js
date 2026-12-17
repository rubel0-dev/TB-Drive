'use strict';
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { Engine } = require('../src/engine');
const { ThumbCache } = require('../src/thumbs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdfixes-'));

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

(async () => {
  // 1) Hierarchical Folders listing (Issue 5)
  const d1 = path.join(tmp, 'e1');
  const e = new Engine({ dataDir: d1, rclonePath: 'x', config: { apiId: 1, apiHash: 'a'.repeat(32) }, saveConfig: () => {} });
  e.index.mkdirp('/Duel call/stitch/53_private_chat', true);
  e.index.mkdirp('/video', true);
  e.index.mkdirp('/tast', true);
  e.index.putFile('/video/clip.mp4', { size: 1024, parts: [{ msgId: 10, size: 1024 }] });

  const rootFolders = e.listarItens({ kind: 'files', category: 'folders', dir: '/' });
  assert.deepStrictEqual(rootFolders.map((x) => x.path).sort(), ['/Duel call', '/tast', '/video'], 'Root Folders pill lists only root folders');
  const subFolders = e.listarItens({ kind: 'files', category: 'folders', dir: '/Duel call' });
  assert.deepStrictEqual(subFolders.map((x) => x.path), ['/Duel call/stitch'], 'Subfolder Folders pill lists only direct child folders');
  console.log('OK: hierarchical Folders listing matches Drive tree');

  // 2) ThumbCache + /__thumb endpoint + VFS fast-path (Issues 1 & 3)
  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const dataUrl = 'data:image/jpeg;base64,' + fakeJpg.toString('base64');
  const saved = await e.saveThumb('/video/clip.mp4', dataUrl);
  assert.strictEqual(saved, true, 'saveThumb stores JPEG data URL');
  const gotThumb = await e.getThumb(e.index.get('/video/clip.mp4'));
  assert.ok(gotThumb && gotThumb.buf.equals(fakeJpg), 'getThumb reads cached video thumbnail');

  // VFS cache fast-path test (only active when Disk Cache mode is enabled)
  e.config.modoEnvio = 'cache';
  const vfsMetaSub = path.join(e.mounter.cacheDir, 'vfsMeta', '：webdav{test}', 'video');
  const vfsDataSub = path.join(e.mounter.cacheDir, 'vfs', '：webdav{test}', 'video');
  fs.mkdirSync(vfsMetaSub, { recursive: true });
  fs.mkdirSync(vfsDataSub, { recursive: true });
  const payload = Buffer.alloc(1024, 0x42);
  fs.writeFileSync(path.join(vfsDataSub, 'clip.mp4'), payload);
  fs.writeFileSync(path.join(vfsMetaSub, 'clip.mp4'), JSON.stringify({ Size: 1024, Rs: [{ Pos: 0, Size: 1024 }], Dirty: false }));

  let telegramReadCalled = false;
  e.tg = { readRange: async function* () { telegramReadCalled = true; yield Buffer.alloc(10); }, disconnect: () => {} };
  await e._startServer();
  const rThumb = await httpGet(`http://127.0.0.1:${e.server.port}/__thumb?path=${encodeURIComponent('/video/clip.mp4')}&token=${e.token}`);
  assert.strictEqual(rThumb.status, 200);
  assert.strictEqual(rThumb.headers['access-control-allow-origin'], '*');
  assert.ok(rThumb.body.equals(fakeJpg), '/__thumb serves cached JPEG');

  const rVfs = await httpGet(`http://127.0.0.1:${e.server.port}/video/clip.mp4?token=${e.token}&stream=1`);
  assert.strictEqual(rVfs.status, 200);
  assert.ok(rVfs.body.equals(payload), 'DriveServer serves VFS-cached video bytes');
  assert.strictEqual(telegramReadCalled, false, 'VFS fast-path avoids Telegram network read');
  await e.server.close();
  e.server = null;
  console.log('OK: ThumbCache, /__thumb CORS endpoint, and VFS cache fast-path');

  // 3) Multi-Backup + Automatic Promotion on Main channel deletion (Issue 7)
  const d2 = path.join(tmp, 'e2');
  let savedCfg = null;
  const e2 = new Engine({
    dataDir: d2,
    rclonePath: 'x',
    config: {
      apiId: 1,
      apiHash: 'a'.repeat(32),
      session: 'MAIN_SESS',
      channel: { id: '100', hash: '1', title: 'TB Drive' },
      backups: [
        { id: 'b1', session: 'B1_SESS', channel: { id: '201', hash: '2', title: 'TB Drive Backup 1' }, user: { id: '2', name: 'Backup One' } },
        { id: 'b2', session: 'B2_SESS', channel: { id: '202', hash: '3', title: 'TB Drive Backup 2' }, user: { id: '3', name: 'Backup Two' } },
      ],
    },
    saveConfig: (c) => { savedCfg = JSON.parse(JSON.stringify(c)); },
  });
  e2.tg = {
    peer: { channelId: '100', accessHash: '1' },
    _peerDe: (r) => r,
    verificarSaude: async () => ({ ok: false, fatal: true, channelDeleted: true, reason: 'Main channel was deleted on Telegram!' }),
    findLatestIndex: async () => null,
    backupIndex: async () => 999,
    deleteMessages: async () => {},
    disconnect: async () => {},
  };
  let b2Deleted = false;
  e2.backup.accounts[0].tg = {
    peer: { channelId: '201', accessHash: '2' },
    _peerDe: (r) => r,
    verificarSaude: async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }),
    backupIndex: async () => 555,
    deleteMessages: async () => {},
    disconnect: async () => {},
  };
  e2.backup.accounts[0].status = 'connected';
  e2.backup.accounts[0].health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };

  e2.backup.accounts[1].tg = {
    peer: { channelId: '202', accessHash: '3' },
    _peerDe: (r) => r,
    verificarSaude: async () => b2Deleted
      ? { ok: false, fatal: true, channelDeleted: true, reason: 'Backup channel was deleted on Telegram!' }
      : { ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' },
    backupIndex: async () => 666,
    deleteMessages: async () => {},
    disconnect: async () => {},
  };
  e2.backup.accounts[1].status = 'connected';
  e2.backup.accounts[1].health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };

  e2.index.mkdirp('/docs', true);
  e2.index.putFile('/docs/report.pdf', {
    size: 500,
    parts: [{
      msgId: 11,
      size: 500,
      backups: {
        b1: { msgId: 211, size: 500, chat: { type: 'channel', id: '201', hash: '2' } },
        b2: { msgId: 311, size: 500, chat: { type: 'channel', id: '202', hash: '3' } },
      },
    }],
  });

  await e2.backup.checkHealth();
  assert.strictEqual(e2.config.channel.id, '201', 'Backup #1 automatically promoted to Main channel');
  assert.strictEqual(e2.config.session, 'B1_SESS', 'Backup #1 session promoted to Main session');
  assert.strictEqual(e2.backup.mainHealth.ok, true, 'Main health is healthy after auto-promotion');
  assert.strictEqual(e2.index.get('/docs/report.pdf').parts[0].msgId, 211, 'File part remapped to promoted Main msgId');
  assert.strictEqual(e2.backup.accounts.length, 1, 'Remaining Backup #2 stays active');
  assert.strictEqual(e2.backup.accounts[0].id, 'b2');
  assert.ok(e2.backup.promotedNotice.includes('Backup One'), 'Promoted notice informs user');

  // Now simulate Backup #2 channel deleted -> should turn red and stay in list for removal
  b2Deleted = true;
  e2.tg.verificarSaude = async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' });
  await e2.backup.checkHealth();
  assert.strictEqual(e2.backup.accounts.length, 1, 'Broken backup stays visible instead of vanishing');
  assert.strictEqual(e2.backup.accounts[0].health.status, 'error', 'Broken backup turns red');
  assert.strictEqual(e2.backup.accounts[0].health.channelDeleted, true);
  assert.ok(savedCfg && Array.isArray(savedCfg.backups), 'Config persisted backups array cleanly');

  await e2.shutdown();
  console.log('OK: Multi-Backup & automatic Main promotion & red health state');

  // 4) Permanent Delete fix verification (Issue 4)
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(!mainSrc.includes("app.getPath('localAppData')"), 'main.js no longer calls invalid app.getPath("localAppData")');
  assert.ok(mainSrc.includes('LOCALAPPDATA'), 'main.js resolves localAppData via LOCALAPPDATA/homedir');
  console.log('OK: Permanent Delete localAppData fix verified');

  // 5) No delete confirmation popup in renderer/app.js (Issue 2) & clickable link in index.html (Issue 6)
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(!appSrc.includes('Move "'), 'No Move to Trash confirm() popup remains');
  assert.ok(htmlSrc.includes('data-external-url="https://my.telegram.org/apps"'), 'Direct clickable external link present in Bengali guide');
  console.log('OK: One-click delete & clickable guide link verified');

  // 6) PART_SIZE = 1.5 GB, driveCapacity shows real GBs, and PROPFIND reports dynamic quota
  const { PART_SIZE, driveCapacity, DriveServer } = require('../src/webdav');
  const GiB = 1024 ** 3;
  assert.strictEqual(PART_SIZE, 1536 * 1024 * 1024, 'PART_SIZE is 1.5 GiB (1536 MiB)');
  assert.strictEqual(driveCapacity(0), 999 * GiB, 'Base capacity is 999 GiB');
  assert.strictEqual(driveCapacity(50 * GiB), 999 * GiB, '50 GiB used keeps 999 GiB total so Explorer shows 949 GB free');
  assert.strictEqual(driveCapacity(600 * GiB), 2 * 1024 * GiB, '600 GiB used scales capacity to 2 TiB');
  const capSrv = new DriveServer({ index: e.index, storage: e.tg, token: 'tok' });
  const capPort = await capSrv.listen(0);
  const pf = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: capPort, method: 'PROPFIND', path: '/', headers: { Authorization: 'Bearer tok', Depth: '0' } }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    });
    req.on('error', reject); req.end();
  });
  await capSrv.close();
  assert.ok(pf.includes('<D:quota-used-bytes>1024</D:quota-used-bytes>'), 'PROPFIND reports exact used bytes');
  assert.ok(pf.includes(`<D:quota-available-bytes>${999 * GiB - 1024}</D:quota-available-bytes>`), 'PROPFIND reports dynamic available bytes');
  console.log('OK: 1.5 GB PART_SIZE and dynamic Drive capacity verified');

  // 7) Category classification fixes & nested Android project media exclusion
  const { categoria } = require('../src/sync');
  assert.strictEqual(categoria('index.ts', 'video/mp2t', 4096), 'Documents', 'Small .ts with video/mp2t is Documents, not Videos');
  assert.strictEqual(categoria('stream.ts', 'video/mp2t', 20 * 1024 * 1024), 'Videos', 'Large .ts transport stream is Videos');
  assert.strictEqual(categoria('MainActivity.kt', null, 2000), 'Documents', 'Kotlin file is Documents');
  assert.strictEqual(categoria('App.java', null, 2000), 'Documents', 'Java file is Documents');
  assert.strictEqual(categoria('logo.svg', 'image/svg+xml', 2000), 'Documents', 'SVG asset is Documents, not Photos');
  assert.strictEqual(categoria('mockup.psd', null, 50000), 'Documents', 'PSD is Documents, not Photos');
  assert.strictEqual(categoria('firmware.raw', null, 50000), 'Other', 'RAW binary is Other, not Photos');
  e.index.mkdirp('/MyAndroidApp/android/app', true);
  e.index.mkdirp('/MyAndroidApp/assets', true);
  e.index.putFile('/MyAndroidApp/android/app/build.gradle', { size: 500, parts: [{ msgId: 20, size: 500 }] });
  e.index.putFile('/MyAndroidApp/assets/splash.png', { size: 5000, parts: [{ msgId: 21, size: 5000 }] });
  const mediaPaths = e.listarItens({ kind: 'media', includeProjectMedia: false }).map((x) => x.path);
  assert.ok(!mediaPaths.includes('/MyAndroidApp/assets/splash.png'), 'Nested Android project assets excluded from Photos & Videos');
  console.log('OK: File categorization and nested Android project filtering verified');

  // 8) Redundant decryption/index backup (3 copies) and failover recovery when primary copy is deleted
  const { TelegramStorage, INDEX_BACKUP_NAMES } = require('../src/telegram');
  const { Api } = require('telegram');
  const cifra = require('../src/cifra');
  const tgRed = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  const { chave, cofre } = cifra.criarCofre('secret123');
  tgRed.chave = chave;
  tgRed.peer = 'main';
  const storedMsgs = new Map();
  let nextMsgId = 500;
  tgRed.client.getSender = async () => ({ send: async () => true });
  tgRed.client.invoke = async () => true;
  const partsBuf = new Map();
  tgRed.novoEnvio = ({ nome }) => {
    const chunks = [];
    return {
      escrever: async (b) => chunks.push(Buffer.from(b)),
      concluir: async () => {
        const id = nextMsgId++;
        const buf = Buffer.concat(chunks);
        storedMsgs.set(id, { id, nome, buf, media: { document: { attributes: [new Api.DocumentAttributeFilename({ fileName: nome })] } } });
        return { msgId: id, size: buf.length };
      },
      cancelar() {},
    };
  };
  tgRed.client.getMessages = async () => [...storedMsgs.values()].sort((a, b) => b.id - a.id);
  tgRed.client.downloadMedia = async (m) => m.buf;
  const sampleIdx = { app: 'tb-drive', version: 1, rev: 7, nodes: [{ path: '/secret.txt', type: 'file', size: 10, parts: [{ msgId: 1, size: 10, cx: 'abc' }] }], meta: { cifra: cofre } };
  const bkRes = await tgRed.backupIndexRedundant(sampleIdx, true, 3);
  assert.strictEqual(bkRes.msgIds.length, 3, 'Uploads 3 redundant decryption/index copies');
  assert.deepStrictEqual([...storedMsgs.values()].map((m) => m.nome), INDEX_BACKUP_NAMES);
  // Delete the newest two copies on Telegram -> remaining copy still decrypts index cleanly
  storedMsgs.delete(bkRes.msgIds[2]);
  storedMsgs.delete(bkRes.msgIds[1]);
  const recovered = await tgRed.findLatestIndex(null);
  assert.ok(recovered && recovered.data && recovered.data.rev === 7 && recovered.data.nodes[0].parts[0].cx === 'abc', 'Surviving redundant backup decrypts and restores index');
  console.log('OK: Redundant decryption/index backup (3 copies) and accidental-deletion recovery verified');

  // 9) StreamCache upload-seeding + instant readRange without Telegram network calls + Backup issueCount + Confirm password UI
  const { StreamCache } = require('../src/stream-cache');
  const scDir = path.join(tmp, 'sc');
  const sc = new StreamCache(scDir, 50 * 1024 * 1024);
  const tgSc = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  tgSc.streamCache = sc;
  tgSc.peer = 'main';
  let scSentId = 700;
  tgSc.client.getSender = async () => ({ send: async () => true });
  tgSc.client.sendFile = async (_peer, o) => ({ id: ++scSentId, media: { document: { attributes: o.attributes } } });
  const sampleVideo = require('crypto').randomBytes(2 * 1024 * 1024 + 123);
  const envSc = tgSc.novoEnvio({ nome: 'vid.mp4', tamanho: sampleVideo.length, cifrar: chave });
  tgSc.chave = chave;
  await envSc.escrever(sampleVideo);
  const sentSc = await envSc.concluir('vid');
  let networkGetCalls = 0;
  tgSc._getChunk = async () => { networkGetCalls++; return Buffer.alloc(1024); };
  const readBack = [];
  for await (const b of tgSc.readRange({ msgId: sentSc.msgId, size: sentSc.size, cx: sentSc.cx }, 0, sampleVideo.length - 1, null, false, 8)) {
    readBack.push(b);
  }
  assert.ok(Buffer.concat(readBack).equals(sampleVideo), 'Encrypted upload seeded StreamCache and decrypted identically');
  assert.strictEqual(networkGetCalls, 0, 'Zero Telegram network calls needed right after upload');
  assert.ok(htmlSrc.includes('id="cifraToggleSenha2"'), 'Confirm password input exists when re-enabling encryption');
  console.log('OK: StreamCache upload-seeding, instant playback, and re-enable confirm password verified');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL NEW FIX TESTS PASSED');
  process.exit(0);
})().catch((err) => { console.error('FAILED:', err); process.exit(1); });
