'use strict';
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const http = require('http');

const { Previas } = require('../src/previas');
const { ThumbCache } = require('../src/thumbs');
const { Engine } = require('../src/engine');

function req(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { Connection: 'close', ...headers } }, (res) => {
      const ch = [];
      res.on('data', (d) => ch.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8') }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tbdrive-v103-'));
  try {
    // 1. Previas persistent LRU: clicked items survive eviction across restarts
    const prevDir = path.join(tmp, 'previas');
    const p1 = new Previas(prevDir, 250);
    await p1.gravar('fileA', 0, Buffer.alloc(90, 1));
    await p1.gravar('fileB', 0, Buffer.alloc(90, 2));
    // Backdate fileA on disk so fileA is older
    const oldTime = new Date(Date.now() - 120000);
    await fsp.utimes(path.join(prevDir, p1._nome('fileA', 0)), oldTime, oldTime);
    await fsp.utimes(path.join(prevDir, p1._nome('fileB', 0)), new Date(Date.now() - 60000), new Date(Date.now() - 60000));

    // Simulate restart & click/read fileA
    const p2 = new Previas(prevDir, 250);
    await p2.pronto;
    p2.itens.get(p2._nome('fileA', 0)).uso = Date.now() - 120000;
    const readA = await p2.ler('fileA', 0);
    assert.ok(readA && readA.length === 90, 'fileA should be readable');
    // Force eviction by writing fileC (90 bytes -> total 270 > 200)
    await p2.gravar('fileC', 0, Buffer.alloc(90, 3));
    assert.ok(p2.itens.has(p2._nome('fileA', 0)), 'clicked fileA must remain cached');
    assert.ok(!p2.itens.has(p2._nome('fileB', 0)), 'unclicked older fileB should be evicted');
    console.log('OK: Previas LRU preserves clicked items across restarts');

    // 2. ThumbCache stable key across rename/move
    const tc = new ThumbCache(path.join(tmp, 'thumbs'));
    const k1 = tc.keyOf({ path: '/old/photo.jpg', size: 1234, mtime: 100, parts: [{ msgId: 777 }] });
    const k2 = tc.keyOf({ path: '/renamed/photo2.jpg', size: 1234, mtime: 999, parts: [{ msgId: 777 }] });
    assert.strictEqual(k1, k2, 'ThumbCache key should remain stable on rename/move');
    console.log('OK: ThumbCache key survives rename/move');

    // 3. Engine: Folder PIN Lock + WebDAV guard + listarItens + Cut/Move from PC
    const dataDir = path.join(tmp, 'data');
    await fsp.mkdir(dataDir, { recursive: true });
    let savedCfg = null;
    const eng = new Engine({
      dataDir,
      rclonePath: path.join(tmp, 'missing-rclone.exe'),
      config: { webdavPort: 0 },
      saveConfig: (c) => { savedCfg = c; },
      log: () => {},
    });
    assert.strictEqual(eng._limitePrevias(), 2048, 'Preview cache should default to 2048 MB (2 GB)');

    // Stub Telegram storage
    let nextMsgId = 100;
    eng.tg = {
      chave: null,
      novoEnvio({ tamanho }) {
        let len = 0;
        return {
          async escrever(b) { len += b.length; },
          async concluir() { return { msgId: nextMsgId++, size: len || tamanho }; },
          cancelar() {},
        };
      },
      async deleteMessages() {},
      async *readRange() {},
    };
    eng.backup = {
      readWithFailover: () => eng.tg.readRange(),
      notifyChange() {},
      deleteBackupCopies: async () => {},
      info: () => ({}),
      stopWorker() {},
      stopHealthMonitor() {},
      mainHealth: { ok: true },
    };
    await eng._startServer();
    const port = eng.server.port;
    const auth = { Authorization: `Bearer ${eng.token}` };

    // Create folder and file
    eng.criarPasta('/', 'Secret');
    eng.index.putFile('/Secret/photo.jpg', { size: 500, parts: [{ msgId: 55, size: 500 }] });
    eng.index.putFile('/Public.jpg', { size: 400, parts: [{ msgId: 56, size: 400 }] });

    let promptPath = null;
    eng.onLockedFolderAccess = (p) => { promptPath = p; };

    eng.setFolderLock('/Secret', '1234');
    assert.ok(eng.isPathLocked('/Secret'), 'Folder should be locked');
    assert.ok(eng.isPathLocked('/Secret/photo.jpg'), 'Child file should be locked');
    assert.strictEqual(eng.isPathLocked('/Public.jpg'), false, 'Public file should not be locked');

    // Media tab must hide files inside locked folder
    const mediaRes = eng.listarItens({ kind: 'media', category: 'all' });
    assert.strictEqual(mediaRes.length, 1);
    assert.strictEqual(mediaRes[0].path, '/Public.jpg');

    // Files tab must hide children inside locked folder, show locked folder in root
    const rootList = eng.listarItens({ kind: 'files', dir: '/' });
    const secretItem = rootList.find((x) => x.path === '/Secret');
    assert.ok(secretItem && secretItem.locked === true && secretItem.hasLock === true);
    assert.strictEqual(eng.listarItens({ kind: 'files', dir: '/Secret' }).length, 0);

    // WebDAV PROPFIND on locked folder hides real files and does not trigger unsolicited popups
    const pf = await req(port, 'PROPFIND', '/Secret/', { ...auth, Depth: '1' });
    assert.strictEqual(pf.status, 207);
    assert.ok(!pf.body.includes('.txt'), 'PROPFIND should not inject a virtual txt file');
    assert.ok(!pf.body.includes('photo.jpg'), 'PROPFIND must hide real files when locked');
    assert.strictEqual(promptPath, null, 'WebDAV PROPFIND must not trigger unsolicited PIN popup');

    // WebDAV GET/PUT/DELETE inside locked folder must return 403
    assert.strictEqual((await req(port, 'GET', '/Secret/photo.jpg', auth)).status, 403);
    assert.strictEqual((await req(port, 'PUT', '/Secret/new.txt', auth, 'hi')).status, 403);
    assert.strictEqual((await req(port, 'DELETE', '/Secret/photo.jpg', auth)).status, 403);

    // Wrong PIN fails, right PIN unlocks
    assert.throws(() => eng.unlockFolder('/Secret', '0000'), /Incorrect PIN/);
    assert.strictEqual(eng.unlockFolder('/Secret', '1234'), true);
    assert.strictEqual(eng.isPathLocked('/Secret'), false);
    assert.strictEqual(eng.listarItens({ kind: 'files', dir: '/Secret' }).length, 1);
    const pfUnlocked = await req(port, 'PROPFIND', '/Secret/', { ...auth, Depth: '1' });
    assert.ok(pfUnlocked.body.includes('photo.jpg'), 'PROPFIND should show real files after unlock');

    // Re-lock, change PIN, and remove lock
    eng.lockFolder('/Secret');
    assert.strictEqual(eng.isPathLocked('/Secret'), true);
    assert.throws(() => eng.changeFolderPin('/Secret', '9999', '5678'), /Incorrect old PIN/);
    assert.strictEqual(eng.changeFolderPin('/Secret', '1234', '5678'), true);
    assert.throws(() => eng.unlockFolder('/Secret', '1234'), /Incorrect PIN/);
    assert.strictEqual(eng.unlockFolder('/Secret', '5678'), true);
    eng.lockFolder('/Secret');
    assert.throws(() => eng.removeFolderLock('/Secret', '1234'), /Incorrect PIN/);
    assert.strictEqual(eng.removeFolderLock('/Secret', '5678'), true);
    assert.strictEqual(eng.hasFolderLock('/Secret'), false);
    console.log('OK: Folder PIN Lock (app + WebDAV + change PIN + media filter) works');

    // Trash preview route test
    eng.index.putFile('/TrashDemo.jpg', { size: 0, parts: [] });
    eng.index.moveToTrash('/TrashDemo.jpg');
    const trashList = eng.listarLixeira();
    assert.strictEqual(trashList.length, 1);
    const trashRes = await req(port, 'GET', `/__trash?id=${encodeURIComponent(trashList[0].id)}`, auth);
    assert.strictEqual(trashRes.status, 200);
    console.log('OK: Trash preview endpoint works');

    // 4. Cut/Move from PC to Drive
    const srcFolder = path.join(tmp, 'pc-cut-src');
    await fsp.mkdir(path.join(srcFolder, 'sub'), { recursive: true });
    const f1 = path.join(srcFolder, 'a.txt');
    const f2 = path.join(srcFolder, 'sub', 'b.txt');
    await fsp.writeFile(f1, 'hello world');
    await fsp.writeFile(f2, 'second file');

    const moveRes = await eng.uploadLocalFiles([srcFolder], '/', { move: true });
    assert.strictEqual(moveRes.uploaded, 2);
    assert.strictEqual(moveRes.moved, 2);
    assert.ok(eng.index.get('/pc-cut-src/a.txt'), 'Moved file a.txt should exist in index');
    assert.ok(eng.index.get('/pc-cut-src/sub/b.txt'), 'Moved file b.txt should exist in index');
    assert.strictEqual(fs.existsSync(f1), false, 'Source file a.txt should be removed after cut');
    assert.strictEqual(fs.existsSync(f2), false, 'Source file b.txt should be removed after cut');
    assert.strictEqual(fs.existsSync(srcFolder), false, 'Empty source folder should be removed after cut');
    console.log('OK: Move/Cut from PC to Drive removes source files & empty folders safely');

    clearTimeout(eng._emitT);
    clearTimeout(eng._backupTimer);
    clearTimeout(eng.index._saveTimer);
    await eng.server.close();
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
})();
