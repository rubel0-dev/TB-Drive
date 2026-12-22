'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const { getCountries, getCountryCallingCode } = require('libphonenumber-js');
const { spawn, execFile } = require('child_process');
const { winfspInstalled } = require('./src/mount');
const { AppUpdater } = require('./src/updater');

// The public build ships without an app key, so it keeps its own data folder: it can sit next
// to the personal build without sharing settings, login or index. This must run BEFORE the
// single-instance lock, because that lock is keyed on the userData path.
const VARIANTE = require('./package.json').variant;
if (VARIANTE === 'public') app.setPath('userData', app.getPath('userData') + '-public');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dataDir = portableDir ? path.join(portableDir, 'TBDrive-dados') : path.join(app.getPath('userData'), 'dados');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');
const lastAuthFile = path.join(dataDir, 'config.json.last-auth');
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone.exe') : path.join(__dirname, 'vendor', 'rclone.exe');
const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config com segredos cifrados (safeStorage / DPAPI do Windows) ----------
// Login salvo à prova de falhas:
//  - segredos cifrados pelo Windows (DPAPI, só este usuário deste PC abre);
//  - se o DPAPI não estiver disponível, cifra com uma chave local (AES-256-GCM) em vez de texto puro;
//  - se a decifragem falhar uma vez, o valor original é mantido no arquivo (o login não se perde);
//  - cópia de segurança (config.json.bak) usada se o config.json corromper (ex.: queda de energia).
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
const naoLidos = {}; // segredos que não consegui decifrar: preservados como estavam
// Registro em arquivo (dados\registro.log) — ajuda a entender problemas sem precisar de console.
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function chaveLocal() {
  const p = path.join(dataDir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k);
  return k;
}
function cifrarLocal(v) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveLocal(), iv);
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function cifrarSegredo(v) {
  if (safeStorage.isEncryptionAvailable()) return safeStorage.encryptString(v).toString('base64');
  return cifrarLocal(v);
}
function decifrarSegredo(enc) {
  if (enc.startsWith('l1:')) {
    const b = Buffer.from(enc.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', chaveLocal(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
  return safeStorage.decryptString(Buffer.from(enc, 'base64'));
}
function lerSegredoComFallback(primaryEnc, fallbackEnc, label) {
  if (primaryEnc) {
    try { return { value: decifrarSegredo(primaryEnc), ok: true }; }
    catch (e) { registrar(`${label}: primary decrypt failed (${e.message})`); }
  }
  if (fallbackEnc) {
    try {
      const value = decifrarSegredo(fallbackEnc);
      registrar(`${label}: recovered from local encrypted backup`);
      return { value, ok: true };
    } catch (e) {
      registrar(`${label}: backup decrypt failed (${e.message})`);
    }
  }
  return { value: '', ok: false };
}

function writeFileAtomicSync(targetPath, text) {
  const tmp = `${targetPath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, text, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, targetPath);
}

let configReadUnrecoverable = false;
function lerArquivoConfig() {
  configReadUnrecoverable = false;
  let mainExistedNonEmpty = false;
  for (const f of [configFile, configFile + '.bak', lastAuthFile]) {
    try {
      const rawTxt = fs.readFileSync(f, 'utf8').replace(/\0+$/g, '').trim();
      if (!rawTxt) {
        if (f === configFile && fs.existsSync(f)) mainExistedNonEmpty = true;
        continue;
      }
      const j = JSON.parse(rawTxt);
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Invalid config object');
      if (f !== configFile) {
        registrar(`${path.basename(configFile)} unreadable: restored from ${path.basename(f)}`);
        try { writeFileAtomicSync(configFile, JSON.stringify(j, null, 2)); } catch {}
      }
      return j;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        if (f === configFile) mainExistedNonEmpty = true;
        registrar(`${path.basename(f)} unreadable: ${e.message}`);
      }
    }
  }
  if (mainExistedNonEmpty) {
    configReadUnrecoverable = true;
    try { fs.copyFileSync(configFile, `${configFile}.corrupt-${Date.now()}`); } catch {}
  }
  return {};
}

function safeAppPath(name) {
  try { return app.getPath(name); } catch { return ''; }
}

function loadConfig() {
  const raw = lerArquivoConfig();
  const cfg = { ...raw };
  registrar(`--- Starting v${app.getVersion()} (${app.isPackaged ? 'installed' : 'dev'}) data=${dataDir} encryption=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc'] || raw[k + 'LocalEnc']) {
      const res = lerSegredoComFallback(raw[k + 'Enc'], raw[k + 'LocalEnc'], k);
      if (res.ok) { cfg[k] = res.value; registrar(`${k}: read (${cfg[k].length})`); }
      else { cfg[k] = ''; if (raw[k + 'Enc']) naoLidos[k] = raw[k + 'Enc']; }
      delete cfg[k + 'Enc'];
      delete cfg[k + 'LocalEnc'];
    } else if (raw[k]) registrar(`${k}: in plain text (will be encrypted)`);
  }
  if (raw.backupSessionEnc || raw.backupSessionLocalEnc) {
    const res = lerSegredoComFallback(raw.backupSessionEnc, raw.backupSessionLocalEnc, 'backupSession');
    if (res.ok) cfg.backupSession = res.value;
    else { cfg.backupSession = ''; if (raw.backupSessionEnc) naoLidos.backupSession = raw.backupSessionEnc; }
    delete cfg.backupSessionEnc;
    delete cfg.backupSessionLocalEnc;
  }
  if (Array.isArray(raw.backups)) {
    cfg.backups = raw.backups.map((b) => {
      if (!b || typeof b !== 'object') return b;
      const copy = { ...b };
      if (copy.sessionEnc || copy.sessionLocalEnc) {
        const res = lerSegredoComFallback(copy.sessionEnc, copy.sessionLocalEnc, `backup ${copy.id || ''}`);
        if (res.ok) copy.session = res.value;
        else { copy.session = ''; if (copy.sessionEnc) copy._unreadSessionEnc = copy.sessionEnc; }
        delete copy.sessionEnc;
        delete copy.sessionLocalEnc;
      }
      return copy;
    });
  }
  if (raw.demotedMain && typeof raw.demotedMain === 'object') {
    const dm = { ...raw.demotedMain };
    if (dm.sessionEnc || dm.sessionLocalEnc) {
      const res = lerSegredoComFallback(dm.sessionEnc, dm.sessionLocalEnc, 'demotedMain');
      if (res.ok) dm.session = res.value;
      else { dm.session = ''; if (dm.sessionEnc) dm._unreadSessionEnc = dm.sessionEnc; }
      delete dm.sessionEnc;
      delete dm.sessionLocalEnc;
    }
    cfg.demotedMain = dm;
  }
  return cfg;
}
function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k]) {
      out[k + 'Enc'] = cifrarSegredo(out[k]);
      if (safeStorage.isEncryptionAvailable()) out[k + 'LocalEnc'] = cifrarLocal(out[k]);
      delete naoLidos[k];
    } else if (naoLidos[k]) {
      out[k + 'Enc'] = naoLidos[k];
    } else {
      delete out[k + 'Enc'];
      delete out[k + 'LocalEnc'];
    }
    delete out[k];
  }
  if (out.backupSession) {
    out.backupSessionEnc = cifrarSegredo(out.backupSession);
    if (safeStorage.isEncryptionAvailable()) out.backupSessionLocalEnc = cifrarLocal(out.backupSession);
    delete naoLidos.backupSession;
  } else if (naoLidos.backupSession) {
    out.backupSessionEnc = naoLidos.backupSession;
  } else {
    delete out.backupSessionEnc;
    delete out.backupSessionLocalEnc;
  }
  delete out.backupSession;
  if (Array.isArray(out.backups)) {
    out.backups = out.backups.map((b) => {
      if (!b || typeof b !== 'object') return b;
      const copy = { ...b };
      if (copy.session) {
        copy.sessionEnc = cifrarSegredo(copy.session);
        if (safeStorage.isEncryptionAvailable()) copy.sessionLocalEnc = cifrarLocal(copy.session);
        delete copy._unreadSessionEnc;
      } else if (copy._unreadSessionEnc) {
        copy.sessionEnc = copy._unreadSessionEnc;
      } else {
        delete copy.sessionEnc;
        delete copy.sessionLocalEnc;
      }
      delete copy.session;
      delete copy._unreadSessionEnc;
      return copy;
    });
  }
  if (out.demotedMain && typeof out.demotedMain === 'object') {
    const dm = { ...out.demotedMain };
    if (dm.session) {
      dm.sessionEnc = cifrarSegredo(dm.session);
      if (safeStorage.isEncryptionAvailable()) dm.sessionLocalEnc = cifrarLocal(dm.session);
      delete dm._unreadSessionEnc;
    } else if (dm._unreadSessionEnc) {
      dm.sessionEnc = dm._unreadSessionEnc;
    } else {
      delete dm.sessionEnc;
      delete dm.sessionLocalEnc;
    }
    delete dm.session;
    delete dm._unreadSessionEnc;
    out.demotedMain = dm;
  }
  const txt = JSON.stringify(out, null, 2);
  writeFileAtomicSync(configFile, txt);
  try { writeFileAtomicSync(configFile + '.bak', txt); } catch {}
  // Keep a dedicated authenticated snapshot so sudden Windows crashes can never revert to an unconfigured state.
  if (cfg.session && cfg.apiId && cfg.apiHash) {
    try { writeFileAtomicSync(lastAuthFile, txt); } catch {}
  } else if (cfg._explicitClearAuth) {
    try { fs.rmSync(lastAuthFile, { force: true }); } catch {}
    delete cfg._explicitClearAuth;
  }
}

const APP_USER_MODEL_ID = VARIANTE === 'public' ? 'com.rubel.tbdrive.public' : 'com.rubel.tbdrive';
const LOGIN_ITEM = app.isPackaged
  ? { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] }
  : { path: process.execPath, args: [app.getAppPath(), '--oculto'] };

function syncAutoStart(enabled) {
  const on = !!enabled;
  try {
    app.setLoginItemSettings({ openAtLogin: on, enabled: on, ...LOGIN_ITEM });
  } catch (e) {
    registrar(`setLoginItemSettings failed: ${e.message}`);
  }
  if (process.platform === 'win32' && app.isPackaged) {
    // Ensure Windows Task Manager StartupApproved does not keep our Run entry disabled when autoStart is ON,
    // and clean up any legacy un-namespaced Run key when running the public variant.
    const approvedKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
    const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    if (on) {
      execFile('reg.exe', ['delete', approvedKey, '/v', APP_USER_MODEL_ID, '/f'], { windowsHide: true }, () => {});
      execFile('reg.exe', ['delete', approvedKey, '/v', 'electron.app.TB Drive', '/f'], { windowsHide: true }, () => {});
    }
    if (VARIANTE === 'public') {
      execFile('reg.exe', ['delete', runKey, '/v', 'com.rubel.tbdrive', '/f'], { windowsHide: true }, () => {});
      execFile('reg.exe', ['delete', approvedKey, '/v', 'com.rubel.tbdrive', '/f'], { windowsHide: true }, () => {});
    }
  }
}

let win = null;
let tray = null;
let engine = null;
let updater = null;
let updateCheckTimer = null;
let quitting = false;
let config = {};
let pendingRemount = false;
let mountRetryTimer = null;

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#070b12',
    title: 'TB Drive',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--oculto'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TBDRIVE_SHOT && !app.isPackaged) { // dev only: save a screenshot and exit
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      if (process.env.TBDRIVE_SHOT_TAB) {
        await win.webContents.executeJavaScript(
          `(() => { const b = document.querySelector('.nav[data-tela="${process.env.TBDRIVE_SHOT_TAB}"]'); if (b) b.click(); })()`
        ).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
      }
      fs.writeFileSync(process.env.TBDRIVE_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      tray.displayBalloon({ title: 'TB Drive', content: 'Still running in the tray. Your drive stays mounted in the background.', iconType: 'info' });
      config.trayHintShown = true; saveConfig(config);
    }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  tray.setToolTip(m ? `TB Drive — drive ${m.letter}: mounted` : 'TB Drive');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open TB Drive', click: () => { win.show(); win.focus(); } },
    m ? { label: `Open drive ${m.letter}:`, click: () => shell.openPath(`${m.letter}:\\`) } : { label: 'Mount drive', enabled: state && state.status === 'conectado', click: () => doMount() },
    m ? { label: 'Unmount', click: () => engine.unmount() } : { type: 'separator' },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

// ---------- WinFsp (vem junto no app): sem ele a unidade fica limitada a arquivos de 50 MB ----------
let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Installing WinFsp (drive component). Confirm the Windows prompt...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp installed: the drive has no size limit.' : `WinFsp was not installed (code ${code}). The drive will run in limited mode.`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

async function doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  // primeira montagem sem WinFsp: instala sozinho (uma vez; depois só pelo botão)
  if (!winfspInstalled() && !config.winfspPerguntado && !process.argv.includes('--oculto')) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Error mounting:', e.message); throw e; }
}

function clearMountRetry() {
  if (mountRetryTimer) { clearTimeout(mountRetryTimer); mountRetryTimer = null; }
}

function doMountWithRetry(letter, attempt = 0) {
  clearMountRetry();
  if (quitting || !engine || config.autoMount === false) return;
  if (engine.mounter.letter) return;
  if (engine.status !== 'conectado' && engine.status !== 'montado') return;
  doMount(letter).then(() => {
    engine.refreshLetters().catch(() => {});
  }).catch((e) => {
    if (quitting || config.autoMount === false || engine.mounter.letter) return;
    if (attempt < 6) {
      const delays = [2500, 5000, 8000, 12000, 15000, 20000];
      const waitMs = delays[attempt] || 15000;
      engine.log(`Auto-mount retry ${attempt + 1}/6 in ${Math.round(waitMs / 1000)}s (${e.message})...`);
      mountRetryTimer = setTimeout(() => doMountWithRetry(letter, attempt + 1), waitMs);
    }
  });
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Wait', 'Quit anyway'], defaultId: 0, cancelId: 0, title: 'Upload in progress', message: 'Files are being sent to Telegram right now. If you quit, those copies are interrupted and Windows will warn that they did not finish: just copy them again later.' });
    if (r.response === 0) return;
  }
  quitting = true;
  clearMountRetry();
  if (updateCheckTimer) { clearInterval(updateCheckTimer); updateCheckTimer = null; }
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId(APP_USER_MODEL_ID);
  config = loadConfig();
  if (config.autoStartInit === undefined && !configReadUnrecoverable) {
    config.autoStartInit = true;
    config.autoStart = true;
    saveConfig(config);
    syncAutoStart(true);
  } else if (app.isPackaged && config.autoStart !== false) {
    syncAutoStart(true);
  }
  engine = new Engine({
    dataDir, rclonePath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => {
      send('estado', s);
      updateTray(s);
      if (pendingRemount && engine && engine.server && ![...engine.server.active.values()].some((a) => a.type === 'enviando')) {
        pendingRemount = false;
        const L = engine.mounter.letter;
        if (L) engine.unmount().then(() => doMount(L)).catch(() => {});
      }
    },
    resizeThumb: (buf) => {
      const img = nativeImage.createFromBuffer(buf);
      if (!img || img.isEmpty()) return null;
      return img.resize({ width: 380, quality: 'good' }).toJPEG(82);
    },
  });
  // depois de qualquer login (QR, telefone ou reconexão) monta a unidade sozinho
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMountWithRetry(config.letter); };
  engine.onNeedRemount = () => { if (!quitting && config.autoMount !== false) doMountWithRetry(config.letter); };
  engine.onLockedFolderAccess = (folderPath) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.setAlwaysOnTop(true);
      win.show();
      win.focus();
      win.setAlwaysOnTop(false);
      send('folder-lock-prompt', folderPath);
    }
  };
  createWindow();
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();

  // Re-check auto-mount on wake from sleep or screen unlock
  const wakeCheck = () => setTimeout(() => {
    if (quitting || !engine) return;
    if (engine.status === 'conectado' && !engine.mounter.letter && config.autoMount !== false) {
      doMountWithRetry(config.letter);
    } else if (engine.status === 'desconectado' && config.session && !Object.keys(naoLidos).length) {
      engine.resume().catch(() => {});
    }
  }, 2000);
  powerMonitor.on('resume', wakeCheck);
  powerMonitor.on('unlock-screen', wakeCheck);

  // reconecta sozinho e monta se estava configurado
  try {
    await engine.resume();
  } catch (e) { engine.log('Did not reconnect:', e.message); }
  engine.refreshLetters();

  // Check GitHub Releases automatically for new versions (non-blocking)
  updater = new AppUpdater({
    currentVersion: app.getVersion(),
    isPortable: !!portableDir,
    downloadDir: portableDir || path.join(os.tmpdir(), 'tb-drive-updates'),
    onChange: (st) => send('appUpdate', st),
  });
  setTimeout(() => { if (!quitting && updater) updater.check({ silent: true }).catch(() => {}); }, 4000);
  updateCheckTimer = setInterval(() => { if (!quitting && updater) updater.check({ silent: true }).catch(() => {}); }, 90 * 60 * 1000);
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });
app.on('session-ending', (e) => {
  // Windows shutdown / restart / logoff: flush index & config synchronously and exit fast without blocking on dialogs.
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  clearMountRetry();
  try { if (engine && engine.index) engine.index.saveNow(); } catch {}
  try { saveConfig(config); } catch {}
  Promise.race([
    engine ? engine.shutdown() : Promise.resolve(),
    new Promise((r) => setTimeout(r, 2500)),
  ]).finally(() => app.exit(0));
});

// ---------- IPC (só invoke; o renderer não tem Node) ----------
const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Error:', m); return { ok: false, error: m }; }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +1 555 000 0000',
    PHONE_CODE_INVALID: 'Wrong code.',
    PHONE_CODE_EXPIRED: 'The code expired. Request another one.',
    PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
    API_ID_INVALID: 'This Telegram app key is not valid. Check the api_id and api_hash in Options.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

ipcMain.handle('estado', wrap(async () => ({ ...(await engine.state()), variante: VARIANTE || 'personal', versao: app.getVersion() })));
ipcMain.handle('phoneCountries', wrap(() => getCountries().map((region) => ({ region, callingCode: getCountryCallingCode(region) }))));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('limparCacheDisco', wrap(() => engine.clearLocalCache()));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('WinFsp was not installed. Try again and click "Yes" when Windows asks for permission.');
  // estava no modo limitado: remonta no modo completo
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.letter) shell.openPath(`${engine.mounter.letter}:\\`); }));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('esquecerPasta', wrap((k) => engine.esquecerPasta(k)));
ipcMain.handle('sair', wrap(async () => { await engine.logout(); }));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('validarChaveApi', wrap((id, hash) => validarChave(id, hash)));
ipcMain.handle('salvarChaveApi', wrap((id, hash) => engine.setApiKey(id, hash)));
ipcMain.handle('limparChaveApi', wrap(() => engine.clearApiKey()));
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: app.isPackaged ? (app.getLoginItemSettings(LOGIN_ITEM).openAtLogin && config.autoStart !== false) : (config.autoStart !== false),
  theme: config.theme === 'light' ? 'light' : 'dark',
  cacheSizeGB: config.cacheSizeGB || 5,
  miniaturas: config.miniaturas === true,
  modoEnvio: config.modoEnvio === 'cache' ? 'cache' : 'direto',
  cachePreviasMB: engine._limitePrevias(),
  pastaCache: engine._pastaCache(),
  pastaCachePadrao: !config.pastaCache,
  portable: !!portableDir,
  uploadLimitKBps: engine.uploadLimitKBps || 0,
  ignoreEnabled: config.ignoreEnabled === true,
  ignorePatterns: config.ignorePatterns || '',
  folderChannels: !!config.folderChannels,
  cifrarIndice: config.cifrarIndice !== false,
})));
ipcMain.handle('salvarOpcoes', wrap(async (o) => {
  const prevFolderCh = !!config.folderChannels;
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('theme' in o) config.theme = o.theme === 'light' ? 'light' : 'dark';
  if ('cifrarIndice' in o) config.cifrarIndice = !!o.cifrarIndice;
  if ('folderChannels' in o) config.folderChannels = !!o.folderChannels;
  if ('uploadLimitKBps' in o) engine.setUploadControl({ limitKBps: o.uploadLimitKBps });
  const cacheSizeChanged = ('cacheSizeGB' in o) ? engine.setCacheSize(o.cacheSizeGB) : false;
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('autoStart' in o) {
    config.autoStart = !!o.autoStart;
    syncAutoStart(!!o.autoStart);
  }
  saveConfig(config);
  if ('autoMount' in o) {
    if (!o.autoMount) { clearMountRetry(); if (engine.mounter.letter) await engine.unmount(); }
    else if (o.autoMount && !engine.mounter.letter && (engine.status === 'conectado' || engine.status === 'montado')) doMountWithRetry(o.letter);
  }
  if (!prevFolderCh && config.folderChannels) engine.cicloPastas(true).catch(() => {});
  const remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache, cacheSizeChanged });
  if (remontar) {
    const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
    if (ocupado) { pendingRemount = true; return { remontar: 'depois' }; }
    pendingRemount = false;
    const L = engine.mounter.letter;
    await engine.unmount();
    await doMount(L);
    return { remontar: 'feito' };
  }
  engine._emit();
  return true;
}));
ipcMain.handle('escolherPastaCache', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'TB Drive cache folder', properties: ['openDirectory', 'createDirectory'], defaultPath: engine._pastaCache() });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  if (engine.mounter.letter && p.toUpperCase().startsWith(engine.mounter.letter + ':')) throw new Error('The cache cannot live inside TB Drive itself.');
  return path.join(p, 'TBDrive-cache');
}));
ipcMain.handle('cifraLigar', wrap((senha) => engine.ligarCifra(senha)));
ipcMain.handle('cifraDesligar', wrap((senha) => engine.desligarCifra(senha)));
ipcMain.handle('cifraDesbloquear', wrap((senha) => engine.desbloquearCifra(senha)));
ipcMain.handle('cifraTrocar', wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)));
ipcMain.handle('listarItens', wrap((opts) => engine.listarItens(opts)));
ipcMain.handle('salvarThumb', wrap((itemPath, dataUrl) => engine.saveThumb(itemPath, dataUrl)));
ipcMain.handle('criarPasta', wrap((parentPath, name) => engine.criarPasta(parentPath, name)));
ipcMain.handle('apagarItem', wrap((itemPath) => engine.apagarItem(itemPath)));
ipcMain.handle('abrirArquivo', wrap((itemPath) => {
  if (!engine.mounter.letter) throw new Error('Drive is not mounted.');
  const winPath = path.join(`${engine.mounter.letter}:\\`, String(itemPath || '').replace(/^\/+/, '').replace(/\//g, '\\'));
  return shell.openPath(winPath);
}));
ipcMain.handle('abrirUrl', wrap((url) => {
  if (!/^https:\/\/(my\.telegram\.org|github\.com\/rubel0-dev\/TB-Drive)\b/i.test(String(url || ''))) throw new Error('Unsupported URL.');
  return shell.openExternal(String(url));
}));
ipcMain.handle('appUpdateState', wrap(() => (updater ? updater.getState() : null)));
ipcMain.handle('appUpdateCheck', wrap(() => (updater ? updater.check({ silent: false }) : null)));
ipcMain.handle('appUpdateDownload', wrap(() => (updater ? updater.download() : null)));
ipcMain.handle('appUpdateDismiss', wrap(() => (updater ? updater.dismiss() : null)));
ipcMain.handle('appUpdateOpenFolder', wrap(() => {
  const p = updater && updater.getState().downloadedPath;
  if (!p || !fs.existsSync(p)) throw new Error('Downloaded installer not found.');
  shell.showItemInFolder(p);
  return true;
}));
ipcMain.handle('appUpdateInstall', wrap(async () => {
  const st = updater && updater.getState();
  const exePath = st && st.downloadedPath;
  if (!exePath || !fs.existsSync(exePath)) throw new Error('Downloaded update file not found. Download it first.');
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Wait', 'Install anyway'],
      defaultId: 0,
      cancelId: 0,
      title: 'Transfer in progress',
      message: 'Files are currently transferring. Installing the update now will close TB Drive and interrupt active transfers.',
    });
    if (r.response === 0) return { started: false, waiting: true };
  }
  quitting = true;
  clearMountRetry();
  if (updateCheckTimer) { clearInterval(updateCheckTimer); updateCheckTimer = null; }
  try { if (engine && engine.index) engine.index.saveNow(); } catch {}
  try { saveConfig(config); } catch {}
  try { await engine.shutdown(); } catch {}
  // Release single-instance lock before launching a new portable/installed instance so it opens immediately.
  try { app.releaseSingleInstanceLock(); } catch {}
  const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
  child.unref();
  setTimeout(() => app.exit(0), 250);
  return { started: true, path: exePath };
}));
ipcMain.handle('setTheme', wrap((theme) => engine.setTheme(theme)));
ipcMain.handle('trocarContaPrincipal', wrap(() => engine.switchMainAccount()));
ipcMain.handle('selecionarCanalLogin', wrap((opts) => engine.selectLoginChannel(opts)));
ipcMain.handle('recarregarCanaisLogin', wrap(() => engine.refreshLoginChannels()));
ipcMain.handle('cancelarCanalLogin', wrap(() => engine.cancelLoginChannel()));
ipcMain.handle('listarCanaisPrivados', wrap(() => engine.listPrivateChannels()));
ipcMain.handle('selecionarCanalPrincipal', wrap((opts) => engine.switchMainChannel(opts)));
ipcMain.handle('promoverBackupPrincipal', wrap((backupId) => engine.promoteBackupById(backupId)));
ipcMain.handle('descartarMainAntigo', wrap(() => engine.backup.dismissDemotedMain()));
ipcMain.handle('recuperarMainAntigo', wrap(() => engine.backup.recreateDemotedChannel()));
ipcMain.handle('backupQrIniciar', wrap((replaceId) => { engine.backup.startQr(replaceId).catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('backupQrCancelar', wrap(() => engine.backup.cancelQr()));
ipcMain.handle('backupEnviarCodigo', wrap((phone, replaceId) => engine.backup.sendCode(phone, replaceId)));
ipcMain.handle('backupEntrar', wrap((code) => engine.backup.signIn(code)));
ipcMain.handle('backupSenha', wrap((pw) => engine.backup.checkPassword(pw)));
ipcMain.handle('backupRemover', wrap((backupId) => engine.backup.removeBackup(backupId)));
ipcMain.handle('checarSaude', wrap(() => engine.backup.checkHealth(true)));
ipcMain.handle('renomearItem', wrap((p, nome) => engine.renomearItem(p, nome)));
ipcMain.handle('moverItem', wrap((from, toDir) => engine.moverItem(from, toDir)));
ipcMain.handle('listarLixeira', wrap(() => engine.listarLixeira()));
ipcMain.handle('restaurarLixeira', wrap((id) => engine.restaurarDaLixeira(id)));
ipcMain.handle('esvaziarLixeira', wrap((id) => engine.esvaziarLixeira(id)));
ipcMain.handle('setControleUpload', wrap((opts) => engine.setUploadControl(opts)));
ipcMain.handle('recuperarCanalPrincipal', wrap(() => engine.recoverMainChannel()));
ipcMain.handle('recuperarCanalBackup', wrap((backupId) => engine.recoverBackupChannel(backupId)));
ipcMain.handle('criarPerfilDrive', wrap((nome) => engine.createDriveProfile(nome)));
ipcMain.handle('trocarPerfilDrive', wrap((id) => engine.switchDriveProfile(id)));
ipcMain.handle('excluirPerfilDrive', wrap((id) => engine.deleteDriveProfile(id)));
ipcMain.handle('escolherEEnviarArquivos', wrap(async (targetDir) => {
  const r = await dialog.showOpenDialog(win, { title: 'Select files to upload to TB Drive', properties: ['openFile', 'multiSelections'] });
  if (r.canceled || !r.filePaths.length) return null;
  return engine.uploadLocalFiles(r.filePaths, targetDir || '/');
}));
ipcMain.handle('escolherEMoverParaDrive', wrap(async (targetDir, mode) => {
  const props = mode === 'folders' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'];
  const r = await dialog.showOpenDialog(win, { title: 'Select items from PC to Move (Cut) to TB Drive', properties: props });
  if (r.canceled || !r.filePaths.length) return null;
  return engine.uploadLocalFiles(r.filePaths, targetDir || '/', { move: true });
}));
ipcMain.handle('setFolderLock', wrap((folderPath, pin) => engine.setFolderLock(folderPath, pin)));
ipcMain.handle('unlockFolder', wrap((folderPath, pin) => engine.unlockFolder(folderPath, pin)));
ipcMain.handle('lockFolder', wrap((folderPath) => engine.lockFolder(folderPath)));
ipcMain.handle('removeFolderLock', wrap((folderPath, pin) => engine.removeFolderLock(folderPath, pin)));
ipcMain.handle('changeFolderPin', wrap((folderPath, oldPin, newPin) => engine.changeFolderPin(folderPath, oldPin, newPin)));
ipcMain.handle('enviarCaminhos', wrap((filePaths, targetDir) => engine.uploadLocalFiles(filePaths, targetDir || '/')));
ipcMain.handle('baixarArquivo', wrap(async (itemPath) => {
  const name = path.posix.basename(String(itemPath || 'file'));
  const r = await dialog.showSaveDialog(win, { title: 'Save file from TB Drive', defaultPath: name });
  if (r.canceled || !r.filePath) return null;
  return engine.downloadToLocal(itemPath, r.filePath);
}));

// ---------- Permanent Delete (bypasses Recycle Bin & TB Drive Trash) ----------
function extractDriveRelPath(targetPath) {
  const s = String(targetPath || '').trim();
  const m = /^\\\\server\\tb drive(?:\\(.*))?$/i.exec(s);
  if (m) return '/' + String(m[1] || '').replace(/\\/g, '/');
  const L = engine && engine.mounter && engine.mounter.letter;
  if (L && new RegExp(`^${L}:[\\\\/]`, 'i').test(s)) {
    return '/' + s.slice(3).replace(/\\/g, '/');
  }
  return null;
}

function isProtectedPath(targetPath) {
  const normWin = path.resolve(String(targetPath || '')).replace(/[\\/]+$/, '').toLowerCase();
  if (!normWin || /^[a-z]:$/i.test(normWin) || /^\\\\[^\\]+\\[^\\]+$/i.test(normWin)) return true;
  const sysRoot = (process.env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase();
  const pf = (process.env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '').toLowerCase();
  const pf86 = (process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').replace(/[\\/]+$/, '').toLowerCase();
  const pd = (process.env.ProgramData || 'C:\\ProgramData').replace(/[\\/]+$/, '').toLowerCase();
  const home = os.homedir().replace(/[\\/]+$/, '').toLowerCase();
  const usersDir = path.dirname(home).toLowerCase();
  const localAppData = (process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')).replace(/[\\/]+$/, '').toLowerCase();
  const protectedExact = new Set([
    sysRoot, pf, pf86, pd, usersDir, home,
    safeAppPath('appData').toLowerCase(),
    localAppData,
    dataDir.toLowerCase(),
    path.join(home, 'desktop').toLowerCase(),
    path.join(home, 'documents').toLowerCase(),
    path.join(home, 'downloads').toLowerCase(),
  ].filter(Boolean));
  if (protectedExact.has(normWin)) return true;
  if (normWin === sysRoot || normWin.startsWith(sysRoot + '\\')) return true;
  return false;
}

async function calcPathInfo(targetPath) {
  const driveRel = extractDriveRelPath(targetPath);
  if (driveRel !== null) {
    const cleanRel = '/' + driveRel.replace(/^\/+|\/+$/g, '');
    const node = engine.index.get(cleanRel);
    if (node) {
      let size = node.size || 0;
      if (node.type === 'dir') {
        const walk = (k) => {
          for (const ck of engine.index.children.get(k) || []) {
            const c = engine.index.nodes.get(ck);
            if (!c) continue;
            if (c.type === 'dir') walk(ck);
            else size += c.size || 0;
          }
        };
        walk(cleanRel.toLowerCase());
      }
      return { path: targetPath, name: path.basename(targetPath) || cleanRel, kind: node.type === 'dir' ? 'dir' : 'file', size, inDrive: true };
    }
  }
  const st = await fs.promises.lstat(targetPath);
  let size = st.isDirectory() ? 0 : st.size;
  if (st.isDirectory()) {
    let seen = 0;
    const queue = [targetPath];
    while (queue.length && seen < 4000) {
      const d = queue.shift();
      const entries = await fs.promises.readdir(d, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        seen++;
        const full = path.join(d, e.name);
        if (e.isDirectory()) queue.push(full);
        else if (e.isFile()) { const fst = await fs.promises.lstat(full).catch(() => null); if (fst) size += fst.size; }
        if (seen >= 4000) break;
      }
    }
  }
  return { path: targetPath, name: path.basename(targetPath) || targetPath, kind: st.isDirectory() ? 'dir' : 'file', size, inDrive: false };
}

function clearWinReadOnly(targetPath, isDir) {
  return new Promise((resolve) => {
    const args = isDir ? ['/c', 'attrib', '-R', '-S', '-H', `${targetPath}\\*`, '/S', '/D'] : ['/c', 'attrib', '-R', '-S', '-H', targetPath];
    execFile(process.env.ComSpec || 'cmd.exe', args, { windowsHide: true }, () => resolve());
  });
}

async function permanentlyDeleteTarget(targetPath) {
  const driveRel = extractDriveRelPath(targetPath);
  if (driveRel !== null) {
    const cleanRel = '/' + driveRel.replace(/^\/+|\/+$/g, '');
    if (cleanRel === '/') throw new Error('Cannot permanently delete the TB Drive root.');
    if (engine.index.get(cleanRel)) {
      await engine.permanentDeleteDrivePath(cleanRel);
      engine.log(`Permanently deleted from TB Drive (no Trash): ${cleanRel}`);
      return;
    }
  }
  const resolved = path.resolve(String(targetPath || ''));
  if (isProtectedPath(resolved)) throw new Error(`Protected system path refused: ${resolved}`);
  const st = await fs.promises.lstat(resolved);
  const opts = { recursive: true, force: true, maxRetries: 3, retryDelay: 150 };
  try {
    await fs.promises.rm(resolved, opts);
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      await clearWinReadOnly(resolved, st.isDirectory());
      await fs.promises.rm(resolved, opts);
    } else {
      throw e;
    }
  }
  engine.log(`Permanently deleted from PC (no Recycle Bin): ${resolved}`);
}

ipcMain.handle('escolherParaApagar', wrap(async (kind) => {
  const isDir = kind === 'folders';
  const r = await dialog.showOpenDialog(win, {
    title: isDir ? 'Select folders to permanently delete' : 'Select files or applications (.exe) to permanently delete',
    properties: [isDir ? 'openDirectory' : 'openFile', 'multiSelections', 'dontAddToRecent'],
  });
  if (r.canceled || !r.filePaths.length) return [];
  const out = [];
  for (const p of r.filePaths) {
    try { out.push(await calcPathInfo(p)); } catch {}
  }
  return out;
}));

ipcMain.handle('inspecionarCaminhosApagar', wrap(async (paths) => {
  const out = [];
  for (const p of paths || []) {
    try { out.push(await calcPathInfo(p)); } catch {}
  }
  return out;
}));

ipcMain.handle('listarAppsInstalados', wrap(() => new Promise((resolve) => {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$items = @()
$seen = @{}
$keys = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
foreach ($k in $keys) {
  Get-ItemProperty $k | ForEach-Object {
    $name = $_.DisplayName
    $loc = $_.InstallLocation
    if ($name -and $loc) {
      $loc = $loc.Trim().Trim('"').TrimEnd('\\')
      if ($loc -and (Test-Path $loc) -and -not $seen[$loc.ToLower()]) {
        $seen[$loc.ToLower()] = $true
        $items += [PSCustomObject]@{ name = $name; path = $loc; kind = 'dir'; source = 'Installed App' }
      }
    }
  }
}
$wsh = New-Object -ComObject WScript.Shell
$smDirs = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  [Environment]::GetFolderPath('CommonPrograms')
)
foreach ($d in $smDirs) {
  if ($d -and (Test-Path $d)) {
    Get-ChildItem -Path $d -Filter *.lnk -Recurse | ForEach-Object {
      $sc = $wsh.CreateShortcut($_.FullName)
      $t = $sc.TargetPath
      if ($t -and (Test-Path $t) -and $t -match '\\.exe$' -and -not $seen[$t.ToLower()]) {
        $seen[$t.ToLower()] = $true
        $items += [PSCustomObject]@{ name = [IO.Path]::GetFileNameWithoutExtension($_.Name); path = $t; kind = 'file'; source = 'App Shortcut' }
      }
    }
  }
}
$items | Sort-Object name | ConvertTo-Json -Compress
`;
  execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
    if (err || !stdout || !stdout.trim()) return resolve([]);
    try {
      const raw = JSON.parse(stdout.trim());
      const arr = Array.isArray(raw) ? raw : [raw];
      resolve(arr.filter((x) => x && x.path && !isProtectedPath(x.path)));
    } catch { resolve([]); }
  });
})));

ipcMain.handle('apagarPermanente', wrap(async (paths) => {
  const deleted = [], failed = [];
  for (const p of paths || []) {
    try {
      await permanentlyDeleteTarget(p);
      deleted.push(p);
    } catch (e) {
      failed.push({ path: p, error: e.message || String(e) });
    }
  }
  return { deleted, failed };
}));
