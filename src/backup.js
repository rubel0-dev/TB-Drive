'use strict';
// Multi-Backup & Auto-Failover Manager:
// - Supports adding 1 or more Backup Telegram accounts/channels ("TB Drive Backup", archived & muted).
// - Replicates historical and new uploads gently to ALL healthy Backup channels (anti-ban, zero disk usage).
// - Preserves client-side AES-256-CTR encryption (streams raw encrypted bytes + IV).
// - Monitors Main & every Backup account/channel independently; shows red Problem badge if any Backup fails/breaks.
// - Automatically promotes a healthy Backup to Main if the Main channel is deleted or Main account is banned/revoked.
const crypto = require('crypto');
const QRCode = require('qrcode');
const { TelegramStorage } = require('./telegram');

const BACKUP_CHANNEL_TITLE = 'TB Drive Backup';
const BACKFILL_PAUSE_MS = 3500;
const CHUNK_DELAY_MS = 100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BackupManager {
  constructor({ engine }) {
    this.e = engine;
    this.accounts = []; // [{ id, session, channel, user, lastIndexMsgId, tg, status, health, progress, _running, _stop, _wake, _lastIndexRev }]
    this._pending = null; // { tg, qr, qrCancel, status, phone } when adding a new backup account
    this.mainHealth = { status: 'unconfigured', ok: false, fatal: false, reason: 'Not signed in' };
    this.failoverActive = false;
    this.promotedNotice = '';
    this._healthTimer = null;
    this._promoting = false;
    this.demotedMain = null;
    this._migrateLegacyConfig();
  }

  get config() { return this.e.config; }
  get index() { return this.e.index; }
  log(...a) { this.e.log(...a); }
  _api() { return this.e._api(); }

  _activeProfile() {
    const profiles = Array.isArray(this.config.profiles) ? this.config.profiles : [];
    return profiles.find((p) => p.id === (this.config.activeProfileId || 'default')) || profiles[0] || null;
  }

  /** Backup channel paired with a drive profile on a given backup account. */
  _channelForProfile(acc, prof = this._activeProfile()) {
    if (!acc) return null;
    if (!prof) return acc.channel || null;
    const map = prof.backupChannels;
    if (map && map[acc.id] && map[acc.id].id && map[acc.id].hash) return map[acc.id];
    const firstId = this.accounts[0] && this.accounts[0].id;
    if (prof.backupChannel && prof.backupChannel.id && prof.backupChannel.hash && (!firstId || acc.id === firstId)) return prof.backupChannel;
    if (prof.id === 'default' && acc.channel && acc.channel.id) return acc.channel;
    return null;
  }

  _channelForActiveProfile(acc) {
    return this._channelForProfile(acc, this._activeProfile());
  }

  _indexMsgFor(acc, profileId) {
    if (!acc) return null;
    const map = acc.lastIndexByProfile && typeof acc.lastIndexByProfile === 'object' ? acc.lastIndexByProfile : {};
    return map[profileId] || null;
  }

  _indexMsgIdsFor(acc, profileId) {
    if (!acc) return [];
    const map = acc.lastIndexMsgIdsByProfile && typeof acc.lastIndexMsgIdsByProfile === 'object' ? acc.lastIndexMsgIdsByProfile : {};
    const list = Array.isArray(map[profileId]) ? map[profileId] : [];
    if (list.length) return list;
    const single = this._indexMsgFor(acc, profileId);
    return single ? [single] : [];
  }

  _setIndexMsgFor(acc, profileId, msgId, msgIds) {
    if (!acc) return;
    if (!acc.lastIndexByProfile || typeof acc.lastIndexByProfile !== 'object') acc.lastIndexByProfile = {};
    if (!acc.lastIndexMsgIdsByProfile || typeof acc.lastIndexMsgIdsByProfile !== 'object') acc.lastIndexMsgIdsByProfile = {};
    if (msgId) acc.lastIndexByProfile[profileId] = msgId;
    else delete acc.lastIndexByProfile[profileId];
    if (Array.isArray(msgIds) && msgIds.length) acc.lastIndexMsgIdsByProfile[profileId] = msgIds;
    else if (msgId) acc.lastIndexMsgIdsByProfile[profileId] = [msgId];
    else delete acc.lastIndexMsgIdsByProfile[profileId];
    acc.lastIndexMsgId = msgId || null;
  }

  /** Point each connected backup account client at the backup channel of the active drive profile. */
  applyActiveProfileChannels() {
    const pid = (this._activeProfile() && this._activeProfile().id) || 'default';
    for (const acc of this.accounts) {
      if (!acc || !acc.tg) continue;
      const ch = this._channelForActiveProfile(acc);
      if (ch && ch.id && ch.hash) {
        try { acc.tg.peer = acc.tg._peerDe({ type: 'channel', id: ch.id, hash: ch.hash }); } catch {}
      } else {
        acc.tg.peer = null;
      }
      acc.lastIndexMsgId = this._indexMsgFor(acc, pid);
      acc._lastIndexProfile = null;
    }
  }

  _migrateLegacyConfig() {
    if (!Array.isArray(this.config.backups)) this.config.backups = [];
    if (this.config.backupSession) {
      const exists = this.config.backups.some((b) => b && b.session === this.config.backupSession);
      if (!exists) {
        this.config.backups.unshift({
          id: 'b_default',
          session: this.config.backupSession,
          channel: this.config.backupChannel || null,
          user: this.config.backupUser || null,
          lastIndexMsgId: this.config.backupLastIndexMsgId || null,
          addedAt: Date.now(),
        });
      }
      delete this.config.backupSession;
      delete this.config.backupChannel;
      delete this.config.backupLastIndexMsgId;
      try { this.e.saveConfig(this.config); } catch {}
    }
    this.demotedMain = this.config.demotedMain && typeof this.config.demotedMain === 'object' ? { ...this.config.demotedMain } : null;
    this._syncAccountsFromConfig();
  }

  _syncAccountsFromConfig() {
    const cfgList = Array.isArray(this.config.backups) ? this.config.backups : [];
    const byId = new Map(this.accounts.map((a) => [a.id, a]));
    const next = [];
    for (const c of cfgList) {
      if (!c || !c.id || !c.session) continue;
      const existing = byId.get(c.id);
      if (existing) {
        existing.session = c.session;
        existing.channel = c.channel || existing.channel;
        existing.user = c.user || existing.user;
        existing.lastIndexMsgId = c.lastIndexMsgId || existing.lastIndexMsgId || null;
        if (c.lastIndexByProfile && typeof c.lastIndexByProfile === 'object') existing.lastIndexByProfile = { ...c.lastIndexByProfile };
        else if (!existing.lastIndexByProfile || !Object.keys(existing.lastIndexByProfile).length) existing.lastIndexByProfile = c.lastIndexMsgId ? { default: c.lastIndexMsgId } : {};
        if (c.lastIndexMsgIdsByProfile && typeof c.lastIndexMsgIdsByProfile === 'object') existing.lastIndexMsgIdsByProfile = { ...c.lastIndexMsgIdsByProfile };
        next.push(existing);
      } else {
        const indexMap = c.lastIndexByProfile && typeof c.lastIndexByProfile === 'object'
          ? { ...c.lastIndexByProfile }
          : (c.lastIndexMsgId ? { default: c.lastIndexMsgId } : {});
        next.push({
          id: c.id,
          session: c.session,
          channel: c.channel || null,
          user: c.user || null,
          lastIndexMsgId: c.lastIndexMsgId || null,
          lastIndexByProfile: indexMap,
          lastIndexMsgIdsByProfile: c.lastIndexMsgIdsByProfile && typeof c.lastIndexMsgIdsByProfile === 'object' ? { ...c.lastIndexMsgIdsByProfile } : {},
          addedAt: c.addedAt || Date.now(),
          tg: null,
          status: 'disconnected',
          health: { status: 'connecting', ok: false, fatal: false, reason: 'Connecting...' },
          progress: { total: 0, done: 0, current: null, active: false },
          _running: false,
          _stop: false,
          _wake: null,
          _lastIndexRev: -1,
          _lastIndexProfile: null,
        });
      }
    }
    this.accounts = next;
  }

  _persistAccountsToConfig() {
    this.config.backups = this.accounts.map((a) => ({
      id: a.id,
      session: a.session,
      channel: a.channel || null,
      user: a.user || null,
      lastIndexMsgId: a.lastIndexMsgId || null,
      lastIndexByProfile: a.lastIndexByProfile && typeof a.lastIndexByProfile === 'object' ? { ...a.lastIndexByProfile } : {},
      lastIndexMsgIdsByProfile: a.lastIndexMsgIdsByProfile && typeof a.lastIndexMsgIdsByProfile === 'object' ? { ...a.lastIndexMsgIdsByProfile } : {},
      addedAt: a.addedAt || Date.now(),
    }));
    this.e.saveConfig(this.config);
  }

  // Backward-compatible getters for callers checking single-backup properties
  get tg() {
    const ok = this.accounts.find((a) => a.tg && a.health.ok) || this.accounts.find((a) => a.tg) || this._pending;
    return ok ? ok.tg : null;
  }
  set tg(_v) {}
  get user() {
    const a = this.accounts[0];
    return a ? a.user : null;
  }
  get status() {
    if (this._pending) return this._pending.status;
    if (!this.accounts.length) return 'unconfigured';
    if (this.accounts.some((a) => a.status === 'connected')) return 'connected';
    if (this.accounts.some((a) => a.status === 'connecting')) return 'connecting';
    return 'error';
  }
  get qr() { return this._pending ? this._pending.qr : null; }
  get backupHealth() {
    if (!this.accounts.length) return { status: 'unconfigured', ok: false, fatal: false, reason: 'No backup account added' };
    const healthy = this.accounts.find((a) => a.health && a.health.ok);
    if (healthy) return healthy.health;
    const anyErr = this.accounts.find((a) => a.health && a.health.status === 'error');
    return anyErr ? anyErr.health : this.accounts[0].health;
  }

  _makeClient(session, label = 'Backup') {
    const k = this._api();
    if (!k) throw new Error('App key not configured.');
    const client = new TelegramStorage({
      apiId: k.apiId,
      apiHash: k.apiHash,
      session: session || '',
      log: (...a) => this.log(`[${label}]`, ...a),
      cacheDir: null,
    });
    if (this.e.tg && this.e.tg.chave) client.chave = this.e.tg.chave;
    client.uploadPaused = !!this.e.uploadPaused;
    client.uploadLimitKBps = Number(this.e.uploadLimitKBps) || 0;
    return client;
  }

  _hasCopyForAccount(pt, accountId) {
    if (!pt) return false;
    if (pt.backups && pt.backups[accountId] && pt.backups[accountId].msgId) return true;
    if (accountId === 'b_default' && pt.backup && pt.backup.msgId) return true;
    return false;
  }

  _getCopyForAccount(pt, accountId) {
    if (!pt) return null;
    if (pt.backups && pt.backups[accountId] && pt.backups[accountId].msgId) return pt.backups[accountId];
    if (accountId === 'b_default' && pt.backup && pt.backup.msgId) return pt.backup;
    return null;
  }

  _setCopyForAccount(pt, accountId, copyObj) {
    if (!pt.backups || typeof pt.backups !== 'object') pt.backups = {};
    pt.backups[accountId] = copyObj;
    if (!pt.backup || accountId === 'b_default') pt.backup = copyObj;
  }

  _countStatsFor(accountId) {
    let total = 0, done = 0, restoringMain = 0;
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || !n.parts || !n.parts.length) continue;
      for (const pt of n.parts) {
        if (!pt.size || pt.size <= 0) continue;
        total++;
        if (this._hasCopyForAccount(pt, accountId)) done++;
        if (pt.needsMainRestore) restoringMain++;
      }
    }
    return { total, done, restoringMain };
  }

  info() {
    this._syncAccountsFromConfig();
    let totalParts = 0, anyDone = 0, restoringMain = 0;
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || !n.parts || !n.parts.length) continue;
      for (const pt of n.parts) {
        if (!pt.size || pt.size <= 0) continue;
        totalParts++;
        if (pt.needsMainRestore) restoringMain++;
        const hasAny = this.accounts.some((a) => this._hasCopyForAccount(pt, a.id)) || (pt.backup && pt.backup.msgId);
        if (hasAny) anyDone++;
      }
    }
    const accounts = this.accounts.map((a) => {
      const st = this._countStatsFor(a.id);
      a.progress.total = st.total;
      a.progress.done = st.done;
      const ch = this._channelForActiveProfile(a) || a.channel;
      return {
        id: a.id,
        status: a.status,
        user: a.user,
        channel: ch ? { id: ch.id, title: ch.title || BACKUP_CHANNEL_TITLE } : null,
        health: a.health,
        progress: { ...a.progress },
      };
    });
    const first = accounts[0] || null;
    const anyActive = accounts.find((a) => a.progress.active);
    const dm = this.demotedMain;
    const dmErr = dm && dm.health && dm.health.status === 'error' ? 1 : 0;
    const issueCount = accounts.filter((a) => a.health && a.health.status === 'error').length + dmErr;
    return {
      status: this.status,
      configured: accounts.length > 0,
      user: first ? first.user : null,
      channel: first ? first.channel : null,
      qr: this.qr,
      adding: this._pending ? { status: this._pending.status, qr: this._pending.qr, replaceId: this._pending.replaceId || null } : null,
      mainHealth: this.mainHealth,
      backupHealth: this.backupHealth,
      issueCount,
      failoverActive: this.failoverActive,
      promotedNotice: this.promotedNotice || '',
      demotedMain: dm ? {
        id: dm.id || '__demoted_main__',
        user: dm.user || null,
        channel: dm.channel ? { id: dm.channel.id, title: dm.channel.title || 'Previous Main' } : null,
        health: dm.health || { status: 'error', ok: false, fatal: true, reason: 'Previous Main failed' },
        demotedAt: dm.demotedAt || null,
      } : null,
      accounts,
      progress: {
        total: totalParts,
        done: anyDone,
        current: anyActive ? anyActive.progress.current : null,
        active: !!anyActive,
        restoringMain,
      },
    };
  }

  async resume() {
    this._migrateLegacyConfig();
    if (!this.accounts.length || !this._api()) return false;
    const results = await Promise.all(this.accounts.map((a) => this._resumeAccount(a)));
    return results.some(Boolean);
  }

  async _resumeAccount(acc, retryCount = 0) {
    if (!acc || !acc.session || !this._api()) return false;
    acc.status = 'connecting';
    acc.health = { status: 'connecting', ok: false, fatal: false, reason: 'Connecting...' };
    this.e._emit();
    try {
      if (acc.tg) await acc.tg.disconnect().catch(() => {});
      acc.tg = this._makeClient(acc.session, acc.channel?.title || 'Backup');
      await acc.tg.connect();
      const valid = await acc.tg.sessaoValida();
      if (!valid) {
        acc.status = 'error';
        acc.health = { status: 'error', ok: false, fatal: true, channelDeleted: false, reason: 'Backup Telegram session revoked or banned.' };
        this.e._emit();
        return false;
      }
      acc.user = await acc.tg.me();
      if (!(acc.channel && acc.channel.id && acc.channel.hash)) {
        const ch = await acc.tg.ensureChannel(null, BACKUP_CHANNEL_TITLE, null, { isBackup: true });
        acc.channel = { id: String(ch.id), hash: String(ch.hash), title: ch.title || BACKUP_CHANNEL_TITLE };
      }
      // Auto-pair every drive profile with its own backup channel on this account.
      if (this.e._ensureAllProfileBackupChannels) await this.e._ensureAllProfileBackupChannels().catch(() => {});
      this.applyActiveProfileChannels();
      const activeCh = this._channelForActiveProfile(acc);
      if (!activeCh) {
        acc.status = 'error';
        acc.health = { status: 'error', ok: false, fatal: true, channelDeleted: false, reason: 'No backup channel is paired for the active drive.' };
        this._persistAccountsToConfig();
        this.e._emit();
        return false;
      }
      acc.tg.peer = acc.tg._peerDe({ type: 'channel', id: activeCh.id, hash: activeCh.hash });
      const exists = await acc.tg.canalExiste(activeCh);
      if (!exists) {
        acc.status = 'error';
        acc.health = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Backup channel was deleted or is inaccessible.' };
        this._persistAccountsToConfig();
        this.e._emit();
        return false;
      }
      await acc.tg.silenciarEArquivar(acc.tg.peer);
      acc.status = 'connected';
      acc.health = { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' };
      this._persistAccountsToConfig();
      this.startWorkerFor(acc);
      this.e._emit();
      return true;
    } catch (e) {
      const msg = e.errorMessage || e.message || String(e);
      const fatal = /PHONE_NUMBER_BANNED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED/.test(msg);
      const channelDeleted = /CHANNEL_INVALID|CHANNEL_PRIVATE/.test(msg);
      if (fatal || channelDeleted) {
        acc.status = 'error';
        acc.health = { status: 'error', ok: false, fatal: true, channelDeleted, reason: msg };
        this.e._emit();
        return false;
      }
      acc.status = 'connecting';
      acc.health = { status: 'connecting', ok: false, fatal: false, reason: `Reconnecting (${msg})...` };
      this.e._emit();
      // Transient network error: retry gently in background instead of disappearing or staying red permanently
      if (retryCount < 6 && this.accounts.includes(acc)) {
        const delay = Math.min(15000, 3000 * (retryCount + 1));
        setTimeout(() => { if (this.accounts.includes(acc) && acc.status !== 'connected') this._resumeAccount(acc, retryCount + 1).catch(() => {}); }, delay);
      }
      return false;
    }
  }

  _initPending(replaceId = null) {
    this.cancelQr();
    const pend = {
      tg: this._makeClient('', 'New Backup'),
      qr: null,
      qrCancel: null,
      status: 'waiting-qr',
      replaceId: replaceId || null,
    };
    this._pending = pend;
    return pend;
  }

  async startQr(replaceId = null) {
    if (this._pending && this._pending.qrCancel) {
      if ((this._pending.replaceId || null) === (replaceId || null)) return true;
    }
    const pend = this._initPending(replaceId);
    const cancel = { cancelled: false };
    pend.qrCancel = cancel;
    try {
      await pend.tg.connect();
      pend.status = 'waiting-qr';
      this.e._emit();
      const r = await pend.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 280, color: { dark: '#04121a', light: '#ffffff' } });
        pend.qr = { dataUrl, expires };
        this.e._emit();
      }, cancel);
      pend.qr = null;
      if (r.needPassword) { pend.status = 'waiting-password'; this.e._emit(); return r; }
      await this._finishPendingLogin(pend);
      return r;
    } catch (e) {
      if (this._pending === pend) pend.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this._pending === pend) { pend.status = 'error'; this.e._emit(); }
      throw e;
    } finally {
      if (pend.qrCancel === cancel) pend.qrCancel = null;
    }
  }

  cancelQr() {
    const pend = this._pending;
    if (!pend) return;
    if (pend.qrCancel) { pend.qrCancel.cancelled = true; if (pend.qrCancel.wake) pend.qrCancel.wake(); pend.qrCancel = null; }
    if (pend.tg) pend.tg.disconnect().catch(() => {});
    this._pending = null;
    this.e._emit();
  }

  async sendCode(phone, replaceId = null) {
    const s = String(phone || '').trim();
    let d = s.replace(/[^0-9]/g, '');
    if (s.startsWith('00')) d = d.slice(2);
    if (d.length < 8) throw new Error('Incomplete number. Include the country code, e.g. +880 1700 000000');
    const normalized = '+' + d;
    this.cancelQr();
    const pend = this._initPending(replaceId);
    pend.status = 'connecting';
    await pend.tg.connect();
    const r = await pend.tg.sendCode(normalized);
    pend.status = 'waiting-code';
    this.e._emit();
    return r;
  }

  async signIn(code) {
    if (!this._pending) throw new Error('Start backup sign-in first.');
    const pend = this._pending;
    const r = await pend.tg.signIn(code);
    if (r.needPassword) { pend.status = 'waiting-password'; this.e._emit(); return r; }
    await this._finishPendingLogin(pend);
    return r;
  }

  async checkPassword(pw) {
    if (!this._pending) throw new Error('Start backup sign-in first.');
    const pend = this._pending;
    await pend.tg.checkPassword(pw);
    await this._finishPendingLogin(pend);
    return { ok: true };
  }

  async _finishPendingLogin(pend) {
    pend.qr = null;
    const replaceId = pend.replaceId || null;
    const session = pend.tg.sessionString();
    const user = await pend.tg.me();
    const sameUserAsMain = this.e.user && String(this.e.user.id) === String(user.id);
    const sameUserAsBackup = this.accounts.some((a) => a.id !== replaceId && a.user && String(a.user.id) === String(user.id));
    let ch;
    const existingTarget = replaceId && replaceId !== '__demoted_main__' ? this.accounts.find((a) => a.id === replaceId) : null;
    if (existingTarget && existingTarget.user && String(existingTarget.user.id) === String(user.id) && existingTarget.channel && existingTarget.channel.id) {
      ch = await pend.tg.ensureChannel(existingTarget.channel, existingTarget.channel.title || BACKUP_CHANNEL_TITLE, null, { isBackup: true });
    } else if (sameUserAsMain || sameUserAsBackup) {
      const idx = this.accounts.length + 1;
      const title = idx === 1 ? BACKUP_CHANNEL_TITLE : `${BACKUP_CHANNEL_TITLE} ${idx}`;
      ch = await pend.tg.createNamedChannel(title, { isBackup: true });
    } else {
      ch = await pend.tg.ensureChannel(null, BACKUP_CHANNEL_TITLE, null, { isBackup: true });
    }

    if (replaceId === '__demoted_main__') {
      this.demotedMain = null;
      delete this.config.demotedMain;
    }

    let acc;
    if (existingTarget) {
      existingTarget._stop = true;
      if (existingTarget._wake) { const w = existingTarget._wake; existingTarget._wake = null; w(); }
      if (existingTarget.tg && existingTarget.tg !== pend.tg) await existingTarget.tg.disconnect().catch(() => {});
      existingTarget.session = session;
      existingTarget.channel = { id: String(ch.id), hash: String(ch.hash), title: ch.title || BACKUP_CHANNEL_TITLE };
      existingTarget.user = user;
      existingTarget.tg = pend.tg;
      existingTarget.status = 'connected';
      existingTarget.health = { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' };
      existingTarget._lastIndexRev = -1;
      existingTarget._lastIndexProfile = null;
      acc = existingTarget;
      this.log(`Re-linked Backup Telegram: ${user.name || user.phone} (channel: ${acc.channel.title})`);
    } else {
      const id = 'b_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex');
      acc = {
        id,
        session,
        channel: { id: String(ch.id), hash: String(ch.hash), title: ch.title || BACKUP_CHANNEL_TITLE },
        user,
        lastIndexMsgId: null,
        lastIndexByProfile: {},
        lastIndexMsgIdsByProfile: {},
        addedAt: Date.now(),
        tg: pend.tg,
        status: 'connected',
        health: { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' },
        progress: { total: 0, done: 0, current: null, active: false },
        _running: false,
        _stop: false,
        _wake: null,
        _lastIndexRev: -1,
        _lastIndexProfile: null,
      };
      this.accounts.push(acc);
      this.log(`Backup Telegram added: ${user.name || user.phone} (channel: ${acc.channel.title})`);
    }
    if (this.e.tg && this.e.tg.chave) acc.tg.chave = this.e.tg.chave;
    this._pending = null;
    this._persistAccountsToConfig();

    // Pair this backup account with every existing drive profile (separate backup channel per profile).
    try { if (this.e._ensureAllProfileBackupChannels) await this.e._ensureAllProfileBackupChannels(); } catch {}
    this.applyActiveProfileChannels();
    this._persistAccountsToConfig();
    if (this.e._onBackupsChanged) this.e._onBackupsChanged({ immediateUpload: true });
    this.startWorkerFor(acc);
    this.e._emit();
  }

  async removeBackup(backupId) {
    if (!backupId) {
      // Legacy no-arg call removes all
      const removedIds = this.accounts.map((a) => a.id);
      this.stopWorker();
      this.cancelQr();
      for (const a of this.accounts) {
        if (a.tg) await a.tg.disconnect().catch(() => {});
      }
      this.accounts = [];
      this._persistAccountsToConfig();
      this.failoverActive = false;
      if (this.e._onBackupsChanged) this.e._onBackupsChanged({ removedIds, immediateUpload: true });
      this.e._emit();
      return true;
    }
    const idx = this.accounts.findIndex((a) => a.id === backupId);
    if (idx < 0) return false;
    const acc = this.accounts[idx];
    acc._stop = true;
    if (acc._wake) { const w = acc._wake; acc._wake = null; w(); }
    if (acc.tg) await acc.tg.disconnect().catch(() => {});
    this.accounts.splice(idx, 1);
    this._persistAccountsToConfig();
    if (!this.accounts.length) this.failoverActive = false;
    this.log(`Removed Backup Telegram: ${acc.user?.name || acc.channel?.title || acc.id}`);
    if (this.e._onBackupsChanged) this.e._onBackupsChanged({ removedIds: [backupId], immediateUpload: true });
    this.e._emit();
    return true;
  }

  dismissDemotedMain() {
    this.demotedMain = null;
    delete this.config.demotedMain;
    this.e.saveConfig(this.config);
    this.e._emit();
    return true;
  }

  async recreateDemotedChannel() {
    const dm = this.demotedMain;
    if (!dm || !dm.session) throw new Error('No failed previous Main account to recover.');
    const tg = this._makeClient(dm.session, dm.channel?.title || 'Recovered Main');
    try {
      await tg.connect();
      const valid = await tg.sessaoValida();
      if (!valid) throw new Error('Previous Main session was revoked or banned. Use Change / Re-link instead.');
      const user = await tg.me();
      const ch = await tg.createNamedChannel(BACKUP_CHANNEL_TITLE, { isBackup: true });
      const id = 'b_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex');
      const acc = {
        id,
        session: dm.session,
        channel: { id: String(ch.id), hash: String(ch.hash), title: ch.title || BACKUP_CHANNEL_TITLE },
        user,
        lastIndexMsgId: null,
        lastIndexByProfile: {},
        lastIndexMsgIdsByProfile: {},
        addedAt: Date.now(),
        tg,
        status: 'connected',
        health: { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'Channel recreated & re-syncing' },
        progress: { total: 0, done: 0, current: null, active: false },
        _running: false,
        _stop: false,
        _wake: null,
        _lastIndexRev: -1,
        _lastIndexProfile: null,
      };
      if (this.e.tg && this.e.tg.chave) acc.tg.chave = this.e.tg.chave;
      this.demotedMain = null;
      delete this.config.demotedMain;
      this.accounts.push(acc);
      this._persistAccountsToConfig();
      try { if (this.e._ensureAllProfileBackupChannels) await this.e._ensureAllProfileBackupChannels(); } catch {}
      this.applyActiveProfileChannels();
      this._persistAccountsToConfig();
      if (this.e._onBackupsChanged) this.e._onBackupsChanged({ immediateUpload: true });
      this.startWorkerFor(acc);
      this.e._emit();
      return true;
    } catch (e) {
      await tg.disconnect().catch(() => {});
      throw e;
    }
  }

  async checkHealth(force = false) {
    if (this._promoting) return this.info();

    // 1) Check Main health
    if (this.e.tg && this.e.config.channel) {
      const m = await this.e.tg.verificarSaude().catch((e) => ({ ok: false, fatal: false, reason: e.message }));
      this.mainHealth = { status: m.ok ? 'healthy' : 'error', ...m };
    } else if (this.e.tg) {
      this.mainHealth = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Main channel missing.' };
    } else {
      this.mainHealth = { status: 'error', ok: false, fatal: false, reason: 'Main account disconnected' };
    }

    // 2) Check every Backup account independently
    for (const acc of [...this.accounts]) {
      if (!acc.tg) {
        if (acc.session && acc.status !== 'connecting' && (force || !(acc.health && acc.health.fatal))) {
          this._resumeAccount(acc).catch(() => {});
        }
        continue;
      }
      const b = await acc.tg.verificarSaude().catch((e) => ({ ok: false, fatal: false, reason: e.message }));
      if (b.ok) {
        acc.status = 'connected';
        acc.health = { status: 'healthy', ...b };
        if (!this._channelForActiveProfile(acc) && this.e._ensureAllProfileBackupChannels) {
          await this.e._ensureAllProfileBackupChannels().catch(() => {});
          this.applyActiveProfileChannels();
        }
        if (!acc._running) this.startWorkerFor(acc);
      } else if (b.fatal || b.channelDeleted) {
        acc.status = 'error';
        acc.health = { status: 'error', ...b };
      } else {
        acc.health = { status: 'connecting', ok: false, fatal: false, reason: b.reason || 'Reconnecting...' };
        acc.tg.connect().catch(() => {});
      }
    }

    // 3) Automatic Promotion when Main fails fatally (e.g. channel deleted or account banned) & a healthy Backup exists
    if (!this.mainHealth.ok && this.mainHealth.fatal) {
      const candidate = this.accounts.find((a) => a.status === 'connected' && a.health.ok && a.tg && a.tg.peer);
      if (candidate) {
        await this.tryAutoPromote(candidate, this.mainHealth.reason);
      } else {
        const anyReadBackup = this.accounts.find((a) => a.health.ok && a.tg);
        if (anyReadBackup && !this.failoverActive) {
          this.failoverActive = true;
          this.log('Main Telegram unavailable — reads routed to Backup Telegram.');
        }
      }
    } else if (this.mainHealth.ok && this.failoverActive) {
      this.failoverActive = false;
      this.log('Main Telegram account healthy again.');
    }

    this.e._emit();
    return { mainHealth: this.mainHealth, backupHealth: this.backupHealth, failoverActive: this.failoverActive, accounts: this.info().accounts };
  }

  async tryAutoPromote(candidate, reason) {
    if (this._promoting || !candidate || !candidate.tg || !candidate.tg.peer) return false;
    this._promoting = true;
    try {
      await this.e.promoteBackupToMain(candidate, reason);
      return true;
    } finally {
      this._promoting = false;
    }
  }

  startHealthMonitor() {
    clearInterval(this._healthTimer);
    this._healthTimer = setInterval(() => { this.checkHealth().catch(() => {}); }, 5 * 60 * 1000);
    setTimeout(() => { this.checkHealth().catch(() => {}); }, 4000);
  }

  stopHealthMonitor() {
    clearInterval(this._healthTimer);
    this._healthTimer = null;
  }

  notifyChange() {
    for (const acc of this.accounts) {
      if (acc._wake) { const w = acc._wake; acc._wake = null; w(); }
    }
  }

  startWorker() {
    for (const acc of this.accounts) this.startWorkerFor(acc);
  }

  startWorkerFor(acc) {
    if (!acc || !acc.tg || !acc.tg.peer) return;
    if (acc._running) {
      // Old loop is still winding down after a profile switch: restart it once it exits.
      acc._restart = true;
      acc._stop = true;
      acc._gen = (acc._gen || 0) + 1;
      if (acc._wake) { const w = acc._wake; acc._wake = null; w(); }
      return;
    }
    acc._stop = false;
    acc._restart = false;
    acc._gen = (acc._gen || 0) + 1;
    const myGen = acc._gen;
    acc._running = true;
    this._runLoop(acc, myGen).catch(() => {}).finally(() => {
      acc._running = false;
      acc.progress.active = false;
      this.e._emit();
      if (acc._restart) {
        acc._restart = false;
        acc._stop = false;
        if (acc.status === 'connected' && acc.tg && acc.tg.peer) this.startWorkerFor(acc);
      }
    });
  }

  stopWorker() {
    for (const acc of this.accounts) {
      acc._stop = true;
      acc._gen = (acc._gen || 0) + 1;
      if (acc._wake) { const w = acc._wake; acc._wake = null; w(); }
    }
  }

  async waitWorkersIdle(timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (this.accounts.some((a) => a && a._running) && Date.now() < deadline) {
      await sleep(40);
    }
  }

  async recoverBackupChannel(backupId, title) {
    const acc = backupId ? this.accounts.find((a) => a.id === backupId) : this.accounts[0];
    if (!acc || !acc.tg) throw new Error('Connect a Backup Telegram account first.');
    acc._stop = true;
    if (acc._wake) { const w = acc._wake; acc._wake = null; w(); }
    while (acc._running) await sleep(100);

    const prof = this._activeProfile();
    const current = this._channelForActiveProfile(acc) || acc.channel;
    const ch = await acc.tg.createNamedChannel(title || current?.title || BACKUP_CHANNEL_TITLE, { isBackup: true });
    const chObj = { id: String(ch.id), hash: String(ch.hash), title: ch.title || BACKUP_CHANNEL_TITLE };
    if (prof) {
      prof.backupChannels = prof.backupChannels && typeof prof.backupChannels === 'object' ? prof.backupChannels : {};
      prof.backupChannels[acc.id] = chObj;
      if (prof.id === 'default' || !prof.backupChannel) prof.backupChannel = chObj;
      if (prof.id === 'default') acc.channel = chObj;
    } else {
      acc.channel = chObj;
    }
    if (!acc.lastIndexByProfile || typeof acc.lastIndexByProfile !== 'object') acc.lastIndexByProfile = {};
    if (prof) delete acc.lastIndexByProfile[prof.id];
    acc.lastIndexMsgId = null;
    acc._lastIndexProfile = null;
    for (const n of this.index.nodes.values()) {
      if (n.type === 'file') {
        for (const pt of n.parts || []) {
          if (pt.backups) delete pt.backups[acc.id];
          if (acc.id === 'b_default') delete pt.backup;
        }
      }
    }
    if (Array.isArray(this.index.meta.trash)) {
      for (const t of this.index.meta.trash) {
        for (const pt of t.parts || []) {
          if (pt.backups) delete pt.backups[acc.id];
          if (acc.id === 'b_default') delete pt.backup;
        }
      }
    }
    this.index.changed();
    this.applyActiveProfileChannels();
    this._persistAccountsToConfig();
    acc.status = 'connected';
    acc.health = { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'New backup channel created & re-syncing' };
    this.log(`Backup channel recreated (${ch.title}). Re-uploading files gently...`);
    this.startWorkerFor(acc);
    this.e._emit();
    return true;
  }

  async _runLoop(acc, myGen = acc._gen) {
    while (!acc._stop && acc._gen === myGen) {
      const pid = (this._activeProfile() && this._activeProfile().id) || 'default';
      if (!this._channelForActiveProfile(acc) && this.e._ensureActiveProfileBackups) {
        await this.e._ensureActiveProfileBackups().catch(() => {});
      }
      if (acc._stop || acc._gen !== myGen) break;
      if (!acc.tg || !acc.tg.peer || acc.status !== 'connected' || !this._channelForActiveProfile(acc)) break;
      // Each drive profile has its own backup channel: publish that profile's index there first.
      if (acc._lastIndexProfile !== pid) await this._backupIndexSafe(acc, myGen);
      if (acc._stop || acc._gen !== myGen) break;
      const restoreJob = this._nextMainRestorePart(acc.id);
      const job = restoreJob ? null : this._nextPendingPart(acc.id);
      if (!restoreJob && !job) {
        acc.progress.active = false;
        acc.progress.current = null;
        if (this.index.rev !== acc._lastIndexRev || acc._lastIndexProfile !== pid) {
          await this._backupIndexSafe(acc, myGen);
        }
        this.e._emit();
        await new Promise((r) => { acc._wake = r; setTimeout(r, 15000); });
        acc._wake = null;
        continue;
      }

      if (this.e.uploadPaused || (!restoreJob && (!this.e.tg || !this.mainHealth.ok)) || (restoreJob && (!this.e.tg || !this.e.tg.peer))) {
        await sleep(this.e.uploadPaused ? 2000 : 6000);
        continue;
      }

      acc.progress.active = true;
      acc.progress.current = (restoreJob || job).path;
      this.e._emit();

      try {
        if (restoreJob) await this._restoreMainPart(acc, restoreJob.node, restoreJob.partIdx, restoreJob.part, myGen);
        else await this._replicatePart(acc, job.node, job.partIdx, job.part, myGen);
      } catch (e) {
        if (acc._stop || acc._gen !== myGen) break;
        const msg = e.errorMessage || e.message || '';
        if (/CHANNEL_INVALID|CHANNEL_PRIVATE/.test(msg)) {
          await this.checkHealth().catch(() => {});
          await sleep(10000);
          continue;
        }
        const waitSec = e && e.seconds ? Math.min(e.seconds + 5, 120) : 15;
        this.log(restoreJob ? '[Main Restore] Paused:' : `[Backup ${acc.channel?.title || ''}] Paused:`, msg);
        await sleep(waitSec * 1000);
      }
      if (!acc._stop && acc._gen === myGen) await sleep(BACKFILL_PAUSE_MS);
    }
  }

  _nextMainRestorePart(accountId) {
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || !n.parts || !n.parts.length) continue;
      for (let i = 0; i < n.parts.length; i++) {
        const pt = n.parts[i];
        if (pt.needsMainRestore && this._hasCopyForAccount(pt, accountId)) {
          return { node: n, partIdx: i, part: pt, path: n.path };
        }
      }
    }
    return null;
  }

  async _restoreMainPart(acc, node, partIdx, part, myGen = acc._gen) {
    if (!part.size || part.size <= 0) { delete part.needsMainRestore; this.index.changed(); return; }
    const bCopy = this._getCopyForAccount(part, acc.id);
    if (!bCopy) return;
    const name = part.cx ? `${crypto.randomBytes(8).toString('hex')}.tbd` : `${node.path.split('/').pop()}${node.parts.length > 1 ? `.part${String(partIdx + 1).padStart(3, '0')}` : ''}`;
    const envio = this.e.tg.novoEnvio({
      nome: name,
      tamanho: part.size,
      ref: null,
      cifrar: null,
      paralelo: 2,
      chunkDelayMs: CHUNK_DELAY_MS,
    });
    const ac = new AbortController();
    const srcPart = { msgId: bCopy.msgId, size: bCopy.size || part.size, chat: bCopy.chat, cx: part.cx };
    try {
      for await (const buf of acc.tg.readRawRange(srcPart, 0, srcPart.size - 1, ac.signal)) {
        if (acc._stop || acc._gen !== myGen) { ac.abort(); envio.cancelar(); return; }
        await envio.escrever(buf);
      }
      if (acc._stop || acc._gen !== myGen) { ac.abort(); envio.cancelar(); return; }
      const caption = part.cx ? '🔒 TB Drive (restored encrypted)' : `📁 ${node.path}`;
      const res = await envio.concluir(caption);
      part.msgId = res.msgId;
      delete part.chat;
      delete part.dono;
      delete part.needsMainRestore;
      this.index.changed();
      this.log(`[Main Restore] Restored: ${node.path}${node.parts.length > 1 ? ` (part ${partIdx + 1})` : ''}`);
      if (!this._anyMainRestoreLeft() && this.failoverActive) {
        this.failoverActive = false;
        this.mainHealth = { status: 'healthy', ok: true, fatal: false, channelDeleted: false, reason: 'All files restored to Main channel' };
        this.e.backupNow().catch(() => {});
      }
    } catch (e) {
      ac.abort();
      envio.cancelar();
      throw e;
    }
  }

  _anyMainRestoreLeft() {
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || !n.parts) continue;
      if (n.parts.some((pt) => pt.needsMainRestore)) return true;
    }
    return false;
  }

  _nextPendingPart(accountId) {
    for (const n of this.index.nodes.values()) {
      if (n.type !== 'file' || !n.parts || !n.parts.length) continue;
      for (let i = 0; i < n.parts.length; i++) {
        const pt = n.parts[i];
        if (!pt.needsMainRestore && !this._hasCopyForAccount(pt, accountId)) {
          return { node: n, partIdx: i, part: pt, path: n.path };
        }
      }
    }
    return null;
  }

  async _replicatePart(acc, node, partIdx, part, myGen = acc._gen) {
    if (!part.size || part.size <= 0) return;
    const ch = this._channelForActiveProfile(acc);
    if (!ch || !ch.id || !ch.hash) return;
    const ref = { type: 'channel', id: ch.id, hash: ch.hash };
    const name = part.cx ? `${crypto.randomBytes(8).toString('hex')}.tbd` : `${node.path.split('/').pop()}${node.parts.length > 1 ? `.part${String(partIdx + 1).padStart(3, '0')}` : ''}`;
    const envio = acc.tg.novoEnvio({
      nome: name,
      tamanho: part.size,
      ref,
      cifrar: null, // readRawRange keeps existing AES-256-CTR bytes intact
      paralelo: 2,
      chunkDelayMs: CHUNK_DELAY_MS,
    });
    const ac = new AbortController();
    try {
      for await (const buf of this.e.tg.readRawRange(part, 0, part.size - 1, ac.signal)) {
        if (acc._stop || acc._gen !== myGen) { ac.abort(); envio.cancelar(); return; }
        await envio.escrever(buf);
      }
      if (acc._stop || acc._gen !== myGen) { ac.abort(); envio.cancelar(); return; }
      const caption = part.cx ? '🔒 TB Drive Backup (encrypted)' : `🛡️ Backup: ${node.path}`;
      const res = await envio.concluir(caption);
      this._setCopyForAccount(part, acc.id, { msgId: res.msgId, size: res.size, chat: ref });
      this.index.changed();
      this.log(`[Backup · ${ch.title || acc.channel?.title || ''}] Synced: ${node.path}${node.parts.length > 1 ? ` (part ${partIdx + 1})` : ''}`);
    } catch (e) {
      ac.abort();
      envio.cancelar();
      throw e;
    }
  }

  async _backupIndexSafe(acc, myGen = acc._gen) {
    if (acc._stop || acc._gen !== myGen) return;
    try {
      const pid = (this._activeProfile() && this._activeProfile().id) || 'default';
      const encIdx = this.config.cifrarIndice !== false && !!acc.tg.chave;
      // Never leak a plaintext index to backup while the encryption vault is still locked.
      if (this.config.cifrarIndice !== false && this.index.meta.cifra && !acc.tg.chave) return;
      const oldIds = this._indexMsgIdsFor(acc, pid);
      const res = typeof acc.tg.backupIndexRedundant === 'function'
        ? await acc.tg.backupIndexRedundant(this.index.toJSON(), encIdx, 3)
        : { msgId: await acc.tg.backupIndex(this.index.toJSON(), encIdx), msgIds: [] };
      const id = res.msgId;
      const newIds = Array.isArray(res.msgIds) && res.msgIds.length ? res.msgIds : (id ? [id] : []);
      acc._lastIndexRev = this.index.rev;
      acc._lastIndexProfile = pid;
      this._setIndexMsgFor(acc, pid, id, newIds);
      this._persistAccountsToConfig();
      const ch = this._channelForActiveProfile(acc);
      const keep = new Set(newIds);
      const toDelete = oldIds.filter((x) => Number.isInteger(x) && !keep.has(x));
      if (toDelete.length) await acc.tg.deleteMessages(toDelete, ch ? { type: 'channel', id: ch.id, hash: ch.hash } : null).catch(() => {});
    } catch {}
  }

  /** Deletes replicated backup messages when items are explicitly permanently deleted. */
  async deleteBackupCopies(parts) {
    if (!parts || !parts.length) return;
    for (const acc of this.accounts) {
      if (!acc.tg || !acc.health.ok) continue;
      const ids = [];
      for (const pt of parts) {
        const c = this._getCopyForAccount(pt, acc.id);
        if (c && Number.isInteger(c.msgId)) ids.push(c.msgId);
      }
      if (ids.length) {
        const ch = this._channelForActiveProfile(acc) || acc.channel;
        await acc.tg.deleteMessages(ids, ch ? { type: 'channel', id: ch.id, hash: ch.hash } : null).catch(() => {});
      }
    }
  }

  /** Streams a part from Main, automatically failing over across all healthy Backup accounts if Main fails. */
  async *readWithFailover(part, start, end, signal, initialParallel = null) {
    if (this.e.tg && !this.failoverActive && !part.needsMainRestore && this.mainHealth.ok !== false) {
      try {
        yield* this.e.tg.readRange(part, start, end, signal, false, initialParallel);
        return;
      } catch (e) {
        if (signal && signal.aborted) return;
        const m = String(e.errorMessage || e.message || '');
        if (/CHANNEL_INVALID|CHANNEL_PRIVATE/.test(m)) {
          this.mainHealth = { status: 'error', ok: false, fatal: true, channelDeleted: true, reason: 'Main channel was deleted on Telegram!' };
          this.checkHealth().catch(() => {});
        }
      }
    }
    // Try every connected/healthy backup that has this part
    for (const acc of this.accounts) {
      if (!acc.tg) continue;
      const bCopy = this._getCopyForAccount(part, acc.id);
      if (!bCopy || !bCopy.msgId) continue;
      if (this.e.tg && this.e.tg.chave) acc.tg.chave = this.e.tg.chave;
      const backupPart = { msgId: bCopy.msgId, size: bCopy.size || part.size, chat: bCopy.chat, cx: part.cx };
      try {
        yield* acc.tg.readRange(backupPart, start, end, signal, false, initialParallel);
        return;
      } catch (e) {
        if (signal && signal.aborted) return;
      }
    }
    if (this.e.tg && !part.needsMainRestore) {
      // Last attempt on main in case mainHealth was transiently unknown
      yield* this.e.tg.readRange(part, start, end, signal, false, initialParallel);
      return;
    }
    throw Object.assign(new Error('File unavailable on Main and no Backup copy exists.'), { code: 'ENOENT' });
  }
}

module.exports = { BackupManager, BACKUP_CHANNEL_TITLE };
