'use strict';
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_REPO = 'rubel0-dev/TB-Drive';
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/**
 * Parses a version string like "v1.0.2" or "1.0.2-beta.1" into comparable parts.
 */
function parseVersion(ver) {
  const clean = String(ver || '').trim().replace(/^v/i, '');
  const [core, pre = ''] = clean.split('-', 2);
  const nums = core.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  while (nums.length < 3) nums.push(0);
  return { nums: nums.slice(0, 4), pre };
}

/**
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const av = pa.nums[i] || 0;
    const bv = pb.nums[i] || 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre !== pb.pre) return pa.pre > pb.pre ? 1 : -1;
  return 0;
}

function isAllowedGitHubUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && (ALLOWED_HOSTS.has(u.hostname) || u.hostname.endsWith('.githubusercontent.com'));
  } catch {
    return false;
  }
}

function selectWindowsAsset(assets, isPortable) {
  const list = (Array.isArray(assets) ? assets : []).filter(
    (a) => a && typeof a.name === 'string' && /\.exe$/i.test(a.name) && isAllowedGitHubUrl(a.browser_download_url)
  );
  if (!list.length) return null;
  if (isPortable) {
    return list.find((a) => /portable/i.test(a.name)) || list.find((a) => !/setup/i.test(a.name)) || list[0];
  }
  return list.find((a) => /setup/i.test(a.name)) || list.find((a) => !/portable/i.test(a.name)) || list[0];
}

function requestStream(url, headers = {}, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (!isAllowedGitHubUrl(url)) return reject(new Error('Blocked non-GitHub download URL.'));
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'TB-Drive-Updater/1.0',
          ...headers,
        },
        timeout: 20000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('Too many redirects while contacting GitHub.'));
          const nextUrl = new URL(res.headers.location, url).toString();
          return requestStream(nextUrl, headers, redirectsLeft - 1).then(resolve, reject);
        }
        if (status < 200 || status >= 300) {
          let errBody = '';
          res.on('data', (d) => { if (errBody.length < 512) errBody += d.toString('utf8'); });
          res.on('end', () => reject(new Error(`GitHub returned HTTP ${status}${errBody ? ': ' + errBody.slice(0, 120) : ''}`)));
          return;
        }
        resolve(res);
      }
    );
    req.on('timeout', () => req.destroy(new Error('Connection to GitHub timed out.')));
    req.on('error', reject);
  });
}

function headRedirectLocation(url) {
  return new Promise((resolve, reject) => {
    if (!isAllowedGitHubUrl(url)) return reject(new Error('Blocked non-GitHub URL.'));
    const req = https.get(url, { headers: { 'User-Agent': 'TB-Drive-Updater/1.0' }, timeout: 15000 }, (res) => {
      res.resume();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(new URL(res.headers.location, url).toString());
      }
      reject(new Error(`GitHub returned HTTP ${res.statusCode || 0}`));
    });
    req.on('timeout', () => req.destroy(new Error('Connection to GitHub timed out.')));
    req.on('error', reject);
  });
}

async function fetchLatestReleaseWeb(repo = DEFAULT_REPO) {
  const loc = await headRedirectLocation(`https://github.com/${repo}/releases/latest`);
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
  if (!m) throw new Error('No published release found on GitHub.');
  const tag = decodeURIComponent(m[1]);
  const res = await requestStream(`https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`, {
    Accept: 'text/html',
  });
  const chunks = [];
  let total = 0;
  for await (const c of res) {
    total += c.length;
    if (total > 1024 * 1024) break;
    chunks.push(c);
  }
  const html = Buffer.concat(chunks).toString('utf8');
  const assets = [];
  const seen = new Set();
  const re = /href="([^"]*\/releases\/download\/[^"]+\.exe)"/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const dlUrl = new URL(match[1], 'https://github.com').toString();
    if (seen.has(dlUrl)) continue;
    seen.add(dlUrl);
    const name = decodeURIComponent(dlUrl.split('/').pop() || '');
    assets.push({ name, browser_download_url: dlUrl });
  }
  return {
    tag_name: tag,
    name: `TB Drive ${tag}`,
    html_url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    body: '',
    published_at: null,
    assets,
  };
}

async function fetchLatestRelease(repo = DEFAULT_REPO) {
  try {
    const res = await requestStream(`https://api.github.com/repos/${repo}/releases/latest`, {
      Accept: 'application/vnd.github+json',
    });
    const chunks = [];
    let total = 0;
    for await (const c of res) {
      total += c.length;
      if (total > 1024 * 1024) throw new Error('GitHub release metadata response was unexpectedly large.');
      chunks.push(c);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || !data.tag_name) throw new Error('No published release found on GitHub.');
    return data;
  } catch (apiErr) {
    // Fallback to github.com web redirect when api.github.com hits shared-IP 403 rate limits
    try {
      return await fetchLatestReleaseWeb(repo);
    } catch {
      throw apiErr;
    }
  }
}

function hasPeHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    const read = fs.readSync(fd, buf, 0, 2, 0);
    return read === 2 && buf[0] === 0x4d && buf[1] === 0x5a; // "MZ"
  } finally {
    fs.closeSync(fd);
  }
}

class AppUpdater {
  constructor({
    currentVersion,
    repo = DEFAULT_REPO,
    isPortable = false,
    downloadDir = null,
    onChange = () => {},
    fetchRelease = fetchLatestRelease,
    streamDownload = requestStream,
  }) {
    this.currentVersion = String(currentVersion || '0.0.0').replace(/^v/i, '');
    this.repo = repo;
    this.isPortable = !!isPortable;
    this.downloadDir = downloadDir || path.join(os.tmpdir(), 'tb-drive-updates');
    this.onChange = onChange;
    this.fetchRelease = fetchRelease;
    this.streamDownload = streamDownload;
    this._checking = null;
    this._downloading = null;
    this.state = {
      status: 'idle', // idle | checking | available | up-to-date | downloading | ready | error
      currentVersion: this.currentVersion,
      latestVersion: null,
      releaseName: null,
      releaseUrl: `https://github.com/${this.repo}/releases`,
      notes: '',
      publishedAt: null,
      assetName: null,
      assetUrl: null,
      totalBytes: 0,
      downloadedBytes: 0,
      percent: 0,
      downloadedPath: null,
      isPortable: this.isPortable,
      dismissedVersion: null,
      lastCheckedAt: null,
      error: null,
    };
  }

  getState() {
    return { ...this.state };
  }

  _emit(patch = {}) {
    this.state = { ...this.state, ...patch };
    try { this.onChange(this.getState()); } catch {}
    return this.getState();
  }

  dismiss() {
    return this._emit({ dismissedVersion: this.state.latestVersion });
  }

  async check({ silent = false } = {}) {
    if (this._downloading) return this.getState();
    if (this._checking) return this._checking;
    this._checking = (async () => {
      if (!silent) this._emit({ status: 'checking', error: null });
      try {
        const rel = await this.fetchRelease(this.repo);
        const latestVersion = String(rel.tag_name || '').replace(/^v/i, '');
        const asset = selectWindowsAsset(rel.assets, this.isPortable);
        const hasNewer = compareVersions(latestVersion, this.currentVersion) > 0;
        const releaseUrl = isAllowedGitHubUrl(rel.html_url)
          ? rel.html_url
          : `https://github.com/${this.repo}/releases`;

        if (!hasNewer) {
          return this._emit({
            status: 'up-to-date',
            latestVersion,
            releaseName: rel.name || `v${latestVersion}`,
            releaseUrl,
            notes: String(rel.body || '').trim(),
            publishedAt: rel.published_at || null,
            assetName: asset ? asset.name : null,
            assetUrl: asset ? asset.browser_download_url : null,
            totalBytes: asset ? Number(asset.size) || 0 : 0,
            lastCheckedAt: Date.now(),
            error: null,
          });
        }

        const alreadyReady =
          this.state.downloadedPath &&
          this.state.latestVersion === latestVersion &&
          fs.existsSync(this.state.downloadedPath);

        return this._emit({
          status: alreadyReady ? 'ready' : 'available',
          latestVersion,
          releaseName: rel.name || `v${latestVersion}`,
          releaseUrl,
          notes: String(rel.body || '').trim(),
          publishedAt: rel.published_at || null,
          assetName: asset ? asset.name : null,
          assetUrl: asset ? asset.browser_download_url : null,
          totalBytes: asset ? Number(asset.size) || 0 : 0,
          downloadedBytes: alreadyReady ? (Number(asset?.size) || this.state.downloadedBytes) : 0,
          percent: alreadyReady ? 100 : 0,
          downloadedPath: alreadyReady ? this.state.downloadedPath : null,
          dismissedVersion: silent ? this.state.dismissedVersion : null,
          lastCheckedAt: Date.now(),
          error: null,
        });
      } catch (e) {
        if (silent) return this.getState();
        return this._emit({
          status: 'error',
          lastCheckedAt: Date.now(),
          error: e.message || 'Could not check for updates.',
        });
      } finally {
        this._checking = null;
      }
    })();
    return this._checking;
  }

  async download() {
    if (this._downloading) return this._downloading;
    if (!this.state.assetUrl || !this.state.assetName) {
      await this.check();
    }
    if (!this.state.assetUrl || !this.state.assetName) {
      throw new Error('No downloadable Windows installer was found in the latest GitHub Release.');
    }
    if (this.state.status === 'ready' && this.state.downloadedPath && fs.existsSync(this.state.downloadedPath)) {
      return this.getState();
    }

    this._downloading = (async () => {
      fs.mkdirSync(this.downloadDir, { recursive: true });
      const safeName = path.basename(this.state.assetName).replace(/[^a-zA-Z0-9._-]/g, '_');
      const finalPath = path.join(this.downloadDir, safeName);
      const partPath = `${finalPath}.part`;
      try { fs.rmSync(partPath, { force: true }); } catch {}

      this._emit({
        status: 'downloading',
        downloadedBytes: 0,
        percent: 0,
        downloadedPath: null,
        error: null,
      });

      try {
        const res = await this.streamDownload(this.state.assetUrl, {
          Accept: 'application/octet-stream',
        });
        const expectedTotal = Number(res.headers['content-length']) || this.state.totalBytes || 0;
        let received = 0;
        let lastEmitAt = 0;

        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(partPath);
          res.on('data', (chunk) => {
            received += chunk.length;
            const now = Date.now();
            if (now - lastEmitAt >= 120) {
              lastEmitAt = now;
              const pct = expectedTotal ? Math.min(99, Math.round((received / expectedTotal) * 100)) : 0;
              this._emit({
                status: 'downloading',
                totalBytes: expectedTotal,
                downloadedBytes: received,
                percent: pct,
              });
            }
          });
          res.on('error', (err) => { ws.destroy(); reject(err); });
          ws.on('error', (err) => { res.destroy(); reject(err); });
          ws.on('finish', resolve);
          res.pipe(ws);
        });

        if (expectedTotal && received !== expectedTotal) {
          throw new Error(`Incomplete download (${received} of ${expectedTotal} bytes).`);
        }
        if (!hasPeHeader(partPath)) {
          throw new Error('Downloaded file is not a valid Windows executable (.exe).');
        }

        try { fs.rmSync(finalPath, { force: true }); } catch {}
        fs.renameSync(partPath, finalPath);

        return this._emit({
          status: 'ready',
          totalBytes: expectedTotal || received,
          downloadedBytes: received,
          percent: 100,
          downloadedPath: finalPath,
          error: null,
        });
      } catch (e) {
        try { fs.rmSync(partPath, { force: true }); } catch {}
        this._emit({
          status: 'error',
          error: e.message || 'Update download failed.',
        });
        throw e;
      } finally {
        this._downloading = null;
      }
    })();
    return this._downloading;
  }
}

module.exports = {
  AppUpdater,
  DEFAULT_REPO,
  compareVersions,
  parseVersion,
  selectWindowsAsset,
  isAllowedGitHubUrl,
};
