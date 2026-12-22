'use strict';
// Monta o servidor WebDAV local como letra de unidade.
// Modo principal: rclone + WinFsp (rápido, com cache, sem limite de tamanho).
// Modo reserva: cliente WebDAV nativo do Windows (net use) — limite de 50 MB por arquivo.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REG_MOUNT2 = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2\\';
const PID_FILE = path.join(os.tmpdir(), 'tbdrive-rclone.pid');

function runHidden(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
}

function notifyShellRefresh(letter) {
  const ev = letter ? `[TBNative]::SHChangeNotify(0x80, 5, '${letter}:\\\\', $null); [TBNative]::SHChangeNotify(0x400, 0, $null, $null); ` : '';
  const ps = `$src='using System; using System.Runtime.InteropServices; public class TBNative { [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern void SHChangeNotify(int e, uint f, string a, string b); }'; Add-Type -TypeDefinition $src; ${ev}[TBNative]::SHChangeNotify(0x4000, 0, $null, $null); [TBNative]::SHChangeNotify(0x08000000, 0, $null, $null)`;
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, stdio: 'ignore', detached: true });
    p.unref();
  } catch {}
}

// Remove Explorer recent shortcuts created by browsing the mounted drive (e.g. "TB Drive (server) (T).lnk"),
// so a dead drive does not stay pinned in Quick Access after unmount.
async function cleanupRecentDriveLinks(letter) {
  if (!letter) return;
  const dir = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Recent');
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return; }
  const needle = `${letter}:\\`;
  for (const name of names) {
    if (!/\.lnk$/i.test(name) || !/^TB Drive/i.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const buf = await fs.promises.readFile(full);
      if (buf.toString('latin1').includes(needle)) await fs.promises.rm(full, { force: true }).catch(() => {});
    } catch {}
  }
}

async function cleanupAfterUnmount(letter, label) {
  if (label) await runHidden('reg', ['delete', REG_MOUNT2 + '##server#' + label, '/f']);
  if (letter) {
    await cleanupRecentDriveLinks(letter);
    await runHidden('reg', ['delete', REG_MOUNT2 + letter, '/f']);
    await runHidden('reg', ['delete', 'HKCU\\Network\\' + letter, '/f']);
  }
  notifyShellRefresh(letter);
}

async function cleanupStaleShell(letter) {
  // Legacy network-mode mounts left "##server#<label>" entries behind in This PC > Network locations.
  // This only runs at startup / after unmount, when no TB Drive mount is supposed to be alive.
  await runHidden('reg', ['delete', REG_MOUNT2 + '##server#TBDriveTest', '/f']);
  await runHidden('reg', ['delete', REG_MOUNT2 + '##server#TB Drive', '/f']);
  const letters = new Set([String(letter || 'T').toUpperCase(), 'T', 'Z']);
  let removedLetter = null;
  for (const L of letters) {
    let alive = false;
    try { alive = await driveExists(L); } catch {}
    if (alive) continue;
    await cleanupRecentDriveLinks(L);
    await runHidden('reg', ['delete', REG_MOUNT2 + L, '/f']);
    await runHidden('reg', ['delete', 'HKCU\\Network\\' + L, '/f']);
    if (!removedLetter) removedLetter = L;
  }
  notifyShellRefresh(removedLetter);
}

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
  fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * O rclone cria uma pasta de cache por montagem (o endereço muda a cada vez), e as antigas nunca eram
 * reaproveitadas: em versões anteriores isso enchia o disco C:. Apaga as pastas antigas que não têm
 * nenhum envio pendente ("Dirty"). Devolve {apagados, bytes, mantidas}.
 */
async function limparCacheAntigo(cacheDir, manter) {
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), dados = path.join(cacheDir, 'vfs');
  let pastas = [];
  try { pastas = await fsp.readdir(dados); } catch { return r; }
  const tamanho = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const temPendente = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of pastas) {
    if (manter && p === manter) continue;
    if (await temPendente(path.join(meta, p))) { r.mantidas++; continue; }
    r.bytes += await tamanho(path.join(dados, p));
    await fsp.rm(path.join(dados, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.apagados++;
  }
  return r;
}

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.label = null;
  }

  _writePidFile(pid, letter, label) {
    try { fs.writeFileSync(PID_FILE, JSON.stringify({ pid, letter, label })); } catch {}
  }

  _clearPidFile(pid) {
    try {
      if (!fs.existsSync(PID_FILE)) return;
      const info = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
      if (!pid || !info || info.pid === pid) fs.rmSync(PID_FILE, { force: true });
    } catch { try { fs.rmSync(PID_FILE, { force: true }); } catch {} }
  }

  /** Cleans stale mounts/Explorer entries left behind by a crash, force-close or old network-mode versions. */
  async limparResiduos(letter) {
    try {
      if (fs.existsSync(PID_FILE)) {
        const info = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
        if (info && info.pid) {
          const tl = await this._run('tasklist', ['/FI', `PID eq ${info.pid}`, '/FO', 'CSV', '/NH']);
          if (/rclone\.exe/i.test(tl.out)) await this._run('taskkill', ['/PID', String(info.pid), '/T', '/F']);
        }
        try { fs.rmSync(PID_FILE, { force: true }); } catch {}
        if (info && info.letter) {
          const L = String(info.letter).toUpperCase();
          for (let i = 0; i < 15; i++) {
            if (!(await driveExists(L))) break;
            await sleep(200);
          }
          let stillAlive = false;
          try { stillAlive = await driveExists(L); } catch {}
          if (!stillAlive) await cleanupAfterUnmount(L, info.label);
        }
      }
    } catch {}
    await cleanupStaleShell(letter);
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ letter, port, token, label, cacheSizeGB, comCache }) {
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    this.label = label || 'TB Drive';
    await this.limparResiduos(letter).catch(() => {});
    if (await driveExists(letter)) throw new Error(`Drive ${letter}: is already in use. Pick another one.`);
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, port, token, label, cacheSizeGB, comCache });
    if (!winfspInstalled()) this.log('WinFsp not found — using the native Windows mode (50 MB limit per file).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    // rclone buffers upload metadata in a temp folder. Without --temp-dir it uses the Windows temp
    // folder on C:, which can hold gigabytes during large copies. Keep it next to the cache and clear leftovers.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    try { fs.rmSync(tmpRclone, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      // Default: direct streaming to Telegram (no local disk cache); full cache only when explicitly enabled.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 5}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=5s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=4M',
      '--vfs-read-chunk-size-limit=16M',
      '--vfs-read-ahead=16M',
      '--vfs-cache-poll-interval=15s',
      '--buffer-size=16M',
      '--dir-cache-time=3s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=8',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'TB Drive'}`,
      '--vfs-links',
      '-o', 'FileSystemName=TBDrive',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone at', `${letter}:`, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone },
    });
    this.proc = proc;
    this._writePidFile(proc.pid, letter, label || 'TB Drive');
    let lastErr = '';
    // avisos normais do modo direto (o Windows tenta reservar o tamanho do arquivo antes de copiar)
    const RUIDO = /can't change size without --vfs-cache-mode|ReadAt: Can't read and write to file without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc === proc) {
        this.proc = null; this.mode = null; this.letter = null; this.label = null;
        this._clearPidFile(proc.pid);
        if (this.onUnexpectedExit) this.onUnexpectedExit(code);
        cleanupAfterUnmount(letter, label || 'TB Drive').catch(() => {});
      }
    });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await driveExists(letter)) { this.mode = 'rclone'; this.letter = letter; return { mode: 'rclone', letter }; }
      await sleep(500);
    }
    await this.unmount();
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async _mountNetUse({ letter, port }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Native mode failed (net use): ' + r.out.trim() + '\nInstall WinFsp (winfsp.dev) for full mode.');
    this.mode = 'netuse'; this.letter = letter;
    return { mode: 'netuse', letter };
  }

  async unmount() {
    const letter = this.letter;
    const mode = this.mode;
    const label = this.label || 'TB Drive';
    if (mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this._clearPidFile(p.pid);
      try { p.kill(); } catch {}
      // garante que o processo saiu (o WinFsp desmonta junto)
      await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    }
    this.mode = null; this.letter = null; this.label = null;
    if (letter) {
      for (let i = 0; i < 15; i++) {
        if (!(await driveExists(letter))) break;
        await sleep(200);
      }
      // Always remove stale Explorer/Quick Access hints after the letter is gone.
      let stillAlive = false;
      try { stillAlive = await driveExists(letter); } catch {}
      if (!stillAlive) await cleanupAfterUnmount(letter, label);
    }
  }
}

module.exports = { Mounter, winfspInstalled, freeLetters, driveExists, limparCacheAntigo, cleanupStaleShell, cleanupAfterUnmount, notifyShellRefresh };
