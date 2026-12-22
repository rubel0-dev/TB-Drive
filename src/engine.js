'use strict';
// Liga tudo: Telegram + índice + servidor local + montagem da unidade.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { IndexStore } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { DriveServer, PART_SIZE } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters, limparCacheAntigo, notifyShellRefresh } = require('./mount');
const { lerChaveEmbutida } = require('./chave-api');
const QRCode = require('qrcode');
const { importarConversas, mesclarIndices, migrarCategorias, reconciliarMensagensPrincipal, categoria } = require('./sync');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');
const { ThumbCache } = require('./thumbs');
const { BackupManager } = require('./backup');
const { StreamCache } = require('./stream-cache');
const cifra = require('./cifra');

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2); // 00xx -> +xx
  if (d.length < 8) throw new Error('Incomplete number. Include the country code, e.g. +1 555 000 0000');
  return '+' + d;
}

const comTempo = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]);

const DEFAULT_CACHE_GB = 5;
const DEFAULT_PREVIAS_MB = 2048; // 2 GB bounded preview cache ON by default for instant thumbnails
const STORAGE_POLICY_VERSION = 5;
const PREFERRED_WEBDAV_PORT = 48731;

class Engine {
  /**
   * @param {object} o
   * @param {string} o.dataDir  pasta de dados (índice, cache, temporários)
   * @param {string} o.rclonePath
   * @param {(cfg:object)=>void} o.saveConfig  persiste config (segredos já cifrados pelo main)
   * @param {object} o.config   config atual {apiId, apiHash, session, channel, letter, cacheSizeGB, lastBackupMsgId}
   */
  constructor({ dataDir, rclonePath, config, saveConfig, log, onState, resizeThumb }) {
    this.dataDir = dataDir;
    this.resizeThumb = resizeThumb || null;
    this.config = config || {};
    if (this.config.cifrar === undefined) this.config.cifrar = true; // encrypted by default
    if (this.config.cifrarIndice === undefined) this.config.cifrarIndice = true;
    if (this.config.folderChannels === undefined) this.config.folderChannels = false; // Single-channel virtual folders by default
    // Keep all drive data in Telegram only: no local full cache, no preview chunks, no local dev-folder copies,
    // and no background thumbnail crawler by default. These remain explicit opt-ins in Settings.
    if (this.config.localStoragePolicy !== STORAGE_POLICY_VERSION) {
      if (!this.config.modoEnvio) this.config.modoEnvio = 'direto';
      if (this.config.cachePreviasMB === undefined || this.config.cachePreviasMB === 0 || this.config.cachePreviasMB === 256) {
        this.config.cachePreviasMB = DEFAULT_PREVIAS_MB;
      }
      if (this.config.ignoreEnabled === undefined) this.config.ignoreEnabled = false;
      this.config.miniaturas = true;
      this.config.localStoragePolicy = STORAGE_POLICY_VERSION;
      this._storagePolicyMigrated = true;
    }
    if (!this.config.modoEnvio) this.config.modoEnvio = 'direto';
    if (this.config.ignoreEnabled === undefined) this.config.ignoreEnabled = false;
    if (!this.config.ignorePatterns) this.config.ignorePatterns = 'node_modules,.venv,venv,__pycache__,.next,.nuxt,dist,build,target';
    if (this.config.miniaturas === undefined) this.config.miniaturas = false;
    this.uploadPaused = false;
    this.uploadLimitKBps = Number(this.config.uploadLimitKBps) || 0;
    this._lockedRemoteIndex = null;
    this._unlockedFolders = new Set();
    this._lockedAccessNotice = new Map();
    this.saveConfig = saveConfig || (() => {});
    if (this._storagePolicyMigrated) {
      try { this.saveConfig(this.config); } catch {}
    }
    this.logLines = [];
    this.log = (...a) => {
      const line = `[${new Date().toLocaleTimeString('en-US')}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(line); if (this.logLines.length > 300) this.logLines.shift();
      if (log) log(line);
      this._emit();
    };
    this.onState = onState || (() => {});
    this.tg = null;
    const initProf = Array.isArray(this.config.profiles) ? this.config.profiles.find((p) => p.id === this.config.activeProfileId) : null;
    this.index = new IndexStore(path.join(dataDir, (initProf && initProf.indexFile) || 'indice.json'));
    // One-time cleanup of legacy local-only copies: all drive data must live in Telegram only.
    if (this._storagePolicyMigrated) {
      try {
        if (fs.existsSync(path.join(dataDir, 'indice.json')) || (initProf && initProf.indexFile)) this.index.load();
        this._purgeLegacyLocalOnly();
      } catch {}
    }
    try { fs.promises.rm(path.join(dataDir, 'local-ignored'), { recursive: true, force: true }).catch(() => {}); } catch {}
    this.server = null;
    this.mounter = new Mounter({ rclonePath, cacheDir: path.join(this._pastaCache(), 'cache'), log: this.log });
    this.mounter.onUnexpectedExit = () => {
      this.miniaturas.parar();
      this.log('The drive was unmounted unexpectedly.');
      this._emit();
      if (this.config.autoMount !== false && this.status === 'conectado' && !this._switchingProfile && this.onNeedRemount) {
        this.onNeedRemount();
      }
    };
    this.thumbs = new ThumbCache(path.join(dataDir, 'thumbs'));
    this.miniaturas = new Miniaturas({ dir: dataDir, index: this.index, letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null), thumbPathOf: (n) => this.thumbs.filePath(n), log: this.log, onChange: () => this._emit() });
    // Persistent playback chunks are part of the optional disk-cache mode only.
    // In direct mode, Telegram streams into the bounded in-memory chunk cache.
    this.streamCache = this.config.modoEnvio === 'cache'
      ? new StreamCache(path.join(this._pastaCache(), 'stream-cache'))
      : null;
    if (!this.streamCache) {
      // Older builds wrote playback chunks to disk even with Disk Cache turned off.
      // They are redundant copies of Telegram media, so remove that obsolete cache.
      fs.promises.rm(path.join(this._pastaCache(), 'stream-cache'), { recursive: true, force: true }).catch(() => {});
    }
    this._prefetching = new Set();
    this.user = null;
    // reconectando | desconectado | aguardando-qr | aguardando-codigo | aguardando-senha | escolhendo-canal | conectado | montado
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';
    this._pendingChannels = null;
    this._channelListLoading = false;
    this._channelListError = null;
    this._relinkingMain = false;
    this._backupTimer = null;
    this._backingUp = false;
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); if (this.backup) this.backup.notifyChange(); };
    this.pastas = new Pastas(this);
    this.backup = new BackupManager({ engine: this });
  }

  /** Onde ficam os caches (padrão: pasta de dados; a pessoa pode escolher outro disco em Opções). */
  _pastaCache() { return this.config.pastaCache || this.dataDir; }
  _limitePrevias() { const mb = this.config.cachePreviasMB; return mb === undefined || mb === null ? DEFAULT_PREVIAS_MB : Math.max(0, Number(mb) || 0); }
  _purgeLegacyLocalOnly() {
    try {
      if (this.index.purgeLocalOnly()) {
        this.index.saveNow();
        this.log('Removed legacy local-only files from the index (Telegram-only storage policy).');
      }
    } catch {}
  }

  async refreshLetters() { this._letters = await freeLetters(this.mounter.letter); this._emit(); return this._letters; }

  _emit() { clearTimeout(this._emitT); this._emitT = setTimeout(() => this.onState(this.state()), 100); }

  _categoryStats() {
    const cats = { Photos: { files: 0, bytes: 0 }, Videos: { files: 0, bytes: 0 }, Music: { files: 0, bytes: 0 }, Documents: { files: 0, bytes: 0 }, Programs: { files: 0, bytes: 0 }, Archives: { files: 0, bytes: 0 }, Other: { files: 0, bytes: 0 } };
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || n.localOnly) continue;
      const c = categoria(n.path, null, n.size || 0);
      if (!cats[c]) cats[c] = { files: 0, bytes: 0 };
      cats[c].files++;
      cats[c].bytes += n.size || 0;
    }
    return cats;
  }

  _codingProjectRoots() {
    const MARKER_FILES = new Set([
      'package.json', 'pubspec.yaml', 'pubspec.lock', 'tsconfig.json', 'jsconfig.json',
      'cargo.toml', 'pyproject.toml', 'requirements.txt', 'setup.py', 'go.mod', 'pom.xml',
      'build.gradle', 'build.gradle.kts', 'settings.gradle', 'cmakelists.txt', 'composer.json',
      'gemfile', 'makefile', 'dockerfile', '.gitignore', 'angular.json', 'vite.config.js',
      'vite.config.ts', 'next.config.js', 'next.config.mjs', 'nuxt.config.ts', 'svelte.config.js',
    ]);
    const MARKER_DIRS = new Set([
      '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.dart_tool', '.gradle',
      '.idea', '.vscode', 'assets.xcassets', 'mipmap-hdpi', 'mipmap-mdpi', 'mipmap-xhdpi',
      'mipmap-xxhdpi', 'mipmap-xxxhdpi',
    ]);
    const CODE_EXT = /\.(?:dart|tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|kts|swift|c|cpp|cc|h|hpp|cs|php|rb|vue|svelte|scss|sass|less|html?)$/i;
    const SUB_CONTAINER = new Set(['android', 'ios', 'app', 'src', 'web', 'macos', 'linux', 'windows', 'lib', 'res', 'assets']);
    const roots = new Set();
    for (const n of this.index.nodes.values()) {
      if (n.path === '/') continue;
      const lp = n.path.toLowerCase();
      if (lp === '/telegram' || lp.startsWith('/telegram/')) continue;
      const base = path.posix.basename(lp);
      const parent = path.posix.dirname(lp);
      if (n.type === 'dir') {
        if (MARKER_DIRS.has(base)) {
          let r = parent !== '/' ? parent : lp;
          while (r !== '/' && SUB_CONTAINER.has(path.posix.basename(r))) {
            const up = path.posix.dirname(r);
            if (up === '/') break;
            r = up;
          }
          roots.add(r);
        }
      } else {
        const isCodeMarker = MARKER_FILES.has(base) || /\.(?:sln|csproj|xcodeproj|pbxproj)$/i.test(base) || CODE_EXT.test(base);
        if (isCodeMarker && parent !== '/') {
          let r = parent;
          while (r !== '/' && SUB_CONTAINER.has(path.posix.basename(r))) {
            const up = path.posix.dirname(r);
            if (up === '/') break;
            r = up;
          }
          roots.add(r);
        }
      }
    }
    // Collapse nested project dirs so only top-most detected project folder roots remain,
    // and promote a parent folder if it contains multiple code subfolders (e.g. /Duel call/duel_call_app)
    const sorted = [...roots].sort((a, b) => a.length - b.length);
    const minimal = [];
    for (const r of sorted) {
      if (!minimal.some((m) => r === m || r.startsWith(m + '/'))) minimal.push(r);
    }
    return minimal;
  }

  _isProjectMedia(filePath, projectRoots) {
    const lp = String(filePath || '').toLowerCase();
    if (lp === '/telegram' || lp.startsWith('/telegram/')) return false;
    if (projectRoots.some((r) => lp.startsWith(r + '/'))) return true;
    const base = path.posix.basename(lp);
    if (/^(?:icon-app-|launchimage|ic_launcher|favicon|apple-touch-icon|splash)/i.test(base)) return true;
    if (/\/(?:assets\.xcassets|mipmap-[^/]+|drawable[^/]*|ios\/runner|android\/app|macos\/runner|web\/icons|\.git|node_modules|\.dart_tool)\//i.test(lp)) return true;
    return false;
  }

  state() {
    const s = this.index.stats();
    const logado = this.status === 'conectado' || this.status === 'montado';
    return {
      status: this.status,
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!this._api(),
      apiKey: this.apiKeySource(),
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode } : null,
      letter: this.config.letter || 'T',
      driveEnabled: this.config.autoMount !== false,
      theme: this.config.theme === 'light' ? 'light' : 'dark',
      cacheSizeGB: this.config.cacheSizeGB || DEFAULT_CACHE_GB,
      modoEnvio: this.config.modoEnvio === 'cache' ? 'cache' : 'direto',
      pastaCache: this._pastaCache(),
      cachePreviasMB: this._limitePrevias(),
      cifra: this._cifraInfo(),
      cifrarIndice: this.config.cifrarIndice !== false,
      needsEncryptionSetup: !!(logado && this.config.cifrar !== false && !this.index.meta.cifra),
      uploadPaused: !!this.uploadPaused,
      uploadLimitKBps: this.uploadLimitKBps || 0,
      trashCount: this.index.listTrash().length,
      ignoreEnabled: this.config.ignoreEnabled === true,
      ignorePatterns: this.config.ignorePatterns || '',
      folderChannels: !!this.config.folderChannels,
      profiles: (this.config.profiles || []).map((p) => ({ id: p.id, name: p.name, channelTitle: p.channel?.title || p.name })),
      activeProfileId: this.config.activeProfileId || 'default',
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      serverPort: this.server ? this.server.port : null,
      streamToken: this.token || null,
      stats: s,
      categories: this._categoryStats(),
      activity: this._atividadeVisivel(),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      backup: this.backup.info(),
      loginChannels: this.status === 'escolhendo-canal' ? {
        loading: !!this._channelListLoading,
        error: this._channelListError || '',
        channels: this._pendingChannels ? this._pendingChannels.channels : [],
        stats: this._pendingChannels ? this._pendingChannels.stats : { totalPrivate: 0, tbDriveCount: 0, tbDriveMainCount: 0 },
      } : null,
      countryCode: this.countryCode || '',
      previas: this.tg && this.tg.previas ? this.tg.previas.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas === true },
    };
  }

  /**
   * Transferências mostradas na tela. Leituras pequenas (o Windows montando ícones/miniaturas e o
   * pré-carregador) ficam ocultas: só aparece download de verdade (cópia, abrir arquivo grande).
   */
  _atividadeVisivel() {
    if (!this.server) return [];
    const mini = this.miniaturas.atual ? this.miniaturas.atual.split('/').pop() : null;
    return [...this.server.active.values()].filter((a) => a.type !== 'baixando' || (a.name !== mini && a.done >= 8 * 1024 * 1024));
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    const k = this._api();
    if (!k) throw new Error('App key not configured.');
    const lim = this._limitePrevias();
    this.tg = new TelegramStorage({ apiId: k.apiId, apiHash: k.apiHash, session: session === undefined ? this.config.session : session, log: this.log, cacheDir: lim > 0 ? path.join(this._pastaCache(), 'previas') : null });
    if (this.tg.previas) this.tg.previas.limite = lim * 1024 * 1024;
    this.tg.streamCache = this.streamCache;
    this.tg.uploadPaused = !!this.uploadPaused;
    this.tg.uploadLimitKBps = this.uploadLimitKBps || 0;
    this._carregarChave();
  }

  // ---------- Criptografia opcional dos arquivos ----------
  _carregarChave() {
    if (!this.tg) return;
    this.tg.chave = null;
    for (const acc of this.backup?.accounts || []) if (acc.tg) acc.tg.chave = null;
    if (!this.config.chaveCifra) return;
    try {
      const k = Buffer.from(this.config.chaveCifra, 'base64');
      const cofre = this.index.meta.cifra;
      if (k.length === 32 && (!cofre || !cofre.id || cofre.id === cifra.idChave(k))) {
        this.tg.chave = k;
        for (const acc of this.backup?.accounts || []) if (acc.tg) acc.tg.chave = k;
      }
    } catch {}
  }

  _cifraInfo() {
    const cofre = this.index.meta.cifra;
    const temChave = !!(this.tg && this.tg.chave);
    return { ligado: this.config.cifrar !== false && temChave, existe: !!cofre, desbloqueada: temChave, precisaSenha: !!cofre && !temChave };
  }

  _guardarChave(k) {
    this.config.chaveCifra = k.toString('base64');
    if (this.tg) this.tg.chave = k;
    for (const acc of this.backup?.accounts || []) if (acc.tg) acc.tg.chave = k;
  }

  /** Liga a criptografia dos próximos envios. Sempre exige e confere a senha. */
  async ligarCifra(senha) {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    if (!senha || String(senha).length < 6) throw new Error('Enter your encryption password (at least 6 characters).');
    if (!this.index.meta.cifra) {
      await comTempo(this.buscarMudancas(), 3500).catch(() => {}); // outro PC pode já ter criado a chave
    }
    let k;
    if (this.index.meta.cifra) k = cifra.abrirCofre(this.index.meta.cifra, senha);
    else {
      const r = cifra.criarCofre(senha);
      k = r.chave;
      this.index.meta.cifra = r.cofre;
      this.index.changed();
      this.log('Encryption key created. Keep the password: without it nobody can open the encrypted files.');
    }
    this._guardarChave(k);
    this.config.cifrar = true;
    this._syncBackupMetaToIndex();
    this.saveConfig(this.config);
    this.log('Encryption on: the next uploaded files are encrypted.');
    this.backupNow().catch(() => {});
    this._emit();
    return this._cifraInfo();
  }

  desligarCifra(senha) {
    // Only skipping initial first-login setup (when no password vault exists yet) works without a password.
    // Once a password has been set, turning encryption OFF requires verifying that password.
    if (this.index.meta.cifra) {
      if (!senha) throw new Error('Enter your encryption password to turn off encryption.');
      cifra.abrirCofre(this.index.meta.cifra, senha);
    }
    this.config.cifrar = false;
    this.saveConfig(this.config);
    this.log('Encryption off for the next uploads (files already encrypted still open).');
    this._emit();
    return this._cifraInfo();
  }

  /** Outro computador: digita a senha para abrir os arquivos (e índice cifrado, se houver). */
  desbloquearCifra(senha) {
    if (!this.index.meta.cifra) throw new Error('No encrypted files in this account.');
    const k = cifra.abrirCofre(this.index.meta.cifra, senha);
    this._guardarChave(k);
    if (this._lockedRemoteIndex && this._lockedRemoteIndex.encryptedPayload) {
      const dec = cifra.decifrarJson(k, this._lockedRemoteIndex.encryptedPayload);
      this.index.fromJSON(dec);
      this.index.purgeLocalOnly();
      this.index.saveNow();
      this._gravarBase(dec);
      this.config.lastBackupMsgId = this._lockedRemoteIndex.msgId;
      this._lockedRemoteIndex = null;
      this._saveActiveProfileMeta();
    }
    const rest = this._restoreBackupsFromIndex();
    this.saveConfig(this.config);
    if (rest.restored > 0 && this.backup) {
      this.backup.resume().then(async () => {
        await this._ensureActiveProfileBackups().catch(() => {});
        if (this.backup.status === 'connected') this.backup.startWorker();
        this._emit();
      }).catch(() => {});
    }
    this.log('Encryption password accepted: the encrypted files open on this computer now.');
    this._emit();
    return this._cifraInfo();
  }

  trocarSenhaCifra(atual, nova) {
    if (!this.index.meta.cifra) throw new Error('Encryption is not turned on yet.');
    const k = cifra.abrirCofre(this.index.meta.cifra, atual);
    this.index.meta.cifra = cifra.embrulhar(k, nova);
    this.index.changed();
    this._guardarChave(k);
    this.saveConfig(this.config);
    this.log('Encryption password changed.');
    this.backupNow().catch(() => {});
    this._emit();
    return this._cifraInfo();
  }

  /** Chave própria (avançado) tem prioridade; senão usa a embutida no app. */
  _api() {
    if (this.config.apiId && this.config.apiHash) return { apiId: this.config.apiId, apiHash: this.config.apiHash };
    return lerChaveEmbutida();
  }

  /** Which app key this install uses: one the user typed in, or the one embedded in the build. */
  apiKeySource() {
    const builtin = lerChaveEmbutida();
    if (this.config.apiId && this.config.apiHash) return { source: 'user', apiId: String(this.config.apiId), hasBuiltin: !!builtin };
    return builtin ? { source: 'builtin', apiId: String(builtin.apiId), hasBuiltin: true } : { source: 'none', apiId: null, hasBuiltin: false };
  }

  /**
   * Saves a user-supplied Telegram app key. The existing session was created with the old
   * key, so it is dropped: the next login uses the new one. Returns { apiId }.
   */
  async setApiKey(apiId, apiHash) {
    const id = String(apiId || '').trim();
    const hash = String(apiHash || '').trim().toLowerCase();
    if (!/^\d{5,12}$/.test(id)) throw new Error('api_id must be 5 to 12 digits.');
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
    const mudou = String(this.config.apiId || '') !== id || String(this.config.apiHash || '') !== hash;
    this.config.apiId = id;
    this.config.apiHash = hash;
    if (mudou && this.config.session) await this.logout();
    else { this.saveConfig(this.config); this._emit(); }
    return { apiId: id };
  }

  /** Goes back to the key embedded in this build (if any). Drops the session when it changes. */
  async clearApiKey() {
    if (!this.config.apiId && !this.config.apiHash) return true;
    delete this.config.apiId;
    delete this.config.apiHash;
    this.config._explicitClearAuth = true;
    if (this.config.session) await this.logout();
    else { this.saveConfig(this.config); this._emit(); }
    return true;
  }

  // ---------- Login por QR Code ----------
  async startQr() {
    if (this._qrCancel) return; // já rodando
    if (this.status === 'reconectando') return; // ainda entrando com o login salvo
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
      await this._enterChannelSelection();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  /**
   * Ao abrir o app: entra com o login salvo. Sem internet (PC acabou de ligar), tenta de novo sozinho
   * até conseguir. Só pede login de novo se o Telegram disser que a sessão foi encerrada.
   */
  async resume() {
    if (!this._api()) { this.status = 'desconectado'; this._emit(); return false; }
    if (!this.config.session) {
      if (this.backup.accounts.length) {
        const bok = await this.backup.resume().catch(() => false);
        const cand = bok && this.backup.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
        if (cand) {
          this.index.load();
          await this.promoteBackupToMain(cand, 'Main account not connected');
          if (this.onLoggedIn) this.onLoggedIn();
          return true;
        }
      }
      this.log(`No saved login. Showing login.`);
      this.status = 'desconectado'; this._emit();
      return false;
    }
    this.log('Signing in with the saved login...');
    this.status = 'reconectando';
    this._emit();
    for (let t = 0; this.status === 'reconectando'; t++) {
      try {
        this._newClient();
        await comTempo(this.tg.connect(), 25000);
        const r = await comTempo(this.tg.sessaoValida(), 25000);
        if (r === false) {
          this.log('Main Telegram session ended or banned.');
          this.backup.mainHealth = { status: 'error', ok: false, fatal: true, reason: 'Main Telegram session ended or banned.' };
          if (this.backup.accounts.length) {
            const bok = await this.backup.resume().catch(() => false);
            const cand = bok && this.backup.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
            if (cand) {
              this.index.load();
              await this.promoteBackupToMain(cand, 'Main Telegram session ended or banned');
              if (this.onLoggedIn) this.onLoggedIn();
              return true;
            }
          }
          this.config.session = ''; this.saveConfig(this.config);
          this.status = 'desconectado'; this._emit();
          return false;
        }
        if (this.status !== 'reconectando') return false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (this.tg && typeof this.tg.disconnect === 'function') await Promise.resolve(this.tg.disconnect()).catch(() => {});
        if (this.status !== 'reconectando') return false;
        const msg = e.errorMessage || e.message || String(e);
        if (/PHONE_NUMBER_BANNED|USER_DEACTIVATED/.test(msg)) {
          this.backup.mainHealth = { status: 'error', ok: false, fatal: true, reason: msg };
          if (this.backup.accounts.length) {
            const bok = await this.backup.resume().catch(() => false);
            const cand = bok && this.backup.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
            if (cand) {
              this.index.load();
              await this.promoteBackupToMain(cand, msg);
              if (this.onLoggedIn) this.onLoggedIn();
              return true;
            }
          }
        }
        const seg = Math.min(5 * (t + 1), 15);
        this._semRede = true;
        this.log(`No connection to Telegram (${msg}). Retrying in ${seg}s...`);
        this._emit();
        await new Promise((res) => { this._acordar = res; setTimeout(res, seg * 1000); });
      } finally { this._semRede = this.status === 'reconectando' && this._semRede; }
    }
    return false;
  }

  /** "Entrar com outra conta" enquanto reconecta. */
  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    phone = normalizaTelefone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(phone);
    this.status = 'aguardando-codigo';
    this.log('Code sent to', phone, r.viaApp ? '(in the Telegram app)' : '(by SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
    await this._enterChannelSelection();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._enterChannelSelection();
    return { ok: true };
  }

  async _enterChannelSelection() {
    this.qr = null;
    this.user = await comTempo(this.tg.me(), 30000);
    this.status = 'escolhendo-canal';
    this._channelListLoading = true;
    this._channelListError = null;
    this._pendingChannels = null;
    this._emit();
    const res = await this.refreshLoginChannels();
    // First-time user (no prior TB Drive channels on this Telegram account): auto-create an archived & muted private channel.
    if (!this._relinkingMain && res && res.stats && res.stats.tbDriveCount === 0 && !this._channelListError) {
      await this._resetDriveStateForChannelSwitch();
      const ch = await comTempo(this.tg.createNamedChannel('TB Drive'), 60000);
      this._relinkingMain = false;
      this._pendingChannels = null;
      this._channelListLoading = false;
      this.config.session = this.tg.sessionString();
      this.config.channel = { id: String(ch.id), hash: String(ch.hash), title: ch.title || 'TB Drive' };
      if (this.tg && typeof this.tg._peerDe === 'function') {
        this.tg.peer = this.tg._peerDe({ type: 'channel', id: this.config.channel.id, hash: this.config.channel.hash });
      }
      this.log('First-time setup: private channel created, archived & muted:', this.config.channel.title);
      await this._finishLoggedInSetup({ fresh: true, preserveExistingChannel: true });
    }
  }

  async refreshLoginChannels() {
    if (!this.tg) throw new Error('Connect Telegram first.');
    this._channelListLoading = true;
    this._channelListError = null;
    this._emit();
    try {
      this._pendingChannels = await comTempo(this.tg.listPrivateChannels(), 45000);
    } catch (e) {
      this._channelListError = e.errorMessage || e.message || String(e);
      this._pendingChannels = { channels: [], stats: { totalPrivate: 0, tbDriveCount: 0, tbDriveMainCount: 0, tbDriveBackupCount: 0 } };
    } finally {
      this._channelListLoading = false;
      this._emit();
    }
    return this._pendingChannels;
  }

  async cancelLoginChannel() {
    this._pendingChannels = null;
    this._channelListLoading = false;
    this._channelListError = null;
    this._relinkingMain = false;
    if (this.tg) await this.tg.disconnect().catch(() => {});
    this.tg = null;
    this.user = null;
    this.status = 'desconectado';
    this._emit();
    return true;
  }

  async _resetDriveStateForChannelSwitch() {
    this._pararTimers();
    this.miniaturas.parar();
    if (this.backup) {
      this.backup.stopWorker();
      this.backup.stopHealthMonitor();
      for (const acc of this.backup.accounts || []) {
        if (acc.tg) await acc.tg.disconnect().catch(() => {});
      }
      this.backup.accounts = [];
      this.backup.demotedMain = null;
      this.backup.failoverActive = false;
      this.backup.promotedNotice = '';
    }
    this.config.backups = [];
    delete this.config.demotedMain;
    delete this.config.backupSession;
    delete this.config.backupChannel;
    delete this.config.backupLastIndexMsgId;
    delete this.config.backupUser;
    delete this.config.profiles;
    delete this.config.activeProfileId;
    this.config.lastBackupMsgId = null;
    this.config.lastBackupMsgIds = [];
    this._lockedRemoteIndex = null;
    if (this.tg) this.tg.chave = null;
    this.config.chaveCifra = '';
    try {
      for (const f of fs.readdirSync(this.dataDir)) {
        if (/^indice.*\.json$/i.test(f)) fs.rmSync(path.join(this.dataDir, f), { force: true });
      }
    } catch {}
    const freshIdx = new IndexStore(path.join(this.dataDir, 'indice.json'));
    freshIdx.onChange = () => { this._scheduleBackup(); this._emit(); if (this.backup) this.backup.notifyChange(); };
    this.index = freshIdx;
    if (this.server) this.server.index = freshIdx;
    if (this.miniaturas) this.miniaturas.index = freshIdx;
  }

  async selectLoginChannel({ channelId, createTitle } = {}) {
    if (!this.tg || this.status !== 'escolhendo-canal') throw new Error('No pending Telegram login.');
    const prevChannelId = this.config.channel && this.config.channel.id ? String(this.config.channel.id) : null;
    let ch;
    let isCreated = false;
    if (createTitle && String(createTitle).trim()) {
      ch = await comTempo(this.tg.createNamedChannel(String(createTitle).trim()), 60000);
      isCreated = true;
    } else if (channelId) {
      const list = (this._pendingChannels && this._pendingChannels.channels) || [];
      const picked = list.find((c) => String(c.id) === String(channelId));
      if (!picked) throw new Error('Selected channel not found.');
      ch = await comTempo(this.tg.ensureChannel({ id: picked.id, hash: picked.hash, title: picked.title }, picked.title), 60000);
      isCreated = !!ch.created;
    } else {
      throw new Error('Select a private channel or create a new one.');
    }

    const sameChannelRelink = this._relinkingMain && prevChannelId && String(prevChannelId) === String(ch.id);
    if (!sameChannelRelink) {
      await this._resetDriveStateForChannelSwitch();
    }
    this._relinkingMain = false;
    this._pendingChannels = null;
    if (this._unlockedFolders) this._unlockedFolders.clear();
    this._channelListLoading = false;
    this._channelListError = null;

    this.config.session = this.tg.sessionString();
    this.config.channel = { id: String(ch.id), hash: String(ch.hash), title: ch.title || 'TB Drive' };
    if (this.tg && typeof this.tg._peerDe === 'function') {
      this.tg.peer = this.tg._peerDe({ type: 'channel', id: this.config.channel.id, hash: this.config.channel.hash });
    }
    await this._finishLoggedInSetup({ fresh: isCreated, preserveExistingChannel: true });
    return true;
  }

  async listPrivateChannels() {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    const res = await comTempo(this.tg.listPrivateChannels(), 45000);
    return {
      ...res,
      activeChannelId: this.config.channel && this.config.channel.id ? String(this.config.channel.id) : null,
    };
  }

  async switchMainChannel({ channelId, createTitle } = {}) {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    if (this.config.channel && this.index.rev && this.backup.mainHealth.ok) {
      await this.backupNow().catch(() => {});
    }
    const prevBackups = (this.backup && Array.isArray(this.backup.accounts) ? this.backup.accounts : [])
      .filter((a) => a && a.session)
      .map((a) => ({ id: a.id, session: a.session, user: a.user || null, addedAt: a.addedAt || Date.now() }));
    const wasMounted = !!this.mounter.letter;
    const oldLetter = this.mounter.letter || this.config.letter;
    if (wasMounted) await this.unmount().catch(() => {});

    let ch;
    let isCreated = false;
    if (createTitle && String(createTitle).trim()) {
      ch = await comTempo(this.tg.createNamedChannel(String(createTitle).trim()), 60000);
      isCreated = true;
    } else if (channelId) {
      const { channels } = await comTempo(this.tg.listPrivateChannels(), 45000);
      const picked = channels.find((c) => String(c.id) === String(channelId));
      if (!picked) throw new Error('Private channel not found on this Telegram account.');
      ch = await comTempo(this.tg.ensureChannel({ id: picked.id, hash: picked.hash, title: picked.title }, picked.title), 60000);
      isCreated = !!ch.created;
    } else {
      throw new Error('Select a private channel.');
    }

    await this._resetDriveStateForChannelSwitch();
    this.config.channel = { id: String(ch.id), hash: String(ch.hash), title: ch.title || 'TB Drive' };
    if (this.tg && typeof this.tg._peerDe === 'function') {
      this.tg.peer = this.tg._peerDe({ type: 'channel', id: this.config.channel.id, hash: this.config.channel.hash });
    }
    await this._finishLoggedInSetup({ fresh: isCreated, preserveExistingChannel: true });
    // If the target channel had no linked backups of its own, keep the Main account's existing Backup Telegrams
    // and auto-create matching "<Channel> Backup" channels on each of them.
    if (prevBackups.length && this.backup && !this.backup.accounts.length) {
      this.config.backups = prevBackups.map((b) => ({
        ...b,
        channel: null,
        lastIndexMsgId: null,
        lastIndexByProfile: {},
        lastIndexMsgIdsByProfile: {},
      }));
      this.backup._syncAccountsFromConfig();
      this.saveConfig(this.config);
      this.backup.resume().then(async () => {
        await this._ensureActiveProfileBackups().catch(() => {});
        if (this.backup.status === 'connected') this.backup.startWorker();
        this._emit();
      }).catch(() => {});
    }
    if (wasMounted && !this.mounter.letter) {
      await this.mount(oldLetter).catch(() => {});
    }
    this.log(`Switched Main Telegram channel to: ${this.config.channel.title}`);
    return true;
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    // com tempo limite: se o Telegram não responder (ex.: app fechado à força há pouco), tenta de novo
    this.user = await comTempo(this.tg.me(), 30000);
    this.log('Signed in as', this.user.name || this.user.phone);

    // If a saved Main channel was deleted while the app was closed, promote a healthy Backup automatically instead of creating an empty channel
    const savedCh = this.config.channel;
    const hasExistingIndex = this.index.load() && this.index.stats().files > 0;
    if (savedCh && savedCh.id && hasExistingIndex) {
      const stillExists = await comTempo(this.tg.canalExiste(savedCh), 20000).catch(() => true);
      if (!stillExists) {
        this.log('Saved Main channel was deleted on Telegram. Checking Backup accounts for automatic failover...');
        this.backup.mainHealth = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Main channel was deleted on Telegram!' };
        await this.backup.resume().catch(() => false);
        const cand = this.backup.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
        if (cand) {
          await this.promoteBackupToMain(cand, 'Main channel was deleted on Telegram');
          if (this.onLoggedIn) this.onLoggedIn();
          return;
        }
        // No healthy backup available: keep existing local index intact and report the problem clearly
        this._carregarChave();
        this.status = 'conectado';
        await this._startServer();
        this._iniciarTimers();
        this.backup.startHealthMonitor();
        this._emit();
        if (this.onLoggedIn) this.onLoggedIn();
        return;
      }
    }

    const ch = await comTempo(this.tg.ensureChannel(this.config.channel, null, this.config.deletedDriveChannels || []), 60000);
    if (ch.created) this.log('Private channel created:', ch.title);
    else this.log('Using channel:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || 'TB Drive' };
    await this._finishLoggedInSetup({ fresh: ch.created, preserveExistingChannel: false });
  }

  async _finishLoggedInSetup({ fresh = false, preserveExistingChannel = false } = {}) {
    if (!preserveExistingChannel) {
      this._ensureDefaultProfile();
    } else {
      const ch = this.config.channel;
      if (!Array.isArray(this.config.profiles) || !this.config.profiles.length) {
        this.config.profiles = [{
          id: 'default',
          name: (ch && ch.title) || 'TB Drive',
          channel: ch || null,
          indexFile: 'indice.json',
          baseFile: 'indice-base.json',
          lastBackupMsgId: this.config.lastBackupMsgId || null,
          backupChannel: null,
          backupChannels: {},
          backupLastIndexMsgId: null,
        }];
        this.config.activeProfileId = 'default';
      }
    }
    const activeBefore = this.config.profiles.find((p) => p.id === (this.config.activeProfileId || 'default'));
    if (activeBefore) activeBefore.channel = this.config.channel;
    await this._discoverDriveProfiles().catch(() => {});
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
    await this._loadIndex(fresh);
    this._carregarChave();
    const rest = this._restoreBackupsFromIndex();
    if (rest.restored > 0) this.log(`Auto-restored ${rest.restored} Backup Telegram account(s) linked to "${this.config.channel?.title || 'Main'}".`);
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
    this.backup.mainHealth = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };
    this.backup.failoverActive = false;
    if (this.index.meta.cifra && !this.tg.chave) this.log('This account has encrypted files: enter the password in Settings > Encryption to open them on this computer.');
    this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    if (this.backup.accounts.length) {
      this.backup.resume().then(async () => {
        await this._ensureActiveProfileBackups().catch(() => {});
        if (this.backup.status === 'connected') this.backup.startWorker();
        this._emit();
      }).catch(() => {});
    }
    this.backup.startHealthMonitor();
    this._emit();
    if (this.onLoggedIn) this.onLoggedIn();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (fresh) { if (!hasLocal) this.index.saveNow(); return; }
    try {
      const remoto = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null);
      if (remoto && remoto.locked) {
        this._lockedRemoteIndex = remoto;
        if (remoto.cifra) { this.index.meta.cifra = remoto.cifra; this.index.saveNow(); }
        this.log('Encrypted index found: enter your encryption password to unlock your file tree.');
      } else if (remoto && !remoto.igual) {
        if (!hasLocal) {
          this.index.fromJSON(remoto.data);
          this.index.saveNow();
          this._gravarBase(remoto.data);
          this.config.lastBackupMsgId = remoto.msgId;
          this.saveConfig(this.config);
          this.log(`Index restored from Telegram (${this.index.stats().files} files).`);
        } else this._aplicarRemoto(remoto);
      }
    } catch (e) { this.log('Could not read the index from the channel:', e.message); }
    this._purgeLegacyLocalOnly();
    migrarCategorias(this.index, this.log);
    this.log(`Index: ${this.index.stats().files} files, ${this.index.stats().dirs} folders.`);
  }

  // ---------- Vários computadores: o índice no canal é mesclado com o local ----------
  _arqBase() {
    const p = Array.isArray(this.config.profiles) ? this.config.profiles.find((x) => x.id === this.config.activeProfileId) : null;
    return path.join(this.dataDir, (p && p.baseFile) || 'indice-base.json');
  }
  _lerBase() { try { return JSON.parse(fs.readFileSync(this._arqBase(), 'utf8')); } catch { return null; } }
  _gravarBase(json) { try { fs.writeFileSync(this._arqBase(), JSON.stringify(json)); } catch {} }

  /** Junta o índice que outro computador salvou no canal com o deste computador. */
  _aplicarRemoto(remoto) {
    if (this.config.lastBackupMsgId && remoto.msgId <= this.config.lastBackupMsgId) return;
    const prevParts = [];
    for (const n of this.index.nodes.values()) {
      if (n.type === 'file') for (const pt of n.parts || []) if (!pt.chat || pt.dono) prevParts.push(pt);
    }
    const { json, igualAoRemoto } = mesclarIndices(this._lerBase(), this.index.toJSON(), remoto.data);
    const antes = this.index.stats().files;
    this.index.fromJSON(json);
    this.index.purgeLocalOnly();
    this.index.saveNow();
    this._gravarBase(remoto.data);
    this.config.lastBackupMsgId = remoto.msgId;
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
    if (!igualAoRemoto) this.index.changed(); // envia a versão juntada
    if (prevParts.length) this.apagarOrfas(prevParts).catch(() => {});
    this._carregarChave();
    const rest = this._restoreBackupsFromIndex();
    if (rest.restored > 0 && this.backup) {
      this.backup.resume().then(async () => {
        await this._ensureActiveProfileBackups().catch(() => {});
        if (this.backup.status === 'connected') this.backup.startWorker();
        this._emit();
      }).catch(() => {});
    }
    const depois = this.index.stats().files;
    this.log(`Changes from another computer applied (${depois - antes >= 0 ? '+' : ''}${depois - antes} files).`);
    this._emit();
  }

  _serial(fn) {
    const r = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = r.catch(() => {});
    return r;
  }

  /** Procura no canal um índice mais novo salvo por outro computador. */
  buscarMudancas() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      if (this.backup && !this.backup.mainHealth.ok && this.backup.mainHealth.fatal) return false;
      try {
        const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
        this._ultimaBusca = Date.now();
        if (!remoto || remoto.igual) { this._emit(); return false; }
        if (remoto.locked) {
          this._lockedRemoteIndex = remoto;
          if (remoto.cifra && !this.index.meta.cifra) { this.index.meta.cifra = remoto.cifra; this.index.saveNow(); }
          this._emit();
          return false;
        }
        this._aplicarRemoto(remoto);
        return true;
      } catch (e) {
        const m = String(e.errorMessage || e.message || e);
        if (/CHANNEL_INVALID|CHANNEL_PRIVATE/.test(m) && this.backup) {
          this.backup.mainHealth = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Main channel was deleted on Telegram!' };
          this.backup.checkHealth().catch(() => {});
          return false;
        }
        throw e;
      }
    });
  }

  // ---------- Sincronização com as conversas do Telegram ----------
  _syncInfo() {
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      rodando: !!this._sync, progresso: this._syncProg || null, ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length, auto: this.config.syncAuto !== false, ultimaBusca: this._ultimaBusca || null,
      modo: this.config.syncModo === 'horario' ? 'horario' : 'intervalo', intervaloMin: this._intervaloSync(), horario: this.config.syncHorario || '03:00',
      proxima: this._proximaSync(),
      pastas: this.pastas.lista(),
    };
  }

  async listarConversas() {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    const pastaIds = new Set(Object.values(this.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const lista = (await this.tg.listarConversas()).filter((c) => !(c.ref.type === 'channel' && (pastaIds.has(String(c.ref.id)) || (c.kind === 'canal' && c.criador && c.privado))));
    const salvas = this.index.meta.sync?.chats;
    for (const c of lista) {
      const s = salvas?.[c.key];
      c.on = s ? !!s.on : (!salvas && (c.kind === 'salvas' || c.criador)); // 1ª vez: Mensagens Salvas + o que é seu
      c.jaSincronizada = !!(s && s.lastId);
    }
    return lista;
  }

  _intervaloSync() { return Math.max(5, Math.min(24 * 60, Number(this.config.syncIntervaloMin) || 15)); }

  /** Quando será a próxima sincronização automática (ms), ou null se desligada. */
  _proximaSync() {
    if (this.config.syncAuto === false) return null;
    const ultimo = this._ultimaAuto || this.index.meta.sync?.ultimo || 0;
    if (this.config.syncModo === 'horario') {
      const [h, m] = String(this.config.syncHorario || '03:00').split(':').map(Number);
      const hoje = new Date(); hoje.setHours(h || 0, m || 0, 0, 0);
      let alvo = hoje.getTime();
      if (ultimo >= alvo || Date.now() - alvo > 6 * 3600 * 1000) alvo += 24 * 3600 * 1000; // já feita hoje (ou muito atrasada: amanhã)
      return alvo;
    }
    return Math.max(ultimo + this._intervaloSync() * 60 * 1000, this._inicioTimers ? this._inicioTimers + 20 * 1000 : 0);
  }

  salvarSync({ conversas, auto, modo, intervaloMin, horario }) {
    if (modo !== undefined) this.config.syncModo = modo === 'horario' ? 'horario' : 'intervalo';
    if (intervaloMin !== undefined) this.config.syncIntervaloMin = Math.max(5, Math.min(24 * 60, Number(intervaloMin) || 15));
    if (horario !== undefined && /^\d{1,2}:\d{2}$/.test(String(horario))) this.config.syncHorario = String(horario).padStart(5, '0');
    if (modo !== undefined || intervaloMin !== undefined || horario !== undefined) this.saveConfig(this.config);
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (auto !== undefined) { this.config.syncAuto = !!auto; this.saveConfig(this.config); }
    this.index.changed();
    return this._syncInfo();
  }

  /** Traz para a unidade os arquivos novos das conversas marcadas. */
  sincronizar() {
    if (this._sync) return this._sync;
    this._sync = (async () => {
      try {
        await this.buscarMudancas().catch((e) => this.log('Could not check for changes:', e.message));
        await this.cicloPastas(true).catch((e) => this.log('Folders:', e.errorMessage || e.message));
        const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
        if (!chats.length) { this.index.meta.sync = this.index.meta.sync || {}; this.index.meta.sync.ultimo = Date.now(); this.index.changed(); return 0; }
        this.log(`Sincronizando ${chats.length} conversa(s)...`);
        this._emit();
        const n = await importarConversas(this.tg, this.index, chats, {
          log: this.log,
          progresso: (pr) => { this._syncProg = pr; this._emit(); },
          cancelado: () => this._parando,
        });
        this.index.meta.sync.ultimo = Date.now();
        this.index.changed();
        this.log(`Sync finished: ${n} new file(s) in the drive (Telegram folder).`);
        return n;
      } catch (e) {
        this.log('Sync failed:', e.errorMessage || e.message);
        throw e;
      } finally { this._sync = null; this._syncProg = null; this._emit(); }
    })();
    return this._sync;
  }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => { if (!this._sync) this.buscarMudancas().catch((e) => this.log('Change check failed:', e.message)); }, 60 * 1000);
    // sincronização automática: a cada X minutos ou todo dia num horário (Sincronizar > agenda)
    this._inicioTimers = Date.now();
    const auto = () => {
      const prox = this._proximaSync();
      if (prox === null || Date.now() < prox || this._sync || !this._syncInfo().marcadas) return;
      this._ultimaAuto = Date.now();
      this.sincronizar().catch(() => {});
    };
    this._tSync = setInterval(auto, 30 * 1000);
    this._tSync1 = setTimeout(auto, 21 * 1000);
    const pastas = () => { if (!this._sync) this.cicloPastas(false).catch((e) => this.log('Folders:', e.errorMessage || e.message)); };
    this._tPastas = setInterval(pastas, 2 * 60 * 1000);
    this._tPastas1 = setTimeout(pastas, 10 * 1000);
  }

  /** Pastas = canais (quando ativado) + reconciliação segura que nunca apaga o índice se o canal foi deletado. */
  cicloPastas(completo) {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return;
      if (this.config.folderChannels) {
        const meta = this.index.meta;
        if (!meta.pastasMigradas) {
          for (const n of this.index.list('/')) if (n.type === 'dir') { const t = this.pastas.topo(n.path); if (t) this.pastas.pendentes.add(t); }
          meta.pastasMigradas = true;
          this.index.changed();
        }
        await this.pastas.processarPendentes();
        await this.pastas.detectar();
        await this.pastas.importar();
      }
      const deviaReconciliar = completo || !this._ultimaReconciliacao || (Date.now() - this._ultimaReconciliacao >= 5 * 60 * 1000);
      if (deviaReconciliar) {
        this._ultimaReconciliacao = Date.now();
        if (this.config.folderChannels) await this.pastas.verificarApagados();
        const chRef = this.config.channel;
        if (chRef && !(await this.tg.canalExiste(chRef))) {
          this.backup.mainHealth = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Main channel was deleted on Telegram!' };
          const cand = this.backup.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
          if (cand) {
            await this.backup.tryAutoPromote(cand, 'Main channel was deleted on Telegram');
          } else {
            if (this.backup.backupHealth.ok) this.backup.failoverActive = true;
            this.log('Main channel deleted on Telegram — preserved local index & Backup failover.');
          }
          this._emit();
          return;
        }
        await reconciliarMensagensPrincipal(this.tg, this.index, this.log, (p) => this.apagarOrfas(p));
        // Verify redundant decryption/index backup copies still exist on Telegram; replenish if any were accidentally deleted.
        const idxIds = Array.isArray(this.config.lastBackupMsgIds) && this.config.lastBackupMsgIds.length
          ? this.config.lastBackupMsgIds
          : (this.config.lastBackupMsgId ? [this.config.lastBackupMsgId] : []);
        if (idxIds.length && typeof this.tg.mensagensExistem === 'function') {
          const alive = await this.tg.mensagensExistem(null, idxIds).catch(() => null);
          if (Array.isArray(alive) && alive.filter(Boolean).length < Math.min(3, Math.max(2, idxIds.length))) {
            this.log('Redundant decryption/index copy missing on Telegram — replenishing backup copies...');
            this.backupNow().catch(() => {});
          }
        }
      }
      this._emit();
    });
  }

  esquecerPasta(chave) {
    const r = this.pastas.esquecer(chave);
    this._emit();
    return this._syncInfo();
  }

  reativarPasta(chave) {
    const e = this.pastas.reativar(chave);
    this.log(`Folder ${e.path} back in the drive (channel "${e.title}").`);
    this.cicloPastas(false).catch(() => {});
    return this._syncInfo();
  }

  /** Apaga do Telegram as mensagens que nenhum arquivo usa mais (só nos canais do TB Drive). */
  async apagarOrfas(partes) { if (this.server && partes && partes.length) await this.server._deleteOrphans(partes); }

  // ---------- Browser UI helpers (Photos & Videos / Files & Folders / Trash / Upload / Download) ----------
  setUploadControl({ paused, limitKBps } = {}) {
    if (paused !== undefined) this.uploadPaused = !!paused;
    if (limitKBps !== undefined) {
      this.uploadLimitKBps = Math.max(0, Math.round(Number(limitKBps) || 0));
      this.config.uploadLimitKBps = this.uploadLimitKBps;
      this.saveConfig(this.config);
    }
    if (this.tg) { this.tg.uploadPaused = this.uploadPaused; this.tg.uploadLimitKBps = this.uploadLimitKBps; }
    for (const acc of this.backup?.accounts || []) {
      if (acc.tg) { acc.tg.uploadPaused = this.uploadPaused; acc.tg.uploadLimitKBps = this.uploadLimitKBps; }
    }
    this._emit();
    return { paused: this.uploadPaused, limitKBps: this.uploadLimitKBps };
  }

  // ---------- Folder PIN Lock ----------
  _lockedMap(create = false) {
    if (!this.index.meta.lockedFolders || typeof this.index.meta.lockedFolders !== 'object') {
      if (!create) return {};
      this.index.meta.lockedFolders = {};
    }
    return this.index.meta.lockedFolders;
  }

  _hashPin(pin, saltBuf) {
    const salt = saltBuf || crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(pin).normalize('NFC'), salt, 32, { N: 16384, r: 8, p: 1 });
    return { salt: salt.toString('base64'), hash: hash.toString('base64') };
  }

  _verifyPin(pin, rec) {
    if (!rec || !rec.salt || !rec.hash) return false;
    try {
      const salt = Buffer.from(rec.salt, 'base64');
      const expected = Buffer.from(rec.hash, 'base64');
      const actual = crypto.scryptSync(String(pin).normalize('NFC'), salt, 32, { N: 16384, r: 8, p: 1 });
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    } catch { return false; }
  }

  /** Returns the locked ancestor folder path if p (or any ancestor) is currently locked, else null. */
  getLockRoot(p) {
    const map = this._lockedMap(false);
    if (!Object.keys(map).length) return null;
    const normP = '/' + String(p || '/').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (normP === '/') return null;
    const parts = normP.split('/').filter(Boolean);
    let acc = '';
    for (const seg of parts) {
      acc += '/' + seg;
      const k = acc.toLowerCase();
      if (map[k] && !this._unlockedFolders.has(k)) return acc;
    }
    return null;
  }

  isPathLocked(p) {
    return !!this.getLockRoot(p);
  }

  hasFolderLock(folderPath) {
    const normP = '/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normP || normP === '/') return false;
    return !!this._lockedMap(false)[normP.toLowerCase()];
  }

  setFolderLock(folderPath, pin) {
    const normP = '/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normP || normP === '/') throw new Error('Cannot lock the Drive root.');
    const node = this.index.get(normP);
    if (!node || node.type !== 'dir') throw new Error('Folder not found.');
    const s = String(pin || '').trim();
    if (s.length < 4) throw new Error('PIN must be at least 4 characters.');
    const { salt, hash } = this._hashPin(s);
    const map = this._lockedMap(true);
    const k = normP.toLowerCase();
    map[k] = { v: 1, salt, hash, at: Date.now() };
    this._unlockedFolders.delete(k);
    this.index.changed();
    if (this.mounter.letter) notifyShellRefresh(this.mounter.letter);
    this._emit();
    this.log(`Folder locked with PIN: ${normP}`);
    return true;
  }

  unlockFolder(folderPath, pin) {
    const lockRoot = this.getLockRoot(folderPath) || ('/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
    const k = lockRoot.toLowerCase();
    const rec = this._lockedMap(false)[k];
    if (!rec) return true;
    if (!this._verifyPin(String(pin || '').trim(), rec)) throw new Error('Incorrect PIN.');
    this._unlockedFolders.add(k);
    if (this.mounter.letter) notifyShellRefresh(this.mounter.letter);
    this._emit();
    this.log(`Folder unlocked for this session: ${lockRoot}`);
    return true;
  }

  lockFolder(folderPath) {
    const normP = '/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    this._unlockedFolders.delete(normP.toLowerCase());
    if (this.mounter.letter) notifyShellRefresh(this.mounter.letter);
    this._emit();
    return true;
  }

  removeFolderLock(folderPath, pin) {
    const normP = '/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const k = normP.toLowerCase();
    const map = this._lockedMap(false);
    const rec = map[k];
    if (!rec) return true;
    if (!this._verifyPin(String(pin || '').trim(), rec)) throw new Error('Incorrect PIN.');
    delete map[k];
    if (!Object.keys(map).length) delete this.index.meta.lockedFolders;
    this._unlockedFolders.delete(k);
    this.index.changed();
    if (this.mounter.letter) notifyShellRefresh(this.mounter.letter);
    this._emit();
    this.log(`Folder PIN lock removed: ${normP}`);
    return true;
  }

  changeFolderPin(folderPath, oldPin, newPin) {
    const normP = '/' + String(folderPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const k = normP.toLowerCase();
    const map = this._lockedMap(false);
    const rec = map[k];
    if (!rec) throw new Error('This folder does not have a PIN lock.');
    if (!this._verifyPin(String(oldPin || '').trim(), rec)) throw new Error('Incorrect old PIN.');
    const s = String(newPin || '').trim();
    if (s.length < 4) throw new Error('New PIN must be at least 4 characters.');
    const { salt, hash } = this._hashPin(s);
    map[k] = { v: 1, salt, hash, at: Date.now() };
    this.index.changed();
    this._emit();
    this.log(`Folder PIN changed: ${normP}`);
    return true;
  }

  _notifyLockedAccess(p) {
    const root = this.getLockRoot(p);
    if (!root || !this.onLockedFolderAccess) return;
    const k = root.toLowerCase();
    const now = Date.now();
    if (now - (this._lockedAccessNotice.get(k) || 0) < 2500) return;
    this._lockedAccessNotice.set(k, now);
    try { this.onLockedFolderAccess(root); } catch {}
  }

  listarItens({ kind, category, search, dir, includeProjectMedia } = {}) {
    const q = String(search || '').trim().toLowerCase();
    const useDir = kind === 'files' && !q && (!category || category === 'all' || category === 'folders') && dir;
    const normDir = useDir ? (dir === '/' ? '/' : dir.replace(/\/+$/, '')) : null;
    if (normDir && this.isPathLocked(normDir)) {
      return [];
    }
    const projectRoots = (kind === 'media' && !includeProjectMedia) ? this._codingProjectRoots() : null;
    const out = [];
    const warmNodes = [];
    for (const n of this.index.nodes.values()) {
      if (n.path === '/') continue;
      if (this.isPathLocked(n.path) && !(normDir && path.posix.dirname(n.path) === normDir && n.type === 'dir')) {
        // Hide contents of locked folders, but still show the locked folder itself in its parent directory
        const lockRoot = this.getLockRoot(n.path);
        if (!lockRoot || lockRoot.toLowerCase() !== n.path.toLowerCase()) continue;
      }
      const name = path.posix.basename(n.path);
      if (q && !name.toLowerCase().includes(q) && !n.path.toLowerCase().includes(q)) continue;
      if (normDir && path.posix.dirname(n.path) !== normDir) continue;
      if (n.type === 'dir') {
        if (kind === 'media') continue;
        if (category && category !== 'all' && category !== 'folders') continue;
        const hasLock = this.hasFolderLock(n.path);
        const locked = hasLock && !this._unlockedFolders.has(n.path.toLowerCase());
        out.push({ path: n.path, name, type: 'dir', size: 0, mtime: n.mtime || 0, ctime: n.ctime || 0, category: 'Folders', encrypted: false, hasLock, locked });
      } else {
        const cat = categoria(n.path, null, n.size || 0);
        if (kind === 'media') {
          if (n.localOnly) continue;
          if (cat !== 'Photos' && cat !== 'Videos') continue;
          if (projectRoots && this._isProjectMedia(n.path, projectRoots)) continue;
          if (category && category !== 'all' && cat !== category) continue;
        } else if (kind === 'files') {
          if (category === 'folders') continue;
          if (category && category !== 'all' && cat !== category) continue;
        }
        const encrypted = !!(n.parts && n.parts.some((pt) => pt.cx));
        out.push({ path: n.path, name, type: 'file', size: n.size || 0, mtime: n.mtime || 0, ctime: n.ctime || 0, category: cat, encrypted, ext: path.posix.extname(n.path).toLowerCase() });
        if (this.tg && this.tg.previas && n.parts && n.parts.length && warmNodes.length < 80) warmNodes.push(n);
      }
    }
    out.sort((a, b) => {
      if (kind === 'files' && a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return (b.mtime || 0) - (a.mtime || 0);
    });
    // Only warm chunks when the optional Preview Cache is explicitly enabled.
    if (this.tg && this.tg.previas && warmNodes.length) {
      try { this.tg.preaquecer(warmNodes); } catch {}
    }
    return out;
  }

  /** Checks rclone's local VFS cache for a completely cached byte range [start, end] so app playback is instant like T:. */
  async findVfsCachedFile(node, start, end) {
    if (this.config.modoEnvio !== 'cache' || !node || !node.size || !this.mounter || !this.mounter.cacheDir) return null;
    const vfsMetaRoot = path.join(this.mounter.cacheDir, 'vfsMeta');
    const vfsRoot = path.join(this.mounter.cacheDir, 'vfs');
    let subs;
    try { subs = await fs.promises.readdir(vfsMetaRoot, { withFileTypes: true }); } catch { return null; }
    const relWin = node.path.replace(/^\/+/, '').replace(/\//g, '\\');
    for (const d of subs) {
      if (!d.isDirectory()) continue;
      const metaPath = path.join(vfsMetaRoot, d.name, relWin);
      const dataPath = path.join(vfsRoot, d.name, relWin);
      try {
        const raw = await fs.promises.readFile(metaPath, 'utf8');
        const meta = JSON.parse(raw);
        if (!meta || Number(meta.Size) !== Number(node.size) || !Array.isArray(meta.Rs)) continue;
        const covered = meta.Rs.some((r) => Number(r.Pos) <= start && (Number(r.Pos) + Number(r.Size)) >= end + 1);
        if (!covered) continue;
        await fs.promises.stat(dataPath);
        return dataPath;
      } catch {}
    }
    return null;
  }

  async getThumb(node) {
    if (!node || node.type !== 'file') return null;
    const cached = await this.thumbs.read(node);
    if (cached) return { buf: cached, mime: 'image/jpeg' };
    const cat = categoria(node.path, null, node.size || 0);
    if (cat !== 'Photos') return null; // video thumbnails are extracted on first render and saved via saveThumb
    if (!node.size || node.size > 30 * 1024 * 1024) return null;
    let rawBuf = null;
    const vfsPath = await this.findVfsCachedFile(node, 0, node.size - 1).catch(() => null);
    if (vfsPath) {
      rawBuf = await fs.promises.readFile(vfsPath).catch(() => null);
    } else if (node.parts && node.parts.length) {
      const chunks = [];
      for (const pt of node.parts) {
        for await (const b of this.backup.readWithFailover(pt, 0, pt.size - 1, null, 4)) chunks.push(b);
      }
      rawBuf = Buffer.concat(chunks);
    }
    if (!rawBuf || !rawBuf.length) return null;
    if (this.resizeThumb) {
      try {
        const jpg = this.resizeThumb(rawBuf);
        if (jpg && jpg.length) {
          await this.thumbs.saveBuffer(node, jpg);
          return { buf: jpg, mime: 'image/jpeg' };
        }
      } catch {}
    }
    const ext = path.posix.extname(node.path).toLowerCase();
    const m = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp' };
    return { buf: rawBuf, mime: m[ext] || 'image/jpeg' };
  }

  async saveThumb(itemPath, dataUrl) {
    const node = this.index.get(itemPath);
    if (!node || node.type !== 'file') return false;
    return this.thumbs.saveDataUrl(node, dataUrl);
  }

  criarPasta(parentPath, name) {
    const clean = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    if (!clean) throw new Error('Enter a valid folder name.');
    const base = parentPath && parentPath !== '/' ? parentPath.replace(/\/+$/, '') : '';
    const full = `${base}/${clean}`;
    const node = this.index.mkdir(full);
    if (this.config.folderChannels) this.pastas.aoCriarPasta(full);
    this._emit();
    return node;
  }

  _moveLockMeta(oldPath, newPath) {
    const map = this.index.meta.lockedFolders;
    if (!map || typeof map !== 'object') return;
    const ok = oldPath.toLowerCase();
    const nk = newPath.toLowerCase();
    const pre = ok + '/';
    for (const k of Object.keys(map)) {
      if (k === ok || k.startsWith(pre)) {
        const destK = nk + k.slice(ok.length);
        map[destK] = map[k];
        delete map[k];
        if (this._unlockedFolders.has(k)) { this._unlockedFolders.delete(k); this._unlockedFolders.add(destK); }
      }
    }
  }

  renomearItem(itemPath, newName) {
    if (this.isPathLocked(itemPath)) throw new Error('Folder is locked. Unlock it first.');
    const clean = String(newName || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    if (!clean) throw new Error('Enter a valid name.');
    const parent = path.posix.dirname(itemPath);
    const dest = (parent === '/' ? '' : parent) + '/' + clean;
    if (dest === itemPath) return true;
    this.index.move(itemPath, dest, false);
    this._moveLockMeta(itemPath, dest);
    if (this.config.folderChannels) this.pastas.aoMover(itemPath, dest, false);
    this._emit();
    return dest;
  }

  moverItem(fromPath, toDir) {
    if (this.isPathLocked(fromPath) || this.isPathLocked(toDir)) throw new Error('Folder is locked. Unlock it first.');
    const name = path.posix.basename(fromPath);
    const base = !toDir || toDir === '/' ? '' : toDir.replace(/\/+$/, '');
    const dest = `${base}/${name}`;
    if (dest === fromPath) return true;
    this.index.move(fromPath, dest, false);
    this._moveLockMeta(fromPath, dest);
    if (this.config.folderChannels) this.pastas.aoMover(fromPath, dest, false);
    this._emit();
    return dest;
  }

  async apagarItem(itemPath) {
    if (this.isPathLocked(itemPath)) throw new Error('Folder is locked. Unlock it first.');
    const manter = this.config.folderChannels ? this.pastas.antesDeApagar(itemPath) : false;
    if (manter) {
      this.index.remove(itemPath);
      this._emit();
      return true;
    }
    this.index.moveToTrash(itemPath);
    this._emit();
    return true;
  }

  /** Permanently deletes an item inside TB Drive without Trash, removing its Telegram messages immediately. */
  async permanentDeleteDrivePath(driveRelativePath) {
    const normPath = '/' + String(driveRelativePath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normPath || normPath === '/') throw new Error('Cannot permanently delete the Drive root.');
    const node = this.index.get(normPath);
    if (!node) throw new Error(`Not found in TB Drive: ${normPath}`);
    if (this.config.folderChannels) {
      const e = this.pastas.entrada(normPath);
      if (e) { delete this.pastas.mapa()[normPath.toLowerCase()]; }
    }
    const removed = this.index.remove(normPath);
    if (removed.length) {
      await this.apagarOrfas(removed).catch(() => {});
      await this.backup.deleteBackupCopies(removed).catch(() => {});
    }
    this.index.saveNow();
    this._emit();
    return true;
  }

  listarLixeira() { return this.index.listTrash(); }

  restaurarDaLixeira(id) {
    const p = this.index.restoreFromTrash(id);
    this._emit();
    return p;
  }

  async esvaziarLixeira(idOrAll) {
    const removed = this.index.purgeTrash(idOrAll || 'all');
    await this.apagarOrfas(removed);
    await this.backup.deleteBackupCopies(removed).catch(() => {});
    this._emit();
    return removed.length;
  }

  async uploadLocalFiles(filePaths, targetDir = '/', { move = false } = {}) {
    if (!this.tg || !this.server) throw new Error('Sign in first.');
    if (this.isPathLocked(targetDir)) throw new Error('Destination folder is locked. Unlock it first.');
    const baseDir = !targetDir || targetDir === '/' ? '' : targetDir.replace(/\/+$/, '');
    const chave = this.config.cifrar !== false && this.tg.chave ? this.tg.chave : null;
    let uploaded = 0, deduped = 0, moved = 0;

    // Expand files & dropped folders recursively into flat upload jobs
    const jobs = [];
    const sourceDirs = [];
    const walkLocal = async (localPath, driveParent) => {
      const st = await fs.promises.stat(localPath).catch(() => null);
      if (!st) return;
      if (st.isDirectory()) {
        sourceDirs.push(localPath);
        const dirName = path.basename(localPath);
        const dirDest = `${driveParent}/${dirName}`;
        this.index.mkdirp(dirDest, true);
        if (this.config.folderChannels) this.pastas.aoCriarPasta(dirDest);
        const entries = await fs.promises.readdir(localPath, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) await walkLocal(path.join(localPath, ent.name), dirDest);
      } else if (st.isFile()) {
        jobs.push({ srcPath: localPath, driveParent, size: st.size });
      }
    };
    for (const p of filePaths || []) await walkLocal(p, baseDir);

    const cachePhotoThumbFromLocal = async (srcPath, node) => {
      if (!this.resizeThumb || !node || node.size > 30 * 1024 * 1024) return;
      if (categoria(node.path, null, node.size || 0) !== 'Photos') return;
      try {
        const raw = await fs.promises.readFile(srcPath);
        const jpg = this.resizeThumb(raw);
        if (jpg && jpg.length) await this.thumbs.saveBuffer(node, jpg);
      } catch {}
    };

    const uploadOne = async ({ srcPath, driveParent, size }) => {
      const name = path.basename(srcPath);
      let dest = `${driveParent}/${name}`;
      if (this.index.get(dest)) {
        const ext = path.posix.extname(dest);
        const b = dest.slice(0, dest.length - ext.length);
        for (let i = 2; ; i++) { const c = `${b} (${i})${ext}`; if (!this.index.get(c)) { dest = c; break; } }
      }
      if (size === 0) {
        this.index.putFile(dest, { size: 0, parts: [] });
        uploaded++;
        if (move) { await fs.promises.rm(srcPath, { force: true }).catch(() => {}); moved++; }
        return;
      }

      // Compute SHA-256 for duplicate detection
      const hash = await new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const rs = fs.createReadStream(srcPath);
        rs.on('data', (d) => h.update(d));
        rs.on('end', () => resolve(h.digest('hex')));
        rs.on('error', reject);
      });
      const dup = this.index.findByHash(hash, !!chave);
      if (dup) {
        this.index.putFile(dest, { size: dup.size, parts: JSON.parse(JSON.stringify(dup.parts)), hash });
        await cachePhotoThumbFromLocal(srcPath, this.index.get(dest));
        deduped++; uploaded++;
        if (move) {
          const savedNode = this.index.get(dest);
          if (savedNode && savedNode.size === size) {
            await fs.promises.rm(srcPath, { force: true }).catch(() => {});
            moved++;
          }
        }
        this.log(`Deduplicated upload (instant link): ${dest}`);
        return;
      }

      const ref = this.config.folderChannels ? await this.pastas.canalPara(dest) : null;
      const t = this.server._track('enviando', name, size);
      const parts = [];
      let sentBefore = 0;
      const nPartes = Math.max(1, Math.ceil(size / PART_SIZE));
      try {
        for (let i = 0; i < nPartes; i++) {
          const start = i * PART_SIZE;
          const end = Math.min(size - 1, start + PART_SIZE - 1);
          const tam = end - start + 1;
          const nomeTg = chave ? `${crypto.randomBytes(8).toString('hex')}.tbd` : (nPartes > 1 ? `${name}.part${String(i + 1).padStart(3, '0')}` : name);
          const envio = this.tg.novoEnvio({ nome: nomeTg, tamanho: tam, ref, cifrar: chave, onProgress: (n) => { t.done = sentBefore + n; this._emit(); } });
          const rs = fs.createReadStream(srcPath, { start, end, highWaterMark: 512 * 1024 });
          for await (const chunk of rs) await envio.escrever(chunk);
          const caption = chave ? '🔒 TB Drive (encrypted file)' : `📁 ${dest}${nPartes > 1 ? ` (part ${i + 1}/${nPartes})` : ''}`;
          const res = await envio.concluir(caption);
          sentBefore += res.size;
          const x = ref ? { msgId: res.msgId, size: res.size, chat: ref, dono: true } : { msgId: res.msgId, size: res.size };
          if (res.cx) x.cx = res.cx;
          parts.push(x);
        }
        this.index.putFile(dest, { size, parts, hash });
        await cachePhotoThumbFromLocal(srcPath, this.index.get(dest));
        this.backup.notifyChange();
        uploaded++;
        if (move) {
          const savedNode = this.index.get(dest);
          if (savedNode && savedNode.size === size) {
            await fs.promises.rm(srcPath, { force: true }).catch(() => {});
            moved++;
          }
        }
        this.log(`${move ? 'Moved (Cut)' : 'Uploaded'} from app: ${dest}`);
      } finally {
        this.server._untrack(t);
      }
    };

    // Keep concurrency at 2 so background uploads/cuts stay smooth without hanging the PC
    const CONCURRENCY = 2;
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (nextIdx < jobs.length) {
        const job = jobs[nextIdx++];
        await uploadOne(job);
      }
    });
    await Promise.all(workers);
    if (move && sourceDirs.length) {
      // Remove empty source directories bottom-up after all files inside are verified moved
      for (const d of sourceDirs.sort((a, b) => b.length - a.length)) {
        await fs.promises.rmdir(d).catch(() => {});
      }
    }
    this._emit();
    return { uploaded, deduped, moved };
  }

  async downloadToLocal(itemPath, destPath) {
    const node = this.index.get(itemPath);
    if (!node || node.type !== 'file') throw new Error('File not found.');
    const t = this.server ? this.server._track('baixando', path.posix.basename(itemPath), node.size || 0) : null;
    const ws = fs.createWriteStream(destPath);
    try {
      for (const pt of node.parts || []) {
        for await (const buf of this.backup.readWithFailover(pt, 0, pt.size - 1)) {
          if (t) { t.done += buf.length; this._emit(); }
          if (!ws.write(buf)) await new Promise((r) => ws.once('drain', r));
        }
      }
      await new Promise((res, rej) => { ws.on('finish', res); ws.on('error', rej); ws.end(); });
      this.log(`Saved to PC: ${destPath}`);
      return destPath;
    } finally {
      if (t && this.server) this.server._untrack(t);
    }
  }

  async switchMainAccount() {
    this._pararTimers();
    this.miniaturas.parar();
    await this.mounter.unmount().catch(() => {});
    if (this.tg) { await this.tg.disconnect().catch(() => {}); }
    this._relinkingMain = true;
    this.config.session = '';
    this.saveConfig(this.config);
    this.user = null;
    this.status = 'desconectado';
    this._emit();
    return true;
  }

  _syncBackupMetaToIndex() {
    if (!this.index) return;
    if (this.index.meta.cifra && !(this.tg && this.tg.chave)) return;
    const prevMeta = this.index.meta.backupAccountsMeta && typeof this.index.meta.backupAccountsMeta === 'object'
      ? this.index.meta.backupAccountsMeta
      : {};
    const removed = prevMeta.removed && typeof prevMeta.removed === 'object' ? { ...prevMeta.removed } : {};
    const accounts = (this.backup ? this.backup.accounts : []).map((a) => {
      const ch = (this.backup._channelForActiveProfile && this.backup._channelForActiveProfile(a)) || a.channel || null;
      return {
        id: a.id,
        session: a.session,
        user: a.user || null,
        channel: ch ? { id: String(ch.id), hash: String(ch.hash), title: ch.title || 'TB Drive Backup' } : null,
        addedAt: a.addedAt || Date.now(),
      };
    });
    const nextMeta = {
      updatedAt: Date.now(),
      removed,
    };
    if (this.tg && this.tg.chave) {
      nextMeta.enc = cifra.cifrarJson(this.tg.chave, { accounts });
    } else {
      nextMeta.accounts = accounts;
    }
    this.index.meta.backupAccountsMeta = nextMeta;
    this.index.changed();
  }

  _restoreBackupsFromIndex() {
    if (!this.index || !this.backup) return { restored: 0, removedCount: 0 };
    const meta = this.index.meta.backupAccountsMeta;
    if (!meta || typeof meta !== 'object') return { restored: 0, removedCount: 0 };
    const removed = meta.removed && typeof meta.removed === 'object' ? meta.removed : {};

    let removedCount = 0;
    if (Array.isArray(this.config.backups) && this.config.backups.length) {
      const kept = [];
      for (const b of this.config.backups) {
        if (!b || !b.id) continue;
        const rTs = Number(removed[b.id]) || 0;
        if (rTs > (Number(b.addedAt) || 0)) { removedCount++; continue; }
        kept.push(b);
      }
      if (removedCount) this.config.backups = kept;
    }

    let list = null;
    if (meta.enc) {
      if (this.tg && this.tg.chave) {
        try {
          const dec = cifra.decifrarJson(this.tg.chave, meta.enc);
          if (dec && Array.isArray(dec.accounts)) list = dec.accounts;
        } catch {}
      }
    } else if (Array.isArray(meta.accounts)) {
      list = meta.accounts;
    }

    let restored = 0;
    if (Array.isArray(list)) {
      if (!Array.isArray(this.config.backups)) this.config.backups = [];
      const mainChId = this.config.channel && this.config.channel.id ? String(this.config.channel.id) : null;
      this._ensureDefaultProfile();
      const activeProf = this.config.profiles.find((p) => p.id === (this.config.activeProfileId || 'default')) || this.config.profiles[0];
      for (const b of list) {
        if (!b || !b.id || !b.session) continue;
        const rTs = Number(removed[b.id]) || 0;
        if (rTs > (Number(b.addedAt) || 0)) continue;
        if (mainChId && b.channel && String(b.channel.id) === mainChId) continue;
        const dup = this.config.backups.some((x) => x && (
          x.id === b.id ||
          (x.channel && b.channel && String(x.channel.id) === String(b.channel.id) && x.user && b.user && String(x.user.id) === String(b.user.id))
        ));
        if (dup) continue;
        const ch = b.channel ? { id: String(b.channel.id), hash: String(b.channel.hash), title: b.channel.title || 'TB Drive Backup' } : null;
        this.config.backups.push({
          id: b.id,
          session: b.session,
          channel: ch,
          user: b.user || null,
          lastIndexMsgId: null,
          lastIndexByProfile: {},
          lastIndexMsgIdsByProfile: {},
          addedAt: b.addedAt || Date.now(),
        });
        if (activeProf && ch) {
          activeProf.backupChannels = activeProf.backupChannels && typeof activeProf.backupChannels === 'object' ? activeProf.backupChannels : {};
          activeProf.backupChannels[b.id] = ch;
          if (!activeProf.backupChannel) activeProf.backupChannel = ch;
        }
        restored++;
      }
    }

    if (restored > 0 || removedCount > 0) {
      this.saveConfig(this.config);
      this.backup._syncAccountsFromConfig();
      this._emit();
    }
    return { restored, removedCount };
  }

  _onBackupsChanged({ removedIds = [], immediateUpload = false } = {}) {
    if (!this.index) return;
    if (Array.isArray(removedIds) && removedIds.length) {
      const prev = this.index.meta.backupAccountsMeta && typeof this.index.meta.backupAccountsMeta === 'object'
        ? this.index.meta.backupAccountsMeta
        : {};
      const rem = prev.removed && typeof prev.removed === 'object' ? { ...prev.removed } : {};
      const now = Date.now();
      for (const id of removedIds) { if (id) rem[id] = now; }
      this.index.meta.backupAccountsMeta = { ...prev, removed: rem };
    }
    this._syncBackupMetaToIndex();
    this.index.saveNow();
    if (immediateUpload && this.tg && this.tg.peer) {
      this.backupNow().catch(() => {});
    }
  }

  setTheme(theme) {
    this.config.theme = theme === 'light' ? 'light' : 'dark';
    this.saveConfig(this.config);
    this._emit();
    return this.config.theme;
  }

  // ---------- Channel Recovery (Main <-> Backup) & Multi-Channel Profiles ----------
  _ensureDefaultProfile() {
    if (!Array.isArray(this.config.profiles) || !this.config.profiles.length) {
      this.config.profiles = [{
        id: 'default',
        name: (this.config.channel && this.config.channel.title) || 'TB Drive',
        channel: this.config.channel || null,
        indexFile: 'indice.json',
        baseFile: 'indice-base.json',
        lastBackupMsgId: this.config.lastBackupMsgId || null,
        backupChannel: this.config.backupChannel || null,
        backupChannels: {},
        backupLastIndexMsgId: this.config.backupLastIndexMsgId || null,
      }];
      this.config.activeProfileId = 'default';
    }
  }

  _saveActiveProfileMeta() {
    this._ensureDefaultProfile();
    const p = this.config.profiles.find((x) => x.id === (this.config.activeProfileId || 'default'));
    if (!p) return;
    p.channel = this.config.channel;
    p.lastBackupMsgId = this.config.lastBackupMsgId || null;
    p.lastBackupMsgIds = Array.isArray(this.config.lastBackupMsgIds) ? this.config.lastBackupMsgIds : (p.lastBackupMsgId ? [p.lastBackupMsgId] : []);
    p.backupChannels = p.backupChannels && typeof p.backupChannels === 'object' ? p.backupChannels : {};
    const firstBackup = Object.values(p.backupChannels).find((c) => c && c.id && c.hash) || p.backupChannel || null;
    if (firstBackup) p.backupChannel = firstBackup;
    p.backupLastIndexMsgId = this.config.backupLastIndexMsgId || p.backupLastIndexMsgId || null;
  }

  _backupChannelTitle(prof) {
    const base = (prof && (prof.name || (prof.channel && prof.channel.title))) || 'TB Drive';
    return `${base} Backup`;
  }

  /** Auto-pair every drive profile with its own backup channel on each connected backup account. */
  async _ensureProfileBackupChannels(prof) {
    if (!prof || !this.backup) return;
    prof.backupChannels = prof.backupChannels && typeof prof.backupChannels === 'object' ? prof.backupChannels : {};
    const connected = (this.backup.accounts || []).filter((a) => a && a.tg && a.status !== 'disconnected' && a.health && !a.health.fatal);
    const firstAccId = this.backup.accounts && this.backup.accounts[0] ? this.backup.accounts[0].id : null;
    const globalUsedIds = new Set();
    if (this.config.channel && this.config.channel.id) globalUsedIds.add(String(this.config.channel.id));
    for (const op of this.config.profiles || []) {
      if (op && op.channel && op.channel.id) globalUsedIds.add(String(op.channel.id));
      if (op && op.backupChannels) {
        for (const c of Object.values(op.backupChannels)) {
          if (c && c.id) globalUsedIds.add(String(c.id));
        }
      }
    }
    let changed = false;
    for (const acc of connected) {
      const existing = prof.backupChannels[acc.id];
      if (existing && existing.id && existing.hash) continue;
      // Migrate the legacy single pairing to the first backup account.
      if (prof.backupChannel && prof.backupChannel.id && prof.backupChannel.hash && acc.id === firstAccId) {
        prof.backupChannels[acc.id] = { ...prof.backupChannel };
        changed = true;
        continue;
      }
      const skipIds = new Set(globalUsedIds);
      for (const c of Object.values(prof.backupChannels)) {
        if (c && c.id) skipIds.add(String(c.id));
      }
      let ch = null;
      if (prof.id === 'default' && acc.channel && acc.channel.id && acc.channel.hash && !skipIds.has(String(acc.channel.id))) {
        // The account's default "TB Drive Backup" channel belongs to the default drive profile.
        ch = { ...acc.channel };
      } else {
        const title = this._backupChannelTitle(prof);
        try {
          let r = await acc.tg.ensureChannel(null, title, [...skipIds], { isBackup: true });
          if (r && r.id && skipIds.has(String(r.id))) {
            r = await acc.tg.createNamedChannel(title, { isBackup: true });
          }
          ch = { id: String(r.id), hash: String(r.hash), title: r.title || title };
        } catch (e) {
          this.log(`Could not pair backup channel for "${prof.name}":`, e.errorMessage || e.message || String(e));
        }
      }
      if (ch) {
        prof.backupChannels[acc.id] = ch;
        globalUsedIds.add(String(ch.id));
        if (!prof.backupChannel) prof.backupChannel = ch;
        changed = true;
      }
    }
    const first = prof.backupChannel && prof.backupChannel.id ? prof.backupChannel : (Object.values(prof.backupChannels).find((c) => c && c.id) || null);
    prof.backupChannel = first || null;
    if (changed && prof.id === (this.config.activeProfileId || 'default')) {
      this._syncBackupMetaToIndex();
    }
    this.saveConfig(this.config);
  }

  async _ensureAllProfileBackupChannels() {
    this._ensureDefaultProfile();
    const profiles = this.config.profiles || [];
    for (const p of profiles) {
      p.backupChannels = p.backupChannels && typeof p.backupChannels === 'object' ? p.backupChannels : {};
    }
    for (const p of profiles) await this._ensureProfileBackupChannels(p);
    if (this.backup) this.backup.applyActiveProfileChannels();
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
  }

  async _ensureActiveProfileBackups() {
    if (!this.backup) return;
    this._ensureDefaultProfile();
    const profiles = this.config.profiles || [];
    const active = profiles.find((p) => p.id === (this.config.activeProfileId || 'default')) || profiles[0];
    if (!active) return;
    await this._ensureProfileBackupChannels(active);
    this.backup.applyActiveProfileChannels();
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
  }

  async promoteBackupById(backupId) {
    const cand = this.backup && this.backup.accounts.find((a) => a.id === backupId);
    if (!cand) throw new Error('Backup account not found.');
    if (!cand.tg || !cand.tg.peer || cand.status !== 'connected' || !cand.health?.ok) {
      throw new Error('This Backup Telegram is not healthy or still connecting.');
    }
    if (this.backup._promoting) return false;
    this.backup._promoting = true;
    try {
      return await this.promoteBackupToMain(cand, 'Switched manually', { isAutoFailover: false });
    } finally {
      this.backup._promoting = false;
    }
  }

  async promoteBackupToMain(cand, reason, { isAutoFailover = true } = {}) {
    if (!cand || !cand.tg || !cand.tg.peer) return false;
    cand._stop = true;
    if (cand._wake) { const w = cand._wake; cand._wake = null; w(); }

    this._ensureDefaultProfile();
    const oldTg = this.tg;
    const oldSession = this.config.session || '';
    const oldChannel = this.config.channel ? { ...this.config.channel } : null;
    const oldUser = this.user ? { ...this.user } : null;
    const oldMainHealth = this.backup.mainHealth ? { ...this.backup.mainHealth } : {};
    const oldChannelDeleted = !!oldMainHealth.channelDeleted;
    const candActiveCh = this.backup._channelForActiveProfile(cand) || cand.channel;

    // Remove candidate from backup accounts list first
    this.backup.accounts = this.backup.accounts.filter((a) => a.id !== cand.id);

    let demotedAccId = null;
    if (oldSession) {
      if (isAutoFailover) {
        // Keep the failed previous Main visible on the Backup/other side in red so the user can inspect, re-link, or dismiss it
        this.backup.demotedMain = {
          id: '__demoted_main__',
          session: oldSession,
          channel: oldChannel,
          user: oldUser,
          health: {
            status: 'error',
            ok: false,
            fatal: true,
            channelDeleted: oldChannelDeleted,
            reason: reason || oldMainHealth.reason || 'Main Telegram failed',
          },
          demotedAt: Date.now(),
        };
        this.config.demotedMain = { ...this.backup.demotedMain };
      } else {
        // 1-click manual swap: move healthy previous Main to the Backup side as a connected Backup account
        demotedAccId = 'b_main_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex');
        const oldChHealthy = oldChannel && !oldChannelDeleted;
        const demotedAcc = {
          id: demotedAccId,
          session: oldSession,
          channel: oldChannel,
          user: oldUser,
          lastIndexMsgId: this.config.lastBackupMsgId || null,
          lastIndexByProfile: {},
          lastIndexMsgIdsByProfile: {},
          addedAt: Date.now(),
          tg: oldTg || null,
          status: oldTg && oldChHealthy ? 'connected' : 'error',
          health: oldTg && oldChHealthy
            ? { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }
            : { status: 'error', ok: false, fatal: true, channelDeleted: oldChannelDeleted, reason: oldMainHealth.reason || 'Needs re-link' },
          progress: { total: 0, done: 0, current: null, active: false },
          _running: false,
          _stop: false,
          _wake: null,
          _lastIndexRev: -1,
          _lastIndexProfile: null,
        };
        if (demotedAcc.tg && oldChannel) {
          try { demotedAcc.tg.peer = demotedAcc.tg._peerDe({ type: 'channel', id: oldChannel.id, hash: oldChannel.hash }); } catch {}
        }
        this.backup.accounts.unshift(demotedAcc);
      }
    }

    // Give the promoted client Previas disk cache if configured
    const lim = this._limitePrevias();
    if (lim > 0 && !cand.tg.previas) {
      const { Previas } = require('./previas');
      cand.tg.previas = new Previas(path.join(this._pastaCache(), 'previas'), lim * 1024 * 1024);
    }
    cand.tg.log = this.log;
    cand.tg.streamCache = this.streamCache;
    cand.tg.uploadPaused = !!this.uploadPaused;
    cand.tg.uploadLimitKBps = this.uploadLimitKBps || 0;

    this.tg = cand.tg;
    this.user = cand.user || this.user;
    this.config.session = cand.session;
    this.config.channel = { ...candActiveCh };
    this.config.lastBackupMsgId = cand.lastIndexMsgId || null;
    this.tg.peer = this.tg._peerDe({ type: 'channel', id: candActiveCh.id, hash: candActiveCh.hash });
    if (this.server) this.server.storage = this.tg;

    // Remap file parts in index & trash: save previous Main's copies if swapping healthy Main, then promote candidate's copies
    const remapParts = (parts) => {
      for (const pt of parts || []) {
        if (demotedAccId && oldChannel && !oldChannelDeleted && !pt.needsMainRestore && !pt.chat && pt.msgId) {
          this.backup._setCopyForAccount(pt, demotedAccId, {
            msgId: pt.msgId,
            size: pt.size,
            chat: { type: 'channel', id: String(oldChannel.id), hash: String(oldChannel.hash) },
          });
        }
        const bCopy = this.backup._getCopyForAccount(pt, cand.id);
        if (bCopy && bCopy.msgId) {
          pt.msgId = bCopy.msgId;
          delete pt.chat;
          delete pt.dono;
          delete pt.needsMainRestore;
          if (pt.backups) delete pt.backups[cand.id];
          const remKeys = pt.backups ? Object.keys(pt.backups) : [];
          if (remKeys.length) pt.backup = pt.backups[remKeys[0]];
          else delete pt.backup;
        } else {
          const hasOther = this.backup.accounts.some((a) => this.backup._hasCopyForAccount(pt, a.id));
          if (hasOther) pt.needsMainRestore = true;
        }
      }
    };
    for (const n of this.index.nodes.values()) {
      if (n.type === 'file') remapParts(n.parts);
    }
    if (Array.isArray(this.index.meta.trash)) {
      for (const t of this.index.meta.trash) remapParts(t.parts);
    }

    this._ensureDefaultProfile();
    const activeProf = this.config.profiles.find((p) => p.id === (this.config.activeProfileId || 'default'));
    for (const p of this.config.profiles || []) {
      p.backupChannels = p.backupChannels && typeof p.backupChannels === 'object' ? p.backupChannels : {};
      const candProfCh = p.backupChannels[cand.id] || (p === activeProf ? candActiveCh : null);
      if (demotedAccId && p.channel && p.channel.id && (!oldChannelDeleted || p !== activeProf)) {
        p.backupChannels[demotedAccId] = { ...p.channel };
      }
      if (candProfCh && candProfCh.id) {
        p.channel = { ...candProfCh };
        if (p === activeProf) p.name = p.channel.title || p.name;
      }
      delete p.backupChannels[cand.id];
      const firstB = Object.values(p.backupChannels).find((c) => c && c.id && c.hash) || null;
      p.backupChannel = firstB;
    }

    this._saveActiveProfileMeta();
    this._carregarChave();
    this.backup._persistAccountsToConfig();
    this._syncBackupMetaToIndex();
    this.index.changed();
    this.index.saveNow();
    this.saveConfig(this.config);

    if (isAutoFailover && oldTg && oldTg !== this.tg) {
      await oldTg.disconnect().catch(() => {});
    }

    this.backup.failoverActive = false;
    this.backup.mainHealth = {
      status: 'healthy',
      ok: true,
      fatal: false,
      channelDeleted: false,
      reason: isAutoFailover ? 'Connected & healthy (Promoted from Backup)' : 'Connected & healthy (Switched from Backup)',
    };
    this.backup.promotedNotice = isAutoFailover
      ? `Auto-promoted "${cand.user?.name || 'Backup'} · ${candActiveCh?.title}" to Main Telegram (${reason || 'Main channel unavailable'}). Previous Main moved to the Backup side (Problem).`
      : `Switched Main Telegram to "${cand.user?.name || 'Backup'} · ${candActiveCh?.title}". Previous Main moved to the Backup side.`;
    this.log(isAutoFailover
      ? `Auto-promoted Backup (${cand.user?.name || ''} · ${candActiveCh?.title}) to Main Telegram.`
      : `Switched Main Telegram to (${cand.user?.name || ''} · ${candActiveCh?.title}).`);

    if (this.status !== 'montado') this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this.backup.applyActiveProfileChannels();
    this.backup.startWorker();
    this.backup.startHealthMonitor();
    this.backupNow().catch(() => {});
    this._emit();
    return true;
  }

  async recoverMainChannel() {
    if (!this.tg) throw new Error('Sign in to Main Telegram account first.');
    const ch = await this.tg.createNamedChannel((this.config.channel && this.config.channel.title) || 'TB Drive');
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title };
    delete this.config.lastBackupMsgId;
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file') continue;
      for (const pt of n.parts || []) {
        const hasBackup = this.backup.accounts.some((a) => this.backup._hasCopyForAccount(pt, a.id)) || (pt.backup && pt.backup.msgId);
        if (hasBackup) pt.needsMainRestore = true;
      }
    }
    this._saveActiveProfileMeta();
    this.index.changed();
    this.saveConfig(this.config);
    this.backup.mainHealth = { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Channel recreated — restoring files from Backup...' };
    this.backup.startWorker();
    this.backup.notifyChange();
    this.log(`Main channel recreated (${ch.title}). Restoring files gently from Backup...`);
    this._emit();
    return true;
  }

  async recoverBackupChannel(backupId) {
    const r = await this.backup.recoverBackupChannel(backupId);
    this._saveActiveProfileMeta();
    this.saveConfig(this.config);
    return r;
  }

  async createDriveProfile(channelName) {
    if (!this.tg) throw new Error('Sign in first.');
    const title = String(channelName || '').trim();
    if (!title) throw new Error('Enter a channel / drive name.');
    this._ensureDefaultProfile();
    this.index.saveNow();
    this._saveActiveProfileMeta();

    const ch = await this.tg.createNamedChannel(title);
    const id = 'p_' + Date.now();
    const prof = {
      id,
      name: ch.title,
      channel: { id: String(ch.id), hash: String(ch.hash), title: ch.title },
      indexFile: `indice-${id}.json`,
      baseFile: `indice-base-${id}.json`,
      lastBackupMsgId: null,
      backupChannel: null,
      backupChannels: {},
      backupLastIndexMsgId: null,
    };
    this.config.profiles.push(prof);
    await this._activateProfile(prof, true);
    this.log(`Created & switched to new Drive channel: ${ch.title}`);
    return prof;
  }

  async switchDriveProfile(profileId) {
    this._ensureDefaultProfile();
    const prof = this.config.profiles.find((x) => x.id === profileId);
    if (!prof) throw new Error('Drive profile not found.');
    if (prof.id === this.config.activeProfileId) return prof;
    this.index.saveNow();
    this._saveActiveProfileMeta();
    await this._activateProfile(prof, false);
    this.log(`Switched active Drive to: ${prof.name}`);
    return prof;
  }

  async deleteDriveProfile(profileId) {
    this._ensureDefaultProfile();
    const idx = this.config.profiles.findIndex((x) => x.id === profileId);
    if (idx < 0) throw new Error('Drive profile not found.');
    const prof = this.config.profiles[idx];
    this._saveActiveProfileMeta();
    const isActive = prof.id === (this.config.activeProfileId || 'default');
    if (isActive) {
      try { this.index.saveNow(); } catch {}
    }
    // Remember the deleted channel so auto-discovery does not bring its profile back on next login.
    if (prof.channel && prof.channel.id) {
      if (!Array.isArray(this.config.deletedDriveChannels)) this.config.deletedDriveChannels = [];
      const cid = String(prof.channel.id);
      if (!this.config.deletedDriveChannels.includes(cid)) this.config.deletedDriveChannels.push(cid);
    }
    this.config.profiles.splice(idx, 1);
    for (const f of [prof.indexFile, prof.baseFile]) {
      if (!f) continue;
      try { fs.rmSync(path.join(this.dataDir, path.basename(f)), { force: true }); } catch {}
    }
    if (!isActive) {
      this.log(`Deleted drive profile: ${prof.name}.`);
      this.saveConfig(this.config);
      this._emit();
      return true;
    }

    this.backup.stopWorker();
    const next = this.config.profiles[0] || null;
    if (next) {
      this.log(`Deleted drive profile: ${prof.name}. Switching to ${next.name}.`);
      await this._activateProfile(next, false);
      return true;
    }

    // Last profile deleted: create a fresh default drive channel so the app remains usable.
    const wasMounted = !!this.mounter.letter;
    if (wasMounted) await this.unmount().catch(() => {});
    const ch = this.tg ? await this.tg.createNamedChannel('TB Drive') : null;
    const def = {
      id: 'default',
      name: (ch && ch.title) || 'TB Drive',
      channel: ch ? { id: String(ch.id), hash: String(ch.hash), title: ch.title || 'TB Drive' } : this.config.channel,
      indexFile: 'indice.json',
      baseFile: 'indice-base.json',
      lastBackupMsgId: null,
      backupChannel: null,
      backupChannels: {},
      backupLastIndexMsgId: null,
    };
    this.config.profiles = [def];
    this.config.activeProfileId = 'default';
    this.log(`Deleted drive profile: ${prof.name}. Created a fresh TB Drive channel.`);
    await this._activateProfile(def, true);
    return true;
  }

  async _discoverDriveProfiles() {
    if (!this.tg) return;
    const channels = await this.tg.listDriveChannels();
    this._ensureDefaultProfile();
    const hidden = new Set((this.config.deletedDriveChannels || []).map(String));
    for (const ch of channels) {
      if (hidden.has(String(ch.id))) continue;
      if (this.config.profiles.some((p) => p.channel && String(p.channel.id) === String(ch.id))) continue;
      const id = 'p_' + ch.id;
      this.config.profiles.push({
        id,
        name: ch.title,
        channel: ch,
        indexFile: `indice-${id}.json`,
        baseFile: `indice-base-${id}.json`,
        lastBackupMsgId: null,
        backupChannel: null,
        backupChannels: {},
        backupLastIndexMsgId: null,
      });
    }
  }

  async clearLocalCache() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar().catch(() => {});
    if (this.streamCache) await this.streamCache.clear().catch(() => {});
    await fs.promises.rm(path.join(this._pastaCache(), 'stream-cache'), { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(path.join(this._pastaCache(), 'previas'), { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(path.join(this.dataDir, 'local-ignored'), { recursive: true, force: true }).catch(() => {});
    if (this.thumbs) await this.thumbs.clear();
    await this._limparDisco(false);
    this.log('Local preview & disk cache cleared to free space (login & files kept safe).');
    this._emit();
    return true;
  }

  /** Pre-fetches only head + tail (MOOV index) into RAM and, when enabled, the disk stream cache. */
  prefetchNode(node) {
    if (!node || node.type !== 'file' || !node.size || !node.parts || !node.parts.length || !this.tg) return;
    if (node.parts.some((pt) => pt.cx) && !this.tg.chave) return;
    const key = node.path.toLowerCase();
    if (this._prefetching.has(key) || this._prefetching.size >= 2) return;
    this._prefetching.add(key);
    (async () => {
      const CHUNK = 1024 * 1024;
      const firstPt = node.parts[0];
      const inMemory = (part, offset) => this.tg._memChunks && this.tg._memChunks.has(`${this.tg._chavePrev(part)}@${offset}`);
      const cachedOnDisk = async (part, offset) => this.streamCache && this.streamCache.has(this.tg._chavePrev(part), offset);
      if (firstPt && firstPt.size > 0 && !inMemory(firstPt, 0) && !(await cachedOnDisk(firstPt, 0))) {
        for await (const _b of this.backup.readWithFailover(firstPt, 0, Math.min(firstPt.size - 1, CHUNK - 1), null, 2)) { break; }
      }
      const lastPt = node.parts[node.parts.length - 1];
      if (lastPt && lastPt.size > CHUNK) {
        const lastOff = Math.floor((lastPt.size - 1) / CHUNK) * CHUNK;
        if (lastOff > 0 && !inMemory(lastPt, lastOff) && !(await cachedOnDisk(lastPt, lastOff))) {
          for await (const _b of this.backup.readWithFailover(lastPt, lastOff, lastPt.size - 1, null, 2)) { break; }
        }
      }
    })().catch(() => {}).finally(() => { this._prefetching.delete(key); });
  }
  async _activateProfile(prof, fresh) {
    this._switchingProfile = true;
    try {
      this.backup.stopWorker();
      await this.backup.waitWorkersIdle(1500);
      const wasMounted = !!this.mounter.letter;
      const oldLetter = this.mounter.letter || this.config.letter;
      if (wasMounted) await this.unmount();

      this.config.activeProfileId = prof.id;
      this.config.channel = prof.channel;
      this.config.lastBackupMsgId = prof.lastBackupMsgId || null;
      this.config.lastBackupMsgIds = Array.isArray(prof.lastBackupMsgIds) ? prof.lastBackupMsgIds : (prof.lastBackupMsgId ? [prof.lastBackupMsgId] : []);
      prof.backupChannels = prof.backupChannels && typeof prof.backupChannels === 'object' ? prof.backupChannels : {};
      const firstBackup = Object.values(prof.backupChannels).find((c) => c && c.id && c.hash) || prof.backupChannel || null;
      if (firstBackup) {
        this.config.backupChannel = firstBackup;
        this.config.backupLastIndexMsgId = prof.backupLastIndexMsgId || null;
      } else {
        delete this.config.backupChannel;
        delete this.config.backupLastIndexMsgId;
      }
      this.saveConfig(this.config);

      if (this.tg && prof.channel) {
        this.tg.peer = this.tg._peerDe({ type: 'channel', id: prof.channel.id, hash: prof.channel.hash });
      }
      const nextIdx = new IndexStore(path.join(this.dataDir, prof.indexFile || 'indice.json'));
      nextIdx.onChange = () => { this._scheduleBackup(); this._emit(); if (this.backup) this.backup.notifyChange(); };
      this.index = nextIdx;
      if (this.server) this.server.index = nextIdx;
      if (this.miniaturas) this.miniaturas.index = nextIdx;

      this._lockedRemoteIndex = null;
      await this._loadIndex(fresh);
      this._carregarChave();
      this._saveActiveProfileMeta();
      await this._ensureActiveProfileBackups().catch((e) => this.log('Backup pairing failed:', e.errorMessage || e.message || String(e)));
      if (this.backup && this.backup.accounts.length && !this.index.meta.backupAccountsMeta) {
        this._syncBackupMetaToIndex();
        this.index.saveNow();
      }
      this.saveConfig(this.config);
      if (this.backup && this.backup.status === 'connected') this.backup.startWorker();
      if (wasMounted || this.config.autoMount !== false) await this.mount(oldLetter);
      this._emit();
    } finally {
      this._switchingProfile = false;
    }
  }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca); clearInterval(this._tSync); clearTimeout(this._tSync1); clearInterval(this._tPastas); clearTimeout(this._tPastas1);
  }

  async _startServer() {
    if (this.server) return;
    this.token = crypto.randomBytes(24).toString('hex');
    const pa = this.pastas;
    this.server = new DriveServer({
      index: this.index, storage: this.tg, token: this.token, log: this.log, onActivity: () => this._emit(),
      ganchos: {
        chaveCifra: () => (this.config.cifrar !== false && this.tg && this.tg.chave) || null,
        podeAbrirCifrado: () => !!(this.tg && this.tg.chave),
        readRange: (part, s, e, signal, initialParallel) => this.backup.readWithFailover(part, s, e, signal, initialParallel),
        findVfsCachedFile: (node, s, e) => this.findVfsCachedFile(node, s, e),
        getThumb: (node) => this.getThumb(node),
        moverParaLixeira: (p) => this.index.moveToTrash(p),
        canalPara: (p) => (this.config.folderChannels ? pa.canalPara(p) : null),
        aoCriarPasta: (p) => { if (this.config.folderChannels) pa.aoCriarPasta(p); },
        aoEnviarArquivo: (p) => {
          this.backup.notifyChange();
          const nd = this.index.get(p);
          if (nd) this.prefetchNode(nd);
        },
        aoAbrirArquivo: (node) => this.prefetchNode(node),
        aoMover: (a, b, c) => { if (this.config.folderChannels) pa.aoMover(a, b, c); },
        antesDeApagar: (p) => (this.config.folderChannels ? pa.antesDeApagar(p) : false),
        // Background preloading only runs when the user explicitly enabled Preview Cache or Preload Thumbnails.
        // Default folders open fast without flooding Telegram reads or scanning files on every PROPFIND.
        aoListar: (arqs) => {
          if (this.config.miniaturas === true) this.miniaturas.priorizar(arqs);
          if (this.tg && this.tg.previas) this.tg.preaquecer(arqs);
        },
        isLocked: (p) => this.isPathLocked(p),
        onLockedAccess: (p) => this._notifyLockedAccess(p),
        getTrashItem: (id) => (this.index.meta.trash || []).find((x) => x.id === id) || null,
      },
    });
    try {
      await this.server.listen(this.config.webdavPort || PREFERRED_WEBDAV_PORT);
    } catch {
      await this.server.listen(0);
    }
    this.log('Local server ready on port', this.server.port);
  }

  async mount(letter) {
    if (!this.server) throw new Error('Sign in to Telegram first.');
    if (this.mounter.letter) return this.state();
    if (letter) { this.config.letter = letter; this.saveConfig(this.config); }
    else {
      // automático: usa a letra salva (padrão T) ou a primeira livre a partir do fim
      const livres = await freeLetters();
      const pref = this.config.letter || 'T';
      if (!livres.includes(pref) && livres.length) { this.config.letter = livres.includes('T') ? 'T' : livres[livres.length - 1]; this.saveConfig(this.config); }
    }
    const r = await this.mounter.mount({ letter: this.config.letter || 'T', port: this.server.port, token: this.token, label: 'TB Drive', cacheSizeGB: this.config.cacheSizeGB || DEFAULT_CACHE_GB, comCache: this.config.modoEnvio === 'cache' });
    this.status = 'montado';
    if (r.mode === 'rclone' && this.config.miniaturas === true) this.miniaturas.iniciar();
    if (this.config.miniaturas === true) this._warmMediaPreviews();
    this._limparDisco(r.mode === 'rclone' && this.config.modoEnvio === 'cache');
    this.log(`Drive ${r.letter}: mounted (${r.mode === 'rclone' ? 'full mode' : 'native mode'}).`);
    this._emit();
    return this.state();
  }

  /** Libera espaço: caches antigos do rclone e arquivos temporários de versões anteriores. */
  async _limparDisco(emUso) {
    try {
      // no modo com cache, a pasta da montagem atual é a mais nova: mantém só ela
      let manter = null;
      if (emUso) {
        const d = path.join(this.mounter.cacheDir, 'vfs');
        const ps = await fs.promises.readdir(d).catch(() => []);
        let maior = 0;
        for (const p of ps) { const st = await fs.promises.stat(path.join(d, p)).catch(() => null); if (st && st.mtimeMs > maior) { maior = st.mtimeMs; manter = p; } }
      }
      const dirs = new Set([path.join(this.mounter.cacheDir), path.join(this.dataDir, 'cache')]);
      let total = { apagados: 0, bytes: 0, mantidas: 0 };
      for (const d of dirs) { const r = await limparCacheAntigo(d, manter); total.apagados += r.apagados; total.bytes += r.bytes; total.mantidas += r.mantidas; }
      if (total.apagados) this.log(`Disk space freed: ${(total.bytes / 1073741824).toFixed(1)} GB of old cache deleted.`);
      if (total.mantidas) this.log(`${total.mantidas} old cache folder(s) have unfinished uploads; kept on disk.`);
      await fs.promises.rm(path.join(this.dataDir, 'temp'), { recursive: true, force: true }).catch(() => {});
      await fs.promises.rm(path.join(this.dataDir, 'local-ignored'), { recursive: true, force: true }).catch(() => {});
      if (this._limitePrevias() <= 0) await fs.promises.rm(path.join(this._pastaCache(), 'previas'), { recursive: true, force: true }).catch(() => {});
    } catch (e) { this.log('Could not clean the old cache:', e.message); }
  }

  async unmount() {
    this.miniaturas.parar();
    if (this._unlockedFolders && this._unlockedFolders.size) this._unlockedFolders.clear();
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = 'conectado';
    this.log('Drive unmounted.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar();
    await fs.promises.rm(path.join(this._pastaCache(), 'previas'), { recursive: true, force: true }).catch(() => {});
    this.log('Read cache cleared.');
    this._emit();
  }

  _warmMediaPreviews() {
    if (!this.tg || !this.tg.previas) return;
    try {
      const media = [];
      for (const n of this.index.nodes.values()) {
        if (n.type !== 'file' || !n.size || !n.parts || !n.parts.length) continue;
        if (this.isPathLocked(n.path)) continue;
        if (/\.(mp4|mov|m4v|3gp|mkv|webm|avi|wmv|jpe?g|png|webp)$/i.test(n.path)) media.push(n);
      }
      media.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      if (media.length) {
        this.tg.preaquecer(media.slice(0, 500));
        this._warmPhotoThumbs(media.slice(0, 300)).catch(() => {});
      }
    } catch {}
  }

  async _warmPhotoThumbs(mediaList) {
    if (this._warmingPhotoThumbs) return;
    this._warmingPhotoThumbs = true;
    try {
      const photos = mediaList.filter((n) => /\.(jpe?g|png|webp|gif|bmp)$/i.test(n.path));
      let idx = 0;
      const worker = async () => {
        while (idx < photos.length && this.config.miniaturas === true) {
          const n = photos[idx++];
          if (!n || this.isPathLocked(n.path)) continue;
          try {
            const exists = await this.thumbs.read(n);
            if (!exists) await this.getThumb(n);
          } catch {}
        }
      };
      await Promise.all([worker(), worker()]);
    } finally {
      this._warmingPhotoThumbs = false;
    }
  }

  /** Liga/desliga o pré-carregamento de ícones e miniaturas. */
  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    else {
      if (this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
      this._warmMediaPreviews();
    }
    this._emit();
  }

  setCacheSize(gb) {
    const next = Math.max(1, Math.min(500, Number(gb) || DEFAULT_CACHE_GB));
    const changed = (this.config.cacheSizeGB || DEFAULT_CACHE_GB) !== next;
    this.config.cacheSizeGB = next;
    this.saveConfig(this.config);
    this._emit();
    return changed;
  }

  /**
   * Opções de cache/envio. Devolve true se a unidade precisa ser remontada para valer.
   * modoEnvio: 'direto' (padrão, tudo vai direto para o Telegram, sem cache local) | 'cache' (opcional).
   */
  setOpcoesCache({ modoEnvio, cachePreviasMB, pastaCache, cacheSizeChanged }) {
    let remontar = false;
    const modoAnterior = this.config.modoEnvio === 'cache' ? 'cache' : 'direto';
    let pastaAlterada = false;
    if (modoEnvio !== undefined) {
      const m = modoEnvio === 'cache' ? 'cache' : 'direto';
      if ((this.config.modoEnvio === 'cache' ? 'cache' : 'direto') !== m) remontar = true;
      this.config.modoEnvio = m;
    }
    if (cacheSizeChanged && this.config.modoEnvio === 'cache') remontar = true;
    if (pastaCache !== undefined) {
      const nova = pastaCache ? String(pastaCache) : '';
      if ((this.config.pastaCache || '') !== nova) {
        pastaAlterada = true;
        if (nova) fs.mkdirSync(nova, { recursive: true });
        this.config.pastaCache = nova || undefined;
        this.mounter.cacheDir = path.join(this._pastaCache(), 'cache');
        if (this.tg && this.tg.previas) { this.tg.previas.limpar().catch(() => {}); }
        remontar = remontar || this.config.modoEnvio === 'cache';
        this._trocarPrevias = true;
      }
    }
    const modoAtual = this.config.modoEnvio === 'cache' ? 'cache' : 'direto';
    if (modoAtual === 'cache' && (modoAnterior !== 'cache' || pastaAlterada)) {
      this.streamCache = new StreamCache(path.join(this._pastaCache(), 'stream-cache'));
    } else if (modoAtual !== 'cache' && modoAnterior === 'cache') {
      this.streamCache = null;
    }
    if (this.tg) this.tg.streamCache = this.streamCache;
    for (const acc of this.backup?.accounts || []) if (acc.tg) acc.tg.streamCache = this.streamCache;
    if (cachePreviasMB !== undefined) {
      this.config.cachePreviasMB = Math.max(0, Math.min(100 * 1024, Math.round(Number(cachePreviasMB) || 0)));
      this._trocarPrevias = true;
    }
    this.saveConfig(this.config);
    if (this._trocarPrevias && this.tg) {
      this._trocarPrevias = false;
      const { Previas } = require('./previas');
      const lim = this._limitePrevias();
      if (lim <= 0) { if (this.tg.previas) this.tg.previas.limpar().catch(() => {}); this.tg.previas = null; }
      else {
        const dir = path.join(this._pastaCache(), 'previas');
        if (!this.tg.previas || this.tg.previas.dir !== dir) this.tg.previas = new Previas(dir, lim * 1024 * 1024);
        else { this.tg.previas.limite = lim * 1024 * 1024; this.tg.previas.pronto.then(() => this.tg.previas.total > this.tg.previas.limite && this.tg.previas._enxugar()).catch(() => {}); }
      }
    }
    this._emit();
    return remontar && !!this.mounter.letter;
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Index backup failed:', e.message)), 30000);
  }

  backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return Promise.resolve();
    if (this.backup && !this.backup.mainHealth.ok && this.backup.mainHealth.fatal) return Promise.resolve();
    // Do not upload a plaintext index while the encryption vault exists but is still locked.
    if (this.config.cifrarIndice !== false && this.index.meta.cifra && !this.tg.chave) return Promise.resolve();
    this._backingUp = true;
    return this._serial(async () => {
      // antes de salvar, junta o que outro computador tenha mudado (para não apagar o trabalho dele)
      try {
        const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
        if (remoto && !remoto.igual && !remoto.locked) this._aplicarRemoto(remoto);
      } catch (e) { this.log('Could not check the channel index:', e.message); }
      const expired = this.index.purgeExpiredTrash();
      if (expired.length) await this.apagarOrfas(expired).catch(() => {});
      const oldIds = Array.isArray(this.config.lastBackupMsgIds) && this.config.lastBackupMsgIds.length
        ? this.config.lastBackupMsgIds
        : (this.config.lastBackupMsgId ? [this.config.lastBackupMsgId] : []);
      const json = this.index.toJSON();
      const encIdx = this.config.cifrarIndice !== false && !!(this.tg && this.tg.chave);
      const res = typeof this.tg.backupIndexRedundant === 'function'
        ? await this.tg.backupIndexRedundant(json, encIdx, 3)
        : { msgId: await this.tg.backupIndex(json, encIdx), msgIds: [] };
      const id = res.msgId;
      const newIds = Array.isArray(res.msgIds) && res.msgIds.length ? res.msgIds : (id ? [id] : []);
      clearTimeout(this._backupTimer); this._backupTimer = null;
      this.config.lastBackupMsgId = id;
      this.config.lastBackupMsgIds = newIds;
      this._saveActiveProfileMeta();
      this.saveConfig(this.config);
      this._gravarBase(json);
      const keep = new Set(newIds);
      const toDelete = oldIds.filter((x) => Number.isInteger(x) && !keep.has(x));
      if (toDelete.length) await this.tg.deleteMessages(toDelete).catch(() => {});
      this.log(`Index saved to Telegram (rev ${this.index.rev}, ${newIds.length} redundant copies).`);
    }).finally(() => { this._backingUp = false; });
  }

  async logout() {
    await this.shutdown();
    if (this.tg) { await this.tg.connect().catch(() => {}); await this.tg.logout(); await this.tg.disconnect(); }
    for (const acc of this.backup?.accounts || []) {
      if (acc.tg) await acc.tg.disconnect().catch(() => {});
    }
    this.config.session = ''; this.config.channel = null; this.config.lastBackupMsgId = null; this.config.chaveCifra = '';
    delete this.config.backupSession; delete this.config.backupChannel; delete this.config.backupLastIndexMsgId; delete this.config.backupUser;
    this.config.backups = [];
    delete this.config.demotedMain;
    delete this.config.profiles; delete this.config.activeProfileId;
    this._lockedRemoteIndex = null;
    this._relinkingMain = false;
    this._pendingChannels = null;
    if (this._unlockedFolders) this._unlockedFolders.clear();
    if (this.tg) this.tg.chave = null;
    if (this.backup) {
      this.backup.accounts = [];
      this.backup.demotedMain = null;
      this.backup.cancelQr();
      this.backup.failoverActive = false;
      this.backup.promotedNotice = '';
      this.backup.mainHealth = { status: 'unconfigured', ok: false, fatal: false, reason: 'Not signed in' };
    }
    this.config._explicitClearAuth = true;
    this.saveConfig(this.config);
    try {
      for (const f of fs.readdirSync(this.dataDir)) {
        if (/^indice.*\.json$/i.test(f)) fs.rmSync(path.join(this.dataDir, f), { force: true });
      }
    } catch {}
    this.index = new IndexStore(path.join(this.dataDir, 'indice.json'));
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); if (this.backup) this.backup.notifyChange(); };
    this.user = null; this.status = 'desconectado';
    this._emit();
  }

  async shutdown() {
    this._pararTimers();
    if (this._unlockedFolders) this._unlockedFolders.clear();
    if (this.backup) {
      this.backup.stopWorker();
      this.backup.stopHealthMonitor();
      for (const acc of this.backup.accounts || []) {
        if (acc.tg) await acc.tg.disconnect().catch(() => {});
      }
    }
    this.miniaturas.parar();
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; await this.backupNow().catch(() => {}); }
    try { this.index.saveNow(); } catch {}
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.tg && typeof this.tg.disconnect === 'function') await Promise.resolve(this.tg.disconnect()).catch(() => {});
    if (this.status === 'montado') this.status = 'conectado';
  }
}

module.exports = { Engine, normalizaTelefone };
