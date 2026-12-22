'use strict';
// Conexão com o Telegram (MTProto via GramJS, a mesma base do TeleDrive).
// Login com a conta do usuário, canal privado como "disco", envio/leitura por partes.
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { computeCheck } = require('telegram/Password');
const { Previas } = require('./previas');
const { aplicarCTR, novoCifrador, cifrarJson, decifrarJson } = require('./cifra');
const crypto = require('crypto');

const CHANNEL_TITLE = 'TB Drive';
const CHANNEL_MARK = '#tbdrive-v1';
const INDEX_FILE_NAME = 'tbdrive-index.json';
const INDEX_BACKUP_NAMES = [INDEX_FILE_NAME, 'tbdrive-decrypt-backup-1.json', 'tbdrive-decrypt-backup-2.json'];
const CHUNK = 1024 * 1024; // 1 MiB por requisição (máximo do upload.GetFile)
const PARALLEL = 4;
const UP_PARTE = 512 * 1024;            // tamanho de cada pedaço enviado (máximo do Telegram)
const UP_GRANDE = 10 * 1024 * 1024;     // acima disso o Telegram exige o envio "grande"
const UP_PARALELO = 6;                  // pedaços enviados ao mesmo tempo (fallback / 1 sender)
const UP_PARALELO_FAST = 16;            // pedaços em paralelo distribuídos entre conexões de upload
const UPLOAD_POOL_SIZE = 4;             // conexões TCP paralelas para upload rápido como no Telegram Desktop

/** Onde ficam os recursos (ícones) de um .exe/.dll: lê o cabeçalho PE do 1º trecho. */
function regiaoIconesPE(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const nSec = buf.readUInt16LE(pe + 6), optTam = buf.readUInt16LE(pe + 20), opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16), tam = buf.readUInt32LE(dirs + 20);
    if (!rva || !tam) return null;
    for (let i = 0, s = opt + optTam; i < nSec && s + 40 <= buf.length; i++, s += 40) {
      const va = buf.readUInt32LE(s + 12), vtam = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + vtam) return { inicio: rva - va + buf.readUInt32LE(s + 20), tam };
    }
  } catch {}
  return null;
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log, cacheDir }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: 'TB Drive',
      appVersion: '1.0.1',
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.peer = null; // InputPeerChannel
    this._msgCache = new Map(); // msgId -> {msg, at}
    this._login = null;
    this.previas = cacheDir ? new Previas(cacheDir) : null;
    this._filaPrev = [];
    this._naFila = new Set();
    this._trabalhando = 0;
    this._regioes = new Map(); // chave -> Set(offsets) de ícones de .exe
    this.chave = null; // chave-mestra da criptografia (Opções), quando ligada/desbloqueada
    this.uploadPaused = false;
    this.uploadLimitKBps = 0; // 0 = unlimited
    this._uploadPool = null;
    this._dlPool = null;
    this.streamCache = null;
    this._memChunks = new Map();
    this._memBytes = 0;
    this._inflightChunks = new Map();
    this._inflightMsgs = new Map();
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this.client.connect(); }

  /** true = logado; false = sessão encerrada pelo Telegram; lança erro se for problema de rede. */
  async sessaoValida() {
    try { await this.client.invoke(new Api.updates.GetState()); return true; }
    catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try { return await this.client.checkAuthorization(); } catch { return false; }
  }

  async me() {
    const u = await this.client.getMe();
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  // ---------- Login em etapas (a interface pede telefone, código, senha 2FA) ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Request the code first');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone, phoneCodeHash: this._login.hash, phoneCode: String(code).trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('This number has no Telegram account. Create the account in the Telegram app first.');
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  /**
   * Login por QR Code (igual ao Telegram Desktop/TeleDrive). Chama onQr(url, expiraEm) a cada token novo.
   * Resolve {needPassword} quando o usuário escaneia; rejeita se cancelado.
   */
  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportar = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const tratar = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        const t = await tratar(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        // espera escanear, expirar (renova) ou cancelar
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await tratar(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        }
      }
      throw Object.assign(new Error('QR login cancelled'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  /** Mute forever and move channel to Telegram Archive folder so it stays hidden from main chats. */
  async silenciarEArquivar(inputPeer) {
    const p = inputPeer || this.peer;
    if (!p) return;
    try {
      await this.client.invoke(new Api.account.UpdateNotifySettings({
        peer: new Api.InputNotifyPeer({ peer: p }),
        settings: new Api.InputPeerNotifySettings({ muteUntil: 2147483647, silent: true }),
      }));
    } catch {}
    try {
      await this.client.invoke(new Api.folders.EditPeerFolders({
        folderPeers: [new Api.InputFolderPeer({ peer: p, folderId: 1 })],
      }));
    } catch {}
  }

  /** Checks account session + main channel health for the green/red status indicator. */
  async verificarSaude() {
    try {
      const ok = await this.sessaoValida();
      if (!ok) return { ok: false, fatal: true, channelDeleted: false, reason: 'Telegram session revoked or account banned.' };
      if (this.peer) {
        const chId = this.peer.channelId;
        const chHash = this.peer.accessHash;
        const exists = await this.canalExiste({ id: chId.toString(), hash: chHash.toString() });
        if (!exists) return { ok: false, fatal: true, channelDeleted: true, reason: 'Storage channel was deleted or is inaccessible.' };
      }
      return { ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' };
    } catch (e) {
      const m = String(e.errorMessage || e.message || e);
      const channelDeleted = /CHANNEL_INVALID|CHANNEL_PRIVATE/.test(m);
      const fatal = channelDeleted || /PHONE_NUMBER_BANNED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED/.test(m);
      return { ok: false, fatal, channelDeleted, reason: m };
    }
  }

  /** Always creates a brand-new archived & muted private channel with the given title. */
  async createNamedChannel(title, { isBackup = false } = {}) {
    const clean = String(title || CHANNEL_TITLE).trim().slice(0, 128) || CHANNEL_TITLE;
    const tag = isBackup ? `${CHANNEL_MARK} #tbdrive-backup` : CHANNEL_MARK;
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: clean,
      about: `${clean} storage. Do not delete the messages here. ${tag}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    const peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    this.peer = peer;
    await this.silenciarEArquivar(peer);
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  /** Lists all private broadcast channels the user owns or can post in, tagging TB Drive channels. */
  async listPrivateChannels() {
    const candidates = [];
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (!(ent instanceof Api.Channel)) continue;
      if (ent.megagroup || ent.left || ent.username) continue;
      if (!ent.creator && !(ent.adminRights && ent.adminRights.postMessages)) continue;
      candidates.push(ent);
    }
    const channels = [];
    for (let i = 0; i < candidates.length; i += 5) {
      const batch = candidates.slice(i, i + 5);
      const res = await Promise.all(batch.map(async (ent) => {
        let about = '';
        let participantsCount = ent.participantsCount || null;
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          about = (full.fullChat && full.fullChat.about) || '';
          if (full.fullChat && full.fullChat.participantsCount) participantsCount = full.fullChat.participantsCount;
        } catch {}
        const title = ent.title || CHANNEL_TITLE;
        const isTbDrive = about.includes(CHANNEL_MARK);
        const isBackup = isTbDrive && (about.includes('#tbdrive-backup') || /(?:^|\s)backup(?:\s+\d+)?$/i.test(String(title).trim()));
        const isMainCandidate = isTbDrive && !isBackup;
        return {
          id: ent.id.toString(),
          hash: ent.accessHash.toString(),
          title,
          about,
          creator: !!ent.creator,
          isTbDrive,
          isBackup,
          isMainCandidate,
          participantsCount,
        };
      }));
      channels.push(...res);
    }
    channels.sort((a, b) => {
      const rank = (x) => (x.isMainCandidate ? 0 : x.isBackup ? 1 : 2);
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      return String(a.title).localeCompare(String(b.title));
    });
    return {
      channels,
      stats: {
        totalPrivate: channels.length,
        tbDriveCount: channels.filter((c) => c.isTbDrive).length,
        tbDriveMainCount: channels.filter((c) => c.isMainCandidate).length,
        tbDriveBackupCount: channels.filter((c) => c.isBackup).length,
      },
    };
  }

  /** Discovers all TB Drive workspace channels on this Telegram account (for new-PC auto-restore). */
  async listDriveChannels() {
    const { channels } = await this.listPrivateChannels();
    return channels
      .filter((c) => c.isMainCandidate && c.creator)
      .map((c) => ({ id: c.id, hash: c.hash, title: c.title }));
  }

  // ---------- Canal privado ----------
  /** Usa o canal salvo, procura um existente (marcado) ou cria um novo. */
  async ensureChannel(saved, titleOverride, skipIds = null, { isBackup = false } = {}) {
    const title = titleOverride || CHANNEL_TITLE;
    const skip = new Set((skipIds || []).map(String));
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })] }));
        await this.silenciarEArquivar(this.peer);
        return { ...saved, created: false };
      } catch (e) { this.log('Saved channel invalid, searching...', e.message); this.peer = null; }
    }
    // procura nos diálogos um canal criado pelo app (prefere o título pedido; para o canal principal,
    // aceita qualquer canal de dados que não seja um canal de backup; para backups, só o título exato)
    let fallback = null;
    const allowFallback = title === CHANNEL_TITLE && !isBackup;
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (!(ent instanceof Api.Channel) || !ent.creator) continue;
      if (skip.has(ent.id.toString())) continue;
      const isBackupTitle = /(?:^|\s)backup(?:\s+\d+)?$/i.test(String(ent.title || ''));
      if (ent.title !== title && (!allowFallback || fallback || isBackupTitle)) continue;
      try {
        const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
        if (!(full.fullChat.about || '').includes(CHANNEL_MARK)) continue;
        const found = { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false, _ent: ent };
        if (ent.title === title) {
          this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
          await this.silenciarEArquivar(this.peer);
          return { id: found.id, hash: found.hash, title: found.title, created: false };
        }
        if (!fallback) fallback = found;
      } catch {}
    }
    if (fallback) {
      this.peer = new Api.InputPeerChannel({ channelId: fallback._ent.id, accessHash: fallback._ent.accessHash });
      await this.silenciarEArquivar(this.peer);
      return { id: fallback.id, hash: fallback.hash, title: fallback.title, created: false };
    }
    const tag = isBackup ? `${CHANNEL_MARK} #tbdrive-backup` : CHANNEL_MARK;
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title,
      about: `${title} storage. Do not delete the messages here. ${tag}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    await this.silenciarEArquivar(this.peer);
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  // ---------- Envio ----------
  /** Envia um arquivo local como documento. Retorna {msgId, size}. */
  async uploadFile(localPath, displayName, caption, onProgress, ref) {
    const size = fs.statSync(localPath).size;
    const file = new CustomFile(displayName || path.basename(localPath), size, localPath);
    const msg = await this.client.sendFile(ref ? this._peerDe(ref) : this.peer, {
      file,
      caption: (caption || '').slice(0, 1000),
      forceDocument: true,
      workers: 8,
      progressCallback: onProgress ? (p) => onProgress(Number(p)) : undefined,
    });
    this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  async _getPooledSender(poolProp, dcId, poolSize) {
    if (typeof this.client._createExportedSender !== 'function' || typeof this.client._connectSender !== 'function') {
      return this.client.getSender(dcId);
    }
    let pool = this[poolProp];
    if (!pool || pool.dcId !== dcId) {
      pool = this[poolProp] = {
        dcId,
        senders: new Array(poolSize).fill(null),
        connecting: new Array(poolSize).fill(null),
        next: 0,
      };
    }
    const slot = pool.next;
    pool.next = (pool.next + 1) % poolSize;
    const existing = pool.senders[slot];
    if (existing && typeof existing.isConnected === 'function' && existing.isConnected()) return existing;
    if (!pool.connecting[slot]) {
      pool.connecting[slot] = (async () => {
        try {
          const s = this.client._createExportedSender(dcId);
          s._isMainSender = false;
          s._onConnectionBreak = () => {};
          await this.client._connectSender(s, dcId);
          pool.senders[slot] = s;
          return s;
        } catch {
          return this.client.getSender(dcId);
        } finally {
          pool.connecting[slot] = null;
        }
      })();
    }
    return pool.connecting[slot];
  }

  _getUploadSender(dcId) { return this._getPooledSender('_uploadPool', dcId, UPLOAD_POOL_SIZE); }
  _getDownloadSender(dcId) { return this._getPooledSender('_dlPool', dcId, 6); }

  /**
   * Envio direto, sem arquivo temporário: os bytes que chegam da unidade vão sendo mandados ao Telegram
   * em pedaços de 512 KB. 'tamanho' (se conhecido) evita guardar nada; sem ele, guarda até 10 MB na memória.
   * Retorna {escrever(buf), concluir(caption) -> {msgId, size, cx?}, cancelar()}.
   */
  novoEnvio({ nome, tamanho, ref, cifrar, onProgress, paralelo, chunkDelayMs }) {
    const tg = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const cif = cifrar ? novoCifrador(cifrar) : null;
    const usePool = !paralelo && !chunkDelayMs && typeof tg.client._createExportedSender === 'function';
    const maxPar = paralelo || (usePool ? UP_PARALELO_FAST : UP_PARALELO);
    const delayMs = chunkDelayMs || 0;
    const conhecido = Number.isFinite(tamanho) && tamanho >= 0;
    let grande = conhecido ? tamanho > UP_GRANDE : null; // null = ainda não sabe
    const totalConhecido = conhecido ? Math.max(1, Math.ceil(tamanho / UP_PARTE)) : -1;
    let pend = [], pendTam = 0, idx = 0, recebido = 0, enviado = 0, erro = null, cancelado = false;
    const voando = new Set();
    const cacheEdge = !paralelo && !chunkDelayMs;
    const sc = cacheEdge ? tg.streamCache : null;
    const scKey = sc ? `up:${fileId}` : null;
    const evenBufs = new Map();
    const cachedChunks = new Map();
    const scWrites = [];
    const cachePart = (i, bytes) => {
      if (!cacheEdge) return;
      const offset = Math.floor(i / 2) * CHUNK;
      const smallOrEdge = offset < 8 * CHUNK || (conhecido && offset >= tamanho - 4 * CHUNK);
      if (!smallOrEdge) return;
      if (i % 2 === 0) {
        evenBufs.set(i, bytes);
      } else {
        const prev = evenBufs.get(i - 1);
        evenBufs.delete(i - 1);
        const full = prev ? Buffer.concat([prev, bytes]) : bytes;
        cachedChunks.set(offset, full);
        if (sc) scWrites.push(sc.write(scKey, offset, full).catch(() => {}));
      }
    };
    const mandar = (i, bytes, total) => {
      cachePart(i, bytes);
      const p = (async () => {
        for (let t = 0; ; t++) {
          if (cancelado) throw new Error('Upload cancelled');
          let sender;
          try {
            while (tg.uploadPaused && !cancelado) {
              await new Promise((r) => setTimeout(r, 300));
            }
            if (cancelado) throw new Error('Upload cancelled');
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            if (tg.uploadLimitKBps > 0) {
              const throttleMs = Math.min(8000, Math.round((bytes.length / 1024 / tg.uploadLimitKBps) * 1000 * maxPar));
              if (throttleMs > 0) await new Promise((r) => setTimeout(r, throttleMs));
            }
            if (cancelado) throw new Error('Upload cancelled');
            sender = usePool
              ? await tg._getUploadSender(tg.client.session.dcId)
              : await tg.client.getSender(tg.client.session.dcId);
            await sender.send(grande
              ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: total, bytes })
              : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes }));
            enviado += bytes.length;
            if (onProgress) onProgress(enviado);
            return;
          } catch (e) {
            if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 60) * 1000)); continue; }
            if (t < 8) { await new Promise((r) => setTimeout(r, 1000 * (t + 1))); continue; }
            throw e;
          }
        }
      })();
      voando.add(p);
      p.catch((e) => { erro = erro || e; }).finally(() => voando.delete(p));
      return p;
    };
    const juntar = (n) => {
      const out = Buffer.allocUnsafe(n);
      let o = 0;
      while (o < n) {
        const b = pend[0], take = Math.min(b.length, n - o);
        b.copy(out, o, 0, take);
        o += take;
        if (take === b.length) pend.shift(); else pend[0] = b.subarray(take);
      }
      pendTam -= n;
      return out;
    };
    // manda os pedaços completos; no modo "sem tamanho" guarda sempre o último (ele leva o total)
    const despejar = async (fim) => {
      const pronto = () => {
        if (grande === null || pendTam === 0) return false;
        if (conhecido) return pendTam >= UP_PARTE || fim;
        return pendTam > UP_PARTE; // sem tamanho: o último pedaço fica para concluir()
      };
      while (pronto()) {
        while (voando.size >= maxPar) await Promise.race(voando).catch(() => {});
        if (erro) throw erro;
        mandar(idx++, juntar(Math.min(UP_PARTE, pendTam)), totalConhecido);
      }
    };
    return {
      async escrever(buf) {
        if (erro) throw erro;
        if (!buf.length) return;
        if (cif) buf = cif.cifrar(buf);
        pend.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); pendTam += buf.length; recebido += buf.length;
        if (grande === null && recebido > UP_GRANDE) grande = true;
        await despejar(false);
      },
      async concluir(caption) {
        if (grande === null) grande = false;
        await despejar(true);
        if (!conhecido && pendTam > 0) { // último pedaço: agora o total é conhecido
          await Promise.all([...voando]).catch(() => {});
          if (erro) throw erro;
          const total = idx + 1;
          await mandar(idx++, juntar(pendTam), grande ? total : -1);
        }
        await Promise.all([...voando]).catch(() => {});
        if (erro) throw erro;
        if (conhecido && recebido !== tamanho) throw new Error(`Incomplete upload (${recebido} of ${tamanho} bytes)`);
        const partes = Math.max(idx, 1);
        if (!recebido) throw new Error('Empty files are not sent to Telegram');
        const arq = grande ? new Api.InputFileBig({ id: fileId, parts: partes, name: nome }) : new Api.InputFile({ id: fileId, parts: partes, name: nome, md5Checksum: '' });
        const ref2 = ref || null;
        const msg = await tg.client.sendFile(ref2 ? tg._peerDe(ref2) : tg.peer, {
          file: arq, caption: (caption || '').slice(0, 1000), forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: nome })],
        });
        tg._msgCache.set((ref2 ? `${ref2.type}${ref2.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
        if (cacheEdge) {
          for (const [ei, ebuf] of evenBufs) {
            const offset = Math.floor(ei / 2) * CHUNK;
            cachedChunks.set(offset, ebuf);
            if (sc) scWrites.push(sc.write(scKey, offset, ebuf).catch(() => {}));
          }
          evenBufs.clear();
          const partKey = tg._chavePrev({ msgId: msg.id, chat: ref2 });
          const lastOff = recebido > 0 ? Math.floor((recebido - 1) / CHUNK) * CHUNK : 0;
          for (const [offset, bytes] of cachedChunks) {
            tg._memPut(`${partKey}@${offset}`, bytes);
            if (tg.previas && (offset <= 3 * CHUNK || offset >= Math.max(0, lastOff - CHUNK))) {
              tg.previas.gravar(partKey, offset, bytes).catch(() => {});
            }
          }
          if (sc) {
            await Promise.all(scWrites);
            sc.alias(partKey, scKey);
          }
        }
        return cif ? { msgId: msg.id, size: recebido, cx: cif.iv } : { msgId: msg.id, size: recebido };
      },
      cancelar() { cancelado = true; },
      get recebido() { return recebido; },
    };
  }

  /** Decifra (se o arquivo foi enviado com criptografia) um trecho lido no byte 'offset'. */
  _abrir(part, offset, buf) {
    if (!part || typeof part !== 'object' || !part.cx) return buf;
    if (!this.chave) throw Object.assign(new Error('This file is encrypted. Enter the encryption password in Options to open it.'), { code: 'EACCES' });
    return aplicarCTR(this.chave, part.cx, offset, buf);
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (ref && ref.type !== 'channel') return; // only delete inside TB Drive channels
    const canal = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel: canal, id: slice }));
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  // ---------- Pastas = canais privados ----------
  async criarCanal(titulo) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(titulo).slice(0, 128),
      about: 'TB Drive folder. Whatever you send here shows up in the folder on your computer. #tbdrive-folder',
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    const peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    await this.silenciarEArquivar(peer);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renomearCanal(ref, titulo) {
    await this.client.invoke(new Api.channels.EditTitle({ channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }), title: String(titulo).slice(0, 128) }));
  }

  /** Encaminha mensagens (sem reenviar o arquivo). Retorna os novos ids na mesma ordem. */
  async encaminhar(deRef, ids, paraRef) {
    const r = await this.client.forwardMessages(this._peerDe(paraRef), { messages: ids, fromPeer: deRef ? this._peerDe(deRef) : this.peer, dropAuthor: true, silent: true });
    return ids.map((_, i) => (r[i] && r[i].id) || null);
  }

  /** Para cada id, true se a mensagem ainda existe com arquivo. */
  async mensagensExistem(ref, ids) {
    const msgs = await this.client.getMessages(this._peerDe(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true; // erro de rede: na dúvida, não mexe
    }
  }

  /** Canais privados (não grupos) criados por você, menos o canal principal do TB Drive. */
  async meusCanais() {
    const principal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === principal) continue;
      lista.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Channel' });
    }
    return lista;
  }

  /** Todas as mensagens com arquivo de um canal, com id > minId. Gera {msg, info}. */
  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg, { incluirCurtos: true }) };
    }
  }

  // ---------- Leitura ----------
  /** InputPeer de uma conversa (ref salvo no índice) ou o canal do TB Drive. */
  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Unknown chat');
  }

  /** Aceita o número da mensagem (canal do TB Drive) ou a parte do índice {msgId, chat, thumb}. */
  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    if (!fresh && this._inflightMsgs.has(ck)) return this._inflightMsgs.get(ck);
    const p = (async () => {
      const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
      if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
        throw Object.assign(new Error(`Message ${msgId} not found (was it deleted on Telegram?)`), { code: 'ENOENT' });
      }
      this._msgCache.set(ck, { msg, at: Date.now() });
      return msg;
    })();
    this._inflightMsgs.set(ck, p);
    try { return await p; } finally { if (this._inflightMsgs.get(ck) === p) this._inflightMsgs.delete(ck); }
  }

  _localizacao(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return { dcId: doc.dcId, loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }) };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || maiorFoto(ph).type;
    return { dcId: ph.dcId, loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }) };
  }

  async _getChunk(part, offset, state, signal) {
    const waitAbortable = (ms) => new Promise((r) => {
      if (signal && signal.aborted) return r();
      const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', done); r(); }, ms);
      const done = () => { clearTimeout(t); r(); };
      if (signal) signal.addEventListener('abort', done, { once: true });
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal && signal.aborted) return null;
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        if (signal && signal.aborted) return null;
        const { dcId: dcDoc, loc } = this._localizacao(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this._getDownloadSender(dcId);
        if (signal && signal.aborted) return null;
        const r = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(r.bytes);
      } catch (e) {
        if (signal && signal.aborted) return null;
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await waitAbortable(Math.min(e.seconds, 30) * 1000); continue; }
        if (attempt < 4) { await waitAbortable(500 * (attempt + 1)); continue; }
        throw e;
      }
    }
    throw new Error('Failed to download chunk');
  }

  // ---------- Cache de carregamento (prévias) ----------
  _chavePrev(part) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    return (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + id + (part && part.thumb ? ':' + part.thumb : '');
  }

  /** First 4 MB (headers + video keyframe) and last 2 MB (MP4 MOOV index) stay cached on disk. */
  _cacheavel(part, offset) {
    if (!this.previas) return false;
    if (offset <= 3 * CHUNK) return true;
    const size = typeof part === 'object' ? part.size : 0;
    if (size) {
      const lastOff = Math.floor((size - 1) / CHUNK) * CHUNK;
      if (offset >= Math.max(0, lastOff - CHUNK)) return true;
    }
    const r = this._regioes.get(this._chavePrev(part));
    return !!r && r.has(offset);
  }

  /** Trechos com os ícones de um .exe (até 6 MB), a partir do 1º trecho. */
  _anotarRegiao(part, buf0) {
    const r = regiaoIconesPE(buf0);
    if (!r) return [];
    const size = typeof part === 'object' ? part.size : 0;
    const offs = [];
    for (let o = Math.floor(r.inicio / CHUNK) * CHUNK; o < r.inicio + r.tam && offs.length < 6; o += CHUNK) {
      if (o > 0 && (!size || o < size)) offs.push(o);
    }
    if (offs.length) this._regioes.set(this._chavePrev(part), new Set(offs));
    return offs;
  }

  _memPut(k, buf) {
    if (!buf || !buf.length || buf.length > 2 * 1024 * 1024) return;
    const prev = this._memChunks.get(k);
    if (prev) {
      this._memBytes -= prev.length;
      this._memChunks.delete(k);
    }
    this._memChunks.set(k, buf);
    this._memBytes += buf.length;
    const LIMIT = 48 * 1024 * 1024;
    while (this._memBytes > LIMIT && this._memChunks.size) {
      const oldestKey = this._memChunks.keys().next().value;
      const oldest = this._memChunks.get(oldestKey);
      this._memChunks.delete(oldestKey);
      this._memBytes -= oldest ? oldest.length : 0;
    }
  }

  async _trecho(part, offset, state, signal) {
    const anotar = (b) => { try { this._anotarRegiao(part, this._abrir(part, 0, b)); } catch {} };
    const pk = this._chavePrev(part);
    const ck = pk + '@' + offset;
    const mem = this._memChunks.get(ck);
    if (mem) {
      this._memChunks.delete(ck);
      this._memChunks.set(ck, mem);
      if (offset === 0 && this.previas) anotar(mem);
      return mem;
    }
    if (this.streamCache) {
      const b = await this.streamCache.read(pk, offset);
      if (b) { this._memPut(ck, b); if (offset === 0 && this.previas) anotar(b); return b; }
    }
    if (this.previas) { const b = await this.previas.ler(pk, offset); if (b) { this._memPut(ck, b); if (offset === 0) anotar(b); return b; } }
    let p = this._inflightChunks.get(ck);
    if (!p) {
      p = (async () => {
        const buf = await this._getChunk(part, offset, state, null);
        if (!buf) return null;
        this._memPut(ck, buf);
        if (offset === 0 && this.previas) anotar(buf);
        if (this.streamCache && buf.length) this.streamCache.write(pk, offset, buf).catch(() => {});
        if (this._cacheavel(part, offset)) this.previas.gravar(pk, offset, buf).catch(() => {});
        return buf;
      })();
      this._inflightChunks.set(ck, p);
      p.finally(() => { if (this._inflightChunks.get(ck) === p) this._inflightChunks.delete(ck); }).catch(() => {});
    }
    if (!signal) return p;
    if (signal.aborted) return null;
    return await new Promise((resolve, reject) => {
      const onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
      p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
  }

  /**
   * Ao abrir uma pasta: busca de uma vez os dados das mensagens e baixa em segundo plano o começo
   * dos arquivos que o Windows lê para miniaturas/propriedades (fotos, vídeos, músicas, PDF, Office, .exe).
   */
  preaquecer(arquivos) {
    if (!this.previas) return;
    const RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
    const FIM = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i; // índice/sumário no fim do arquivo
    const novos = [];
    const VID = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|wmv)$/i;
    for (const f of arquivos.slice(0, 300)) {
      if (!RE.test(f.path) || !f.parts || !f.parts.length) continue;
      const pts = [{ part: f.parts[0], o: 0 }];
      if (VID.test(f.path) && f.parts[0].size > CHUNK) pts.push({ part: f.parts[0], o: CHUNK });
      const ult = f.parts[f.parts.length - 1];
      if (FIM.test(f.path) && ult.size > CHUNK) pts.push({ part: ult, o: Math.floor((ult.size - 1) / CHUNK) * CHUNK });
      for (const x of pts) {
        const k = this._chavePrev(x.part) + '@' + x.o;
        if (this._naFila.has(k)) continue;
        this._naFila.add(k);
        novos.push({ ...x, k });
      }
    }
    if (!novos.length) return;
    this._filaPrev = novos.concat(this._filaPrev).slice(0, 600); // pasta aberta agora tem prioridade
    this._aquecerMensagens(novos.map((x) => x.part)).catch(() => {}).finally(() => this._rodarFila());
  }

  async _aquecerMensagens(partes) {
    const grupos = new Map();
    for (const pt of partes) {
      const ref = pt.chat || null;
      const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + pt.msgId;
      const c = this._msgCache.get(ck);
      if (c && Date.now() - c.at < 30 * 60 * 1000) continue;
      const g = JSON.stringify(ref);
      if (!grupos.has(g)) grupos.set(g, { ref, ids: [] });
      grupos.get(g).ids.push(pt.msgId);
    }
    for (const { ref, ids } of grupos.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const lote = ids.slice(i, i + 100);
        const msgs = await this.client.getMessages(this._peerDe(ref), { ids: lote });
        msgs.forEach((m) => {
          if (m && m.media && (m.media.document || m.media.photo)) this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + m.id, { msg: m, at: Date.now() });
        });
      }
    }
  }

  _rodarFila() {
    while (this._trabalhando < 6 && this._filaPrev.length) {
      const x = this._filaPrev.shift();
      this._trabalhando++;
      (async () => {
        const buf = await this._trecho(x.part, x.o, {});
        if (x.o === 0) { // .exe: já busca também o pedaço onde ficam os ícones
          let claro = null; try { claro = this._abrir(x.part, 0, buf); } catch {}
          const extra = this._anotarRegiao(x.part, claro).map((o) => ({ part: x.part, o, k: this._chavePrev(x.part) + '@' + o }))
            .filter((y) => !this._naFila.has(y.k));
          extra.forEach((y) => this._naFila.add(y.k));
          this._filaPrev = extra.concat(this._filaPrev);
        }
      })().catch(() => {}).finally(() => { this._trabalhando--; this._naFila.delete(x.k); this._rodarFila(); });
    }
  }

  /** Lê bytes [start, end] (inclusivo) de uma parte. Gerador assíncrono abortável com downloads em paralelo. */
  async *readRange(part, start, end, signal, raw = false, initialParallel = null) {
    if (end < start) return;
    if (!raw && part && part.cx && !this.chave) this._abrir(part, 0, Buffer.alloc(0)); // erro claro: falta a senha
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    // Seeking (start > 0) or explicit streaming playback launches parallel chunks immediately for zero-lag video playback;
    // offset 0 defaults to 1 so Explorer icon/thumbnail probes stay lightweight.
    const maxPar = initialParallel || PARALLEL;
    let paralelo = initialParallel || (start > 0 ? PARALLEL : 1), lidos = 0;
    const launch = () => {
      while (!signal?.aborted && pending.length < paralelo && next < offsets.length) {
        const o = offsets[next++];
        pending.push({ o, p: this._trecho(part, o, state, signal) });
      }
    };
    launch();
    while (pending.length) {
      if (signal && signal.aborted) break;
      const { o, p } = pending.shift();
      const fetched = await p;
      if (!fetched || (signal && signal.aborted)) break;
      const buf = raw ? fetched : this._abrir(part, o, fetched);
      if (++lidos >= 2) paralelo = maxPar;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break; // fim do arquivo
    }
  }

  /** Reads raw (still-encrypted if part.cx) bytes for backup replication without touching disk. */
  readRawRange(part, start, end, signal) {
    return this.readRange(part, start, end, signal, true);
  }

  // ---------- Sincronização: conversas e mídia ----------
  /** Mensagens Salvas + canais e grupos da conta (menos o canal do próprio TB Drive). */
  async listarConversas() {
    const meuCanal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [{ key: 'self', title: 'Saved Messages', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === meuCanal) continue;
        lista.push({ key: 'c' + e.id, title: e.title || 'Untitled', kind: e.megagroup ? 'grupo' : 'canal', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: !e.username });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        lista.push({ key: 'g' + e.id, title: e.title || 'Untitled', kind: 'grupo', ref: { type: 'chat', id: e.id.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: true });
      }
    }
    return lista;
  }

  /** Percorre fotos, vídeos, arquivos e músicas de uma conversa com id > minId. Gera {msg, info}. */
  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const vistos = new Set();
    const filtros = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filtros) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || vistos.has(msg.id)) continue;
        vistos.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  // ---------- Backup do índice dentro do próprio canal (múltiplas cópias redundantes) ----------
  async backupIndexRedundant(json, encryptIndex = false, copies = 3) {
    const payload = encryptIndex && this.chave ? cifrarJson(this.chave, json) : json;
    const buf = Buffer.from(JSON.stringify(payload));
    const totalCopies = Math.max(1, Math.min(5, Number(copies) || 3));
    const msgIds = [];
    for (let c = 0; c < totalCopies; c++) {
      const fileName = INDEX_BACKUP_NAMES[c] || `tbdrive-decrypt-backup-${c}.json`;
      const envio = this.novoEnvio({ nome: fileName, tamanho: buf.length });
      for (let o = 0; o < buf.length; o += UP_PARTE) await envio.escrever(buf.subarray(o, o + UP_PARTE));
      const tagNote = c === 0 ? `copy 1/${totalCopies}` : `decrypt backup ${c + 1}/${totalCopies} - do not delete`;
      const { msgId } = await envio.concluir(`${CHANNEL_MARK} index rev ${json.rev} (${tagNote})`);
      msgIds.push(msgId);
      if (c === 0) {
        try { await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true })); } catch {}
      }
    }
    return { msgId: msgIds[msgIds.length - 1], msgIds };
  }

  async backupIndex(json, encryptIndex = false) {
    const { msgId } = await this.backupIndexRedundant(json, encryptIndex, 3);
    return msgId;
  }

  /** Procura o backup de índice mais recente no canal (qualquer uma das cópias redundantes). Se for o mesmo ou mais antigo que 'conhecido', não baixa. */
  async findLatestIndex(conhecido, decryptKey = null) {
    const nameSet = new Set(INDEX_BACKUP_NAMES);
    const coletar = (msgs) => {
      const list = [];
      for (const m of msgs || []) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name && (nameSet.has(name) || /^tbdrive-decrypt-backup-\d+\.json$/i.test(name))) list.push(m);
      }
      return list;
    };
    // Read recent channel timeline first (avoids Telegram server-side search indexing lag after upload)
    const map = new Map();
    for (const m of coletar(await this.client.getMessages(this.peer, { limit: 50 }))) map.set(m.id, m);
    if (!map.size) {
      for (const fname of INDEX_BACKUP_NAMES) {
        for (const m of coletar(await this.client.getMessages(this.peer, { limit: 30, search: fname }))) map.set(m.id, m);
      }
    }
    const candidates = [...map.values()].sort((a, b) => b.id - a.id);
    if (!candidates.length) return null;
    if (conhecido && candidates[0].id <= conhecido) return { msgId: candidates[0].id, igual: true };
    for (const best of candidates) {
      if (conhecido && best.id <= conhecido) return { msgId: best.id, igual: true };
      try {
        const buf = await this.client.downloadMedia(best, {});
        const raw = JSON.parse(Buffer.from(buf).toString('utf8'));
        if (raw && raw.encIndex) {
          const k = decryptKey || this.chave;
          if (!k) return { msgId: best.id, locked: true, cifra: raw.cifra, encryptedPayload: raw };
          return { msgId: best.id, data: decifrarJson(k, raw) };
        }
        return { msgId: best.id, data: raw };
      } catch (e) {
        this.log(`Index copy ${best.id} unreadable, trying redundant copy...`, e.message);
      }
    }
    return null;
  }

  async disconnect() {
    for (const poolProp of ['_uploadPool', '_dlPool']) {
      if (this[poolProp]) {
        for (const s of this[poolProp].senders || []) {
          if (s && typeof s.disconnect === 'function') { try { await s.disconnect(); } catch {} }
        }
        this[poolProp] = null;
      }
    }
    try { await this.client.disconnect(); } catch {}
  }
}

function maiorFoto(ph) {
  let melhor = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && tam >= melhor.size) melhor = { type: sz.type, size: tam };
  }
  return melhor;
}

const EXT_MIME = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk' };

function dataNome(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

/** Nome, tamanho e tipo do arquivo de uma mensagem; null se não for arquivo (figurinha, e voz/GIF/vídeo redondo quando incluirCurtos=false). */
function infoMidia(msg, { incluirCurtos = false } = {}) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = maiorFoto(m.photo);
    if (!f.size) return null;
    return { name: `foto_${dataNome(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const animated = at(Api.DocumentAttributeAnimated);
  if (!incluirCurtos && animated) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (!incluirCurtos && audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (!incluirCurtos && video && video.roundMessage) return null;
  const mime = (doc.mimeType || '').split(';')[0].trim().toLowerCase();
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  if (!name) name = `${video ? 'video' : animated ? 'gif' : audio ? 'audio' : 'file'}_${dataNome(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

/**
 * Checks an app key against Telegram before it gets saved: connects with an empty session and asks
 * for the server config. A bad api_id/api_hash is refused on that first call, so a typo is caught
 * right there instead of leaving the user in front of a QR code that never loads.
 */
async function validarChave(apiId, apiHash) {
  const id = Number(String(apiId || '').trim());
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0) throw new Error('api_id must be a number.');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
  const c = new TelegramClient(new StringSession(''), id, hash, {
    connectionRetries: 1, autoReconnect: false, deviceModel: 'TB Drive', appVersion: '1.0.1', systemVersion: 'Windows',
  });
  c.setLogLevel('error');
  try {
    await c.connect();
    // auth.exportLoginToken is the one cheap call that really checks the pair: it is what the QR
    // login uses, needs no phone number, and Telegram answers API_ID_INVALID for a wrong key.
    // (help.getConfig and users.getFullUser accept any api_id, so they are useless for this.)
    await c.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] }));
    return true;
  } catch (e) {
    const m = String((e && (e.errorMessage || e.message)) || e);
    if (/API_ID/i.test(m)) throw new Error('Telegram refused this app key (API_ID_INVALID). Check api_id and api_hash at my.telegram.org.');
    if (/FLOOD/i.test(m)) throw new Error('Telegram asked to wait a bit. Try again in a few minutes.');
    throw new Error('Could not reach Telegram to check the key: ' + m);
  } finally {
    try { await c.disconnect(); } catch (e) { /* nothing to do */ }
  }
}

module.exports = { regiaoIconesPE, infoMidia, TelegramStorage, validarChave, CHANNEL_TITLE, INDEX_FILE_NAME, INDEX_BACKUP_NAMES };
