'use strict';
// Bounded LRU disk cache for progressive streaming & instant playback (raw/encrypted 1 MB chunks).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB bounded LRU cap

class StreamCache {
  constructor(dir, limitBytes = DEFAULT_LIMIT_BYTES) {
    this.dir = dir;
    this.limit = Math.max(256 * 1024 * 1024, Number(limitBytes) || DEFAULT_LIMIT_BYTES);
    this.total = 0;
    this.items = new Map(); // filename -> { size, at }
    this.aliases = new Map(); // partKey -> uploadKey
    this._aliasFile = path.join(dir, 'aliases.json');
    this._trimming = false;
    this._aliasTimer = null;
    this.ready = this._load();
  }

  async _load() {
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      try {
        const raw = JSON.parse(await fsp.readFile(this._aliasFile, 'utf8'));
        if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw)) this.aliases.set(k, v);
        }
      } catch {}
      const names = await fsp.readdir(this.dir).catch(() => []);
      for (const name of names) {
        if (!name.endsWith('.bin')) continue;
        try {
          const st = await fsp.stat(path.join(this.dir, name));
          this.items.set(name, { size: st.size, at: st.mtimeMs || Date.now() });
          this.total += st.size;
        } catch {}
      }
      if (this.total > this.limit) await this._trim();
    } catch {}
  }

  _keyHash(key) {
    return crypto.createHash('sha1').update(String(key)).digest('hex');
  }

  _fileName(key, offset) {
    return `${this._keyHash(key)}_${offset}.bin`;
  }

  _saveAliasesSoon() {
    clearTimeout(this._aliasTimer);
    this._aliasTimer = setTimeout(() => {
      const obj = Object.fromEntries([...this.aliases.entries()].slice(-2000));
      fsp.writeFile(this._aliasFile, JSON.stringify(obj)).catch(() => {});
    }, 500);
    if (this._aliasTimer.unref) this._aliasTimer.unref();
  }

  alias(partKey, uploadKey) {
    if (!partKey || !uploadKey) return;
    this.aliases.set(partKey, uploadKey);
    this._saveAliasesSoon();
  }

  _candidates(key, offset) {
    const names = [this._fileName(key, offset)];
    const aliased = this.aliases.get(key);
    if (aliased) names.push(this._fileName(aliased, offset));
    return names;
  }

  async has(key, offset) {
    await this.ready;
    return this._candidates(key, offset).some((n) => this.items.has(n));
  }

  async read(key, offset) {
    await this.ready;
    for (const name of this._candidates(key, offset)) {
      const it = this.items.get(name);
      if (!it) continue;
      try {
        const buf = await fsp.readFile(path.join(this.dir, name));
        it.at = Date.now();
        return buf;
      } catch {
        this.items.delete(name);
        this.total = Math.max(0, this.total - it.size);
      }
    }
    return null;
  }

  async write(key, offset, buf) {
    if (!buf || !buf.length) return;
    await this.ready;
    const name = this._fileName(key, offset);
    if (this.items.has(name)) {
      this.items.get(name).at = Date.now();
      return;
    }
    const tmp = path.join(this.dir, `${name}.${crypto.randomBytes(3).toString('hex')}.tmp`);
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, path.join(this.dir, name));
      this.items.set(name, { size: buf.length, at: Date.now() });
      this.total += buf.length;
      if (this.total > this.limit) await this._trim();
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async _trim() {
    if (this._trimming) return;
    this._trimming = true;
    try {
      const target = this.limit * 0.85;
      const ordered = [...this.items.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [name, it] of ordered) {
        if (this.total <= target) break;
        this.items.delete(name);
        this.total = Math.max(0, this.total - it.size);
        await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
      }
    } finally {
      this._trimming = false;
    }
  }

  async clear() {
    await this.ready;
    clearTimeout(this._aliasTimer);
    this.aliases.clear();
    const files = await fsp.readdir(this.dir).catch(() => []);
    await Promise.all(files.map((f) => fsp.rm(path.join(this.dir, f), { recursive: true, force: true }).catch(() => {})));
    this.items.clear();
    this.total = 0;
  }

  info() {
    return { files: this.items.size, bytes: this.total, limit: this.limit };
  }
}

module.exports = { StreamCache, DEFAULT_LIMIT_BYTES };
