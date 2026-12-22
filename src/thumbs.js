'use strict';
// Persistent disk cache for photo & video thumbnails (dados/thumbs/<sha1>.jpg).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

class ThumbCache {
  constructor(dir) {
    this.dir = dir;
    this._ready = fsp.mkdir(dir, { recursive: true }).catch(() => {});
  }

  keyOf(node) {
    const pt = node && node.parts && node.parts[0];
    if (pt && pt.msgId) {
      const ch = pt.chat ? `${pt.chat.type}${pt.chat.id || ''}` : 'tdc';
      return crypto.createHash('sha1').update(`${ch}:${pt.msgId}:${node.size || 0}`).digest('hex');
    }
    const raw = `${node.path}|${node.size || 0}|${node.mtime || 0}`;
    return crypto.createHash('sha1').update(raw).digest('hex');
  }

  filePath(node) {
    return path.join(this.dir, this.keyOf(node) + '.jpg');
  }

  async read(node) {
    await this._ready;
    try {
      return await fsp.readFile(this.filePath(node));
    } catch {
      return null;
    }
  }

  async saveBuffer(node, buf) {
    if (!buf || !buf.length) return false;
    await this._ready;
    const dst = this.filePath(node);
    const tmp = dst + '.tmp.' + crypto.randomBytes(4).toString('hex');
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, dst);
      return true;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  }

  async clear() {
    await this._ready;
    try {
      const files = await fsp.readdir(this.dir).catch(() => []);
      await Promise.all(files.map((f) => fsp.rm(path.join(this.dir, f), { recursive: true, force: true }).catch(() => {})));
    } catch {}
  }

  async saveDataUrl(node, dataUrl) {
    const m = /^data:image\/(?:jpeg|jpg|png|webp);base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!m) return false;
    const buf = Buffer.from(m[1], 'base64');
    if (!buf.length || buf.length > 2 * 1024 * 1024) return false;
    return this.saveBuffer(node, buf);
  }
}

module.exports = { ThumbCache };
