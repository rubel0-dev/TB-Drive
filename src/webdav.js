'use strict';
// Servidor WebDAV local (127.0.0.1) que expõe o índice + Telegram como sistema de arquivos.
// O rclone (com WinFsp) monta este servidor como letra de unidade no Windows.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');

const PART_SIZE = 1536 * 1024 * 1024; // 1.5 GB split threshold (under Telegram's 2 GB limit)
const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const BASE_DRIVE_TOTAL = 999 * GIB; // 999 GB so Windows Explorer displays free/used space in GB clearly

/** Dynamic virtual capacity: keeps at least 512 GB free while scaling cleanly in 1 TB steps so Windows Explorer shows real uploaded GBs. */
function driveCapacity(usedBytes) {
  const used = Math.max(0, Number(usedBytes) || 0);
  if (used < 500 * GIB) return BASE_DRIVE_TOTAL;
  return Math.ceil((used + 512 * GIB) / TIB) * TIB;
}

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = {
  '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.heic': 'image/heic', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
};

const tagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

const LOCKED_NOTICE_NAME = '🔒 Locked - Enter PIN in TB Drive.txt';
const LOCKED_NOTICE_BUF = Buffer.from('This folder is locked by TB Drive.\r\nOpen TB Drive and enter your PIN to unlock it.\r\n', 'utf8');

class DriveServer {
  /**
   * @param {object} o
   * @param {import('./index-store').IndexStore} o.index
   * @param {object} o.storage  backend com uploadFile/readRange/deleteMessages
   * @param {string} [o.tmpDir] (não usado: o envio é direto, sem arquivo temporário)
   * @param {string} [o.token]  token Bearer exigido (rclone envia)
   */
  constructor({ index, storage, tmpDir, token, log, onActivity, ganchos }) {
    this.index = index;
    this.ganchos = ganchos || {}; // canalPara, aoCriarPasta, aoMover, antesDeApagar, moverParaLixeira, findVfsCachedFile, getThumb
    this.storage = storage;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.server = null;
    this.port = 0;
    this.carenciaApagar = 2 * 60 * 1000; // versão antiga de um arquivo substituído: apaga depois de 2 min
    this.active = new Map(); // id -> {type, name, done, total}
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  close() { return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Error:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total) {
    const id = crypto.randomBytes(4).toString('hex');
    const t = { id, type, name, done: 0, total, started: Date.now() };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }
  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  _pathOf(req) {
    const u = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://x');
    if (this.token) {
      const auth = req.headers.authorization || '';
      const qTok = (req.method === 'GET' || req.method === 'HEAD') ? u.searchParams.get('token') : null;
      if (auth !== `Bearer ${this.token}` && qTok !== this.token) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end(); }
    }
    const p = this._pathOf(req);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    if (u.pathname === '/__thumb' && (req.method === 'GET' || req.method === 'HEAD')) {
      return this._serveThumb(req, res, u);
    }
    if (u.pathname === '/__trash' && (req.method === 'GET' || req.method === 'HEAD')) {
      return this._serveTrash(req, res, u);
    }
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p, u);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'TB Drive' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        const totalCap = driveCapacity(used);
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, totalCap - used)}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(tagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      if (this.ganchos.isLocked && this.ganchos.isLocked(p)) {
        if (this.ganchos.onLockedAccess) { try { this.ganchos.onLockedAccess(p); } catch {} }
        const noticePath = (p === '/' ? '' : p) + '/' + LOCKED_NOTICE_NAME;
        const noticeNode = { path: noticePath, type: 'file', size: LOCKED_NOTICE_BUF.length, mtime: node.mtime || Date.now(), ctime: node.ctime || Date.now(), parts: [] };
        xml += this._propXml(noticeNode);
      } else {
        const filhos = this.index.list(p);
        for (const c of filhos) xml += this._propXml(c);
        if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
      }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    // Aceita (e ignora) propriedades do Windows, respondendo OK para cada uma
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _serveThumb(req, res, u) {
    const rawPath = u.searchParams.get('path') || '';
    const p = norm(rawPath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file') { res.writeHead(404); return res.end(); }
    if ((node.parts || []).some((x) => x.cx) && this.ganchos.podeAbrirCifrado && !this.ganchos.podeAbrirCifrado()) {
      res.writeHead(403); return res.end();
    }
    if (!this.ganchos.getThumb) { res.writeHead(404); return res.end(); }
    try {
      const result = await this.ganchos.getThumb(node);
      if (!result || !result.buf || !result.buf.length) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {
        'Content-Type': result.mime || 'image/jpeg',
        'Content-Length': result.buf.length,
        'Cache-Control': 'private, max-age=86400',
      });
      return res.end(req.method === 'HEAD' ? undefined : result.buf);
    } catch {
      res.writeHead(404);
      return res.end();
    }
  }

  async _serveTrash(req, res, u) {
    const id = u.searchParams.get('id') || '';
    const item = this.ganchos.getTrashItem ? this.ganchos.getTrashItem(id) : null;
    const node = item ? (item.node || (item.parts ? { ...item, type: 'file' } : null)) : null;
    if (!node || node.type !== 'file') { res.writeHead(404); return res.end(); }
    return this._streamNode(req, res, node, u);
  }

  async _get(req, res, p, u) {
    if (baseOf(p) === LOCKED_NOTICE_NAME && this.ganchos.isLocked && this.ganchos.isLocked(parentOf(p))) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': LOCKED_NOTICE_BUF.length });
      return res.end(req.method === 'HEAD' ? undefined : LOCKED_NOTICE_BUF);
    }
    if (this.ganchos.isLocked && this.ganchos.isLocked(p)) {
      if (this.ganchos.onLockedAccess) { try { this.ganchos.onLockedAccess(p); } catch {} }
      res.writeHead(403); return res.end('Folder is locked. Enter PIN in TB Drive.');
    }
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    return this._streamNode(req, res, node, u);
  }

  async _streamNode(req, res, node, u) {
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    if ((node.parts || []).some((x) => x.cx) && this.ganchos.podeAbrirCifrado && !this.ganchos.podeAbrirCifrado()) {
      this.log('Encrypted file without the password on this PC:', node.path, '(enter the password in Options > Encryption)');
      res.writeHead(403); return res.end('Encrypted file: the encryption password is missing on this PC');
    }
    let localFile = null;
    if (size > 0 && this.ganchos.findVfsCachedFile) {
      const cached = await this.ganchos.findVfsCachedFile(node, start, end).catch(() => null);
      if (cached) localFile = cached;
    }
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: `"${(node.parts || []).map(tagParte).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    if (localFile) {
      const rs = fs.createReadStream(localFile, { start, end });
      rs.on('error', (e) => res.destroy(e));
      rs.pipe(res);
      return;
    }

    const rangeLen = end - start + 1;
    const isStream = (u && u.searchParams.get('stream') === '1') || rangeLen > 1024 * 1024;
    // Keep the first response small and responsive; later chunks are fetched as the player asks for them.
    const initialParallel = isStream ? 3 : (rangeLen > 256 * 1024 ? 3 : null);
    if (this.ganchos.aoAbrirArquivo && size > 0 && (isStream || (start === 0 && rangeLen > 4096))) {
      try { this.ganchos.aoAbrirArquivo(node); } catch {}
    }
    const t = this._track('baixando', baseOf(node.path), end - start + 1);
    const ac = new AbortController();
    let aborted = false;
    res.on('close', () => { aborted = true; ac.abort(); });
    try {
      let partStart = 0;
      for (const part of node.parts) {
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          const iter = this.ganchos.readRange
            ? this.ganchos.readRange(part, s, e, ac.signal, initialParallel)
            : this.storage.readRange(part, s, e, ac.signal, false, initialParallel);
          for await (const buf of iter) {
            if (aborted) break;
            t.done += buf.length;
            if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); }
            if (!res.write(buf)) await new Promise((r) => { const ok = () => { res.off('drain', ok); res.off('close', ok); r(); }; res.on('drain', ok); res.on('close', ok); });
          }
        }
        if (aborted) break;
        partStart += part.size;
      }
      res.end();
    } catch (e) {
      this.log('Failed to read', node.path, e.message);
      if (e && e.code === 'ENOENT' && !aborted && this.index.get(node.path)) {
        try {
          const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(node.path) : false;
          const removed = this.index.remove(node.path);
          this.log(`Removed missing file from index (deleted on Telegram): ${node.path}`);
          if (!manter && removed.length > 1) this._deleteOrphans(removed).catch(() => {});
        } catch {}
      }
      res.destroy(e);
    } finally { this._untrack(t); }
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    if (this.ganchos.isLocked && this.ganchos.isLocked(p)) {
      for await (const _c of req) { /* drain */ }
      res.writeHead(403); return res.end('Folder is locked.');
    }
    let parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') {
      // Some clients (rclone in direct mode) can send the file before the folder's MKCOL lands.
      // Create the missing parents instead of failing: a 409 here loses the whole upload.
      try { this.index.mkdirp(parentOf(p)); parent = this.index.get(parentOf(p)); } catch { parent = null; }
      if (parent && parent.type === 'dir') this.log('Created missing folder for upload:', parentOf(p));
    }
    if (!parent || parent.type !== 'dir') { await this._readBody(req); res.writeHead(409); return res.end('Parent folder does not exist'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req); res.writeHead(405); return res.end(); }

    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
    if (total === 0) {
      for await (const _c of req) { /* drain */ }
      const old = this.index.putFile(p, { size: 0, parts: [] });
      await this._deleteOrphans(old, this.carenciaApagar);
      res.writeHead(existing ? 204 : 201);
      return res.end();
    }

    // Every file created or edited inside the drive (including dev folders like node_modules) is streamed
    // directly to the connected Telegram storage. Nothing is written to the local SSD.
    // Direct upload: streams incoming bytes to Telegram; splits above 1.9 GB (Telegram 2 GB limit).
    const name = baseOf(p);
    const nPartes = total !== null ? Math.max(1, Math.ceil(total / PART_SIZE)) : null;
    const chave = this.ganchos.chaveCifra ? this.ganchos.chaveCifra() : null;
    const parts = [];
    const hasher = crypto.createHash('sha256');
    const t = this._track('enviando', name, total || 0);
    let ref = null, envio = null, noEnvio = 0, enviadoAntes = 0;
    try {
      ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
      const abrir = () => {
        const i = parts.length;
        const tam = total !== null ? Math.min(PART_SIZE, total - i * PART_SIZE) : null;
        const multi = nPartes === null ? null : nPartes > 1;
        const nomeTg = chave ? `${crypto.randomBytes(8).toString('hex')}.tbd` : (multi || (multi === null && i > 0) ? `${name}.part${String(i + 1).padStart(3, '0')}` : name);
        envio = this.storage.novoEnvio({ nome: nomeTg, tamanho: tam, ref, cifrar: chave, onProgress: (n) => { t.done = enviadoAntes + n; if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); } } });
        noEnvio = 0;
      };
      const fechar = async () => {
        const i = parts.length;
        const caption = chave ? '🔒 TB Drive (encrypted file)' : `📁 ${p}${nPartes > 1 || (nPartes === null && i > 0) ? ` (part ${i + 1}${nPartes ? '/' + nPartes : ''})` : ''}`;
        const r = await envio.concluir(caption);
        enviadoAntes += r.size;
        const x = ref ? { msgId: r.msgId, size: r.size, chat: ref, dono: true } : { msgId: r.msgId, size: r.size };
        if (r.cx) x.cx = r.cx;
        parts.push(x);
        envio = null;
      };
      let fim = false;
      req.on('aborted', () => { fim = true; });
      for await (let chunk of req) {
        hasher.update(chunk);
        while (chunk.length) {
          if (!envio) abrir();
          const take = Math.min(chunk.length, PART_SIZE - noEnvio);
          await envio.escrever(chunk.subarray(0, take));
          noEnvio += take;
          chunk = chunk.subarray(take);
          if (noEnvio >= PART_SIZE) await fechar();
        }
      }
      if (fim || req.aborted) throw new Error('Upload cancelled');
      if (envio && noEnvio > 0) await fechar();
      const recebido = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && recebido !== total) throw new Error(`Incomplete upload (${recebido} of ${total} bytes)`);
      if (cl === undefined && recebido === 0 && parts.length === 0) {
        this._untrack(t);
        const old = this.index.putFile(p, { size: 0, parts: [] });
        await this._deleteOrphans(old, this.carenciaApagar);
        res.writeHead(existing ? 204 : 201);
        return res.end();
      }
    } catch (e) {
      if (envio) envio.cancelar();
      // desfaz o que já subiu
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      this._untrack(t);
      throw e;
    }
    this._untrack(t);

    // grava no índice e apaga a versão antiga (se ninguém mais usa)
    const size = parts.reduce((a, x) => a + x.size, 0);
    const hash = hasher.digest('hex');
    const old = this.index.putFile(p, { size, parts, hash });
    const seg = Math.max((Date.now() - t.started) / 1000, 0.1);
    this.log(`Sent to Telegram: ${p} (${(size / 1048576).toFixed(1)} MB in ${Math.round(seg)} s${chave ? ', encrypted' : ''})`);
    if (this.ganchos.aoEnviarArquivo) { try { this.ganchos.aoEnviarArquivo(p, parts); } catch {} }
    await this._deleteOrphans(old, this.carenciaApagar);
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  /**
   * Apaga do Telegram as mensagens que nenhum arquivo usa mais. Com 'carencia' (ms), espera antes:
   * se alguém ainda está lendo a versão antiga (ou dois envios do mesmo arquivo se cruzaram), nada quebra.
   */
  async _deleteOrphans(parts, carencia) {
    if (!parts || !parts.length) return;
    if (carencia) { const t = setTimeout(() => this._deleteOrphans(parts).catch(() => {}), carencia); if (t.unref) t.unref(); return; }
    const used = this.index.usedTags();
    // apaga só mensagens dos canais do TB Drive (principal e pastas); conversas importadas nunca são apagadas
    const grupos = new Map();
    for (const x of parts) {
      if (x.chat && !x.dono) continue;
      if (used.has(tagMsg(x))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Set());
      grupos.get(k).add(x.msgId);
    }
    for (const [k, ids] of grupos) {
      try { await this.storage.deleteMessages([...ids], k ? JSON.parse(k) : null); } catch (e) { this.log('Could not delete old messages', e.message); }
    }
  }

  async _delete(req, res, p) {
    if (this.ganchos.isLocked && this.ganchos.isLocked(p)) { res.writeHead(403); return res.end('Folder is locked.'); }
    const node = this.index.get(p);
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    const isTemp = /(?:^|\/)(?:~\$|\._|\.tmp$)|\.tmp$|\.crdownload$|\.part$/i.test(p);
    if (!manter && !isTemp && node && (node.type === 'dir' || node.size > 0) && this.ganchos.moverParaLixeira) {
      this.ganchos.moverParaLixeira(p);
      res.writeHead(204);
      return res.end();
    }
    const removed = this.index.remove(p);
    if (!manter) await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.ganchos.isLocked && this.ganchos.isLocked(parentOf(p))) { res.writeHead(403); return res.end('Folder is locked.'); }
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Missing Destination'); }
    let dest;
    try { dest = norm(decodeURIComponent(new URL(destHeader, 'http://x').pathname)); } catch { res.writeHead(400); return res.end(); }
    if (this.ganchos.isLocked && (this.ganchos.isLocked(p) || this.ganchos.isLocked(dest))) {
      res.writeHead(403); return res.end('Folder is locked.');
    }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      // Windows cria arquivo vazio com LOCK antes do PUT
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE, driveCapacity };
