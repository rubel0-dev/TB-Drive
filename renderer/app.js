// TB Drive interface (developed by Rubel; communicates only via window.api)
const $ = (id) => document.getElementById(id);
const api = window.api;
let estado = null;
let telaAtual = 'unidade';
let aba = 'qr';
let qrPedido = false;
let editandoChave = false;
let mediaCat = 'all';
let fileCat = 'all';
let currentDir = '/';
let conversas = null;
let pastaCacheEscolhida;
let currentModalPath = null;
let backupReplaceId = null;
let backupLoginWasActive = false;
let settingsChannelsState = null;
let settingsChannelsUserKey = null;

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
};

const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

function toast(msg, erro) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (erro ? ' erro' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('oculto'), erro ? 7000 : 3500);
}

async function chamar(botao, fn, ...args) {
  if (botao) botao.disabled = true;
  const erroEl = botao && botao.closest('.cartao') ? botao.closest('.cartao').querySelector('.erro-inline') : null;
  if (erroEl) erroEl.classList.add('oculto');
  try {
    const r = await api[fn](...args);
    if (!r.ok) {
      toast(r.error, true);
      if (erroEl) { erroEl.textContent = r.error; erroEl.classList.remove('oculto'); }
      return null;
    }
    return r.data === undefined ? true : r.data;
  } finally { if (botao) botao.disabled = false; }
}

function mostrar(id) {
  for (const s of document.querySelectorAll('.tela')) s.classList.toggle('oculto', s.id !== id);
}

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  $('btThemeQuick').textContent = t === 'light' ? '☀️' : '🌙';
  $('btThemeDark').classList.toggle('ativo', t === 'dark');
  $('btThemeLight').classList.toggle('ativo', t === 'light');
}

function streamUrl(filePath, isStream = false) {
  if (!estado || !estado.serverPort) return '';
  const enc = String(filePath || '').split('/').map((s) => encodeURIComponent(s)).join('/');
  return `http://127.0.0.1:${estado.serverPort}${enc}?token=${encodeURIComponent(estado.streamToken || '')}${isStream ? '&stream=1' : ''}`;
}

function thumbUrl(filePath) {
  if (!estado || !estado.serverPort) return '';
  return `http://127.0.0.1:${estado.serverPort}/__thumb?path=${encodeURIComponent(filePath || '')}&token=${encodeURIComponent(estado.streamToken || '')}`;
}

function render(s) {
  estado = s;
  applyTheme(s.theme);
  const logado = s.status === 'conectado' || s.status === 'montado';
  if (s.versao) $('versaoApp').textContent = 'v' + s.versao;
  $('mainNav').classList.toggle('oculto', !logado);
  $('usuario').innerHTML = s.user ? `Signed in as<br><b></b>` : '';
  if (s.user) $('usuario').querySelector('b').textContent = s.user.name || s.user.phone;

  const semChave = !s.hasApi;
  const formChave = semChave || editandoChave;
  $('semChave').classList.toggle('oculto', !semChave);
  $('telaLogin').classList.toggle('modo-chave', semChave);

  if (!logado) {
    telaAtual = 'unidade';
    mostrar('telaLogin');
    $('passoChave').classList.toggle('oculto', !formChave);
    $('passoLoginLocked').classList.toggle('oculto', !formChave);
    $('btCancelarChave').classList.toggle('oculto', !editandoChave);
    $('linhaTrocarChave').classList.toggle('oculto', formChave || !s.hasApi || s.variante === 'personal');
    const curStatus = s.status;
    const reconectando = s.status === 'reconectando';
    $('passoReconectando').classList.toggle('oculto', !reconectando);
    $('dicaReconectando').textContent = s.semRede ? 'Waiting for internet connection... retrying automatically.' : 'Using your saved session automatically.';
    const inicio = curStatus === 'desconectado' || curStatus === 'aguardando-qr';
    $('abas').classList.toggle('oculto', !inicio || formChave);
    $('passoQr').classList.toggle('oculto', formChave || !(inicio && aba === 'qr'));
    $('passoTel').classList.toggle('oculto', formChave || !(inicio && aba === 'tel'));
    $('passoCod').classList.toggle('oculto', curStatus !== 'aguardando-codigo');
    $('passoSenha').classList.toggle('oculto', curStatus !== 'aguardando-senha');
    $('passoEscolherCanal').classList.toggle('oculto', curStatus !== 'escolhendo-canal');
    if (curStatus === 'escolhendo-canal') {
      $('linhaTrocarChave').classList.add('oculto');
      renderLoginChannelPicker(s);
    }
    $('abas').querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x.dataset.aba === aba));
    const qrData = s.qr;
    if (qrData) { $('qrImg').src = qrData.dataUrl; $('qrCarregando').classList.add('oculto'); }
    else { $('qrImg').removeAttribute('src'); $('qrCarregando').classList.remove('oculto'); }
    if (s.hasApi && !formChave && aba === 'qr' && curStatus === 'desconectado' && !qrPedido) {
      qrPedido = true;
      api.qrIniciar();
    }
    if (curStatus === 'aguardando-qr') qrPedido = true;
  } else {
    qrPedido = false;
    mostrar({ unidade: 'telaUnidade', media: 'telaMedia', arquivos: 'telaArquivos', opcoes: 'telaOpcoes' }[telaAtual] || 'telaUnidade');
    if (telaAtual === 'unidade') ensureDashLayout();
  }

  // Compact drive widget
  const m = s.mounted;
  $('disco').classList.toggle('montado', !!m);
  $('discoTitulo').textContent = m ? `TB Drive (${m.letter}:)` : 'TB Drive';
  $('discoSub').textContent = m ? `Mounted (${m.mode === 'rclone' ? 'Full' : 'Limited'})` : (logado ? 'Unmounted' : 'Disconnected');
  $('discoUso').textContent = `${fmt(s.stats.bytes)} used · unlimited space`;
  $('btMontar').classList.toggle('oculto', !!m);
  $('btAbrir').classList.toggle('oculto', !m);
  $('letra').disabled = !!m;
  const sel = $('letra');
  const letras = [...new Set([...(m ? [m.letter] : []), ...(s.freeLetters || [])])].sort();
  const atual = m ? m.letter : (sel.value || s.letter);
  if (sel.dataset.l !== letras.join()) {
    sel.innerHTML = letras.map((L) => `<option value="${L}">${L}:</option>`).join('');
    sel.dataset.l = letras.join();
  }
  sel.value = letras.includes(atual) ? atual : (letras.includes(s.letter) ? s.letter : letras[letras.length - 1] || '');

  $('nArq').textContent = (s.stats.files || 0).toLocaleString('en-US');
  $('nPastas').textContent = (s.stats.dirs || 0).toLocaleString('en-US');
  $('nUso').textContent = fmt(s.stats.bytes);
  $('avisoWinfsp').classList.toggle('oculto', s.winfsp);
  $('trashPillCount').textContent = String(s.trashCount || 0);
  $('btPauseUploads').textContent = s.uploadPaused ? '▶ Resume' : '⏸ Pause';
  if (document.activeElement !== $('optCifrarIndice')) $('optCifrarIndice').checked = s.cifrarIndice !== false;

  // Badges & First-time encryption prompt
  $('setupCifraCard').classList.toggle('oculto', !s.needsEncryptionSetup);
  $('unlockCifraCard').classList.toggle('oculto', !(s.cifra && s.cifra.precisaSenha));
  const encOn = s.cifra && s.cifra.ligado;
  $('badgeEnc').textContent = encOn ? '🔒 Encrypted' : '🔓 Unencrypted';
  $('badgeEnc').className = 'badge ' + (encOn ? 'ok' : '');

  if (s.backup) {
    const b = s.backup;
    const bBadge = $('badgeBackup');
    const anyAccErr = (b.issueCount || 0) > 0 || (Array.isArray(b.accounts) && b.accounts.some((a) => a.health && a.health.status === 'error'));
    const mainErr = b.mainHealth && b.mainHealth.status === 'error';
    if (b.failoverActive) { bBadge.textContent = '🛡️ Backup Failover'; bBadge.className = 'badge err'; }
    else if (anyAccErr || mainErr) { bBadge.textContent = `🛡️ Account Issue${b.issueCount ? ` (${b.issueCount})` : ''}`; bBadge.className = 'badge err'; }
    else if (b.backupHealth && b.backupHealth.ok) { bBadge.textContent = '🛡️ Backup Healthy'; bBadge.className = 'badge ok'; }
    else if (b.configured) { bBadge.textContent = '🛡️ Backup Issue'; bBadge.className = 'badge err'; }
    else { bBadge.textContent = 'Backup: Off'; bBadge.className = 'badge'; }
    const setNav = document.querySelector('.nav[data-tela="opcoes"]');
    if (setNav) setNav.textContent = (anyAccErr || mainErr || b.failoverActive) ? 'Settings ●' : 'Settings';
  }

  if (renderChart._lastKey !== `${s.stats.bytes}|${s.stats.files}`) {
    renderChart._lastKey = `${s.stats.bytes}|${s.stats.files}`;
    renderChart(s.categories || {}, s.stats.bytes || 0);
  }
  renderActivity(s.activity || []);
  renderCifra(s.cifra, s.needsEncryptionSetup);
  renderChave(s.apiKey);
  renderBackup(s.backup, s.user, s.channel);
  renderProfiles(s.profiles || [], s.activeProfileId);

  if ($('novaPastaLabel')) {
    $('novaPastaLabel').textContent = s.folderChannels
      ? 'New Folder Name (creates an archived & muted private channel)'
      : 'New Folder Name';
  }
  if ($('infoPreviasStatus')) {
    const pv = s.previas;
    $('infoPreviasStatus').textContent = pv
      ? `Preview cache used: ${fmt(pv.bytes || 0)} / ${fmt(pv.limite || 0)} (${pv.arquivos || 0} cached chunks)`
      : 'Preview cache: Off';
  }

  const log = $('log');
  if (log) {
    const fim = log.scrollTop + log.clientHeight >= log.scrollHeight - 10;
    log.textContent = (s.log || []).join('\n');
    if (fim) log.scrollTop = log.scrollHeight;
  }
  if (s.sync) {
    const sy = s.sync;
    const nextTxt = sy.auto && sy.proxima
      ? (sy.marcadas ? ` · Next auto-sync: ${fmtDate(sy.proxima)}` : ' · Select chats below (Load Chats) for auto-sync')
      : (sy.auto === false ? ' · Auto-sync: Off' : '');
    $('syncStatus').textContent = sy.rodando ? 'Syncing chats...' : ((sy.ultimo ? `Last synced: ${fmtDate(sy.ultimo)}` : 'Ready to sync.') + nextTxt);
    renderSyncPastas(sy.pastas || []);
  }
  if (logado && telaAtual === 'media') carregarMedia(false);
  if (logado && telaAtual === 'arquivos') carregarArquivos(false);
}

const CAT_COLORS = {
  Videos: '#2aabee',
  Photos: '#36d97e',
  Documents: '#a78bfa',
  Archives: '#f59e0b',
  Programs: '#ff5c7a',
  Music: '#38bdf8',
  Other: '#8ba3b8',
};

function renderChart(cats, totalBytes) {
  const entries = Object.entries(cats).map(([name, v]) => ({ name, files: v.files || 0, bytes: v.bytes || 0, color: CAT_COLORS[name] || '#8ba3b8' }));
  entries.sort((a, b) => b.bytes - a.bytes || b.files - a.files);
  const r = 72, circ = 2 * Math.PI * r;
  let offset = 0;
  let segs = '';
  if (totalBytes > 0) {
    for (const e of entries) {
      if (!e.bytes) continue;
      const frac = e.bytes / totalBytes;
      const len = Math.max(2, frac * circ);
      segs += `<circle cx="90" cy="90" r="${r}" fill="none" stroke="${e.color}" stroke-width="20" stroke-dasharray="${len} ${circ}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)"/>`;
      offset += len;
    }
  } else {
    segs = `<circle cx="90" cy="90" r="${r}" fill="none" stroke="var(--borda)" stroke-width="20"/>`;
  }
  $('chartDonut').innerHTML = `<svg width="180" height="180" viewBox="0 0 180 180">${segs}</svg><div class="donut-center"><b>${fmt(totalBytes)}</b><span>Used Space</span></div>`;
  $('chartLegend').innerHTML = entries.map((e) => {
    const pct = totalBytes > 0 ? Math.round((e.bytes / totalBytes) * 100) : 0;
    return `<div class="cat-row"><div class="cat-row-head"><span><i class="cat-dot" style="background:${e.color}"></i>${e.name} (${e.files})</span><span>${fmt(e.bytes)} · ${pct}%</span></div><div class="cat-track"><div class="cat-fill" style="width:${pct}%;background:${e.color}"></div></div></div>`;
  }).join('');
}

function renderActivity(list) {
  const at = $('atividade');
  if (!list.length) { at.innerHTML = '<p class="vazio">No active transfers.</p>'; return; }
  at.innerHTML = '';
  for (const a of list) {
    const pct = a.total ? Math.min(100, (a.done / a.total) * 100) : 0;
    const el = document.createElement('div');
    el.className = 'item';
    el.innerHTML = `<span class="tipo"></span><span class="nome"></span><span></span><div class="barra"><i style="width:${pct.toFixed(1)}%"></i></div>`;
    el.children[0].textContent = a.type === 'enviando' ? 'Upload' : 'Download';
    el.children[1].textContent = a.name;
    el.children[2].textContent = a.total ? `${fmt(a.done)} / ${fmt(a.total)}` : fmt(a.done);
    at.appendChild(el);
  }
}

// ---------- Photos & Videos Browser + Instant Seek Player + Persistent Thumbnails ----------
let lastMediaSig = null;
let lastFilesSig = null;
const videoThumbQueue = [];
const videoThumbQueued = new Set();
const failedVideoThumbs = new Map(); // key -> failure count
const activeThumbAborters = new Set();
let videoThumbActive = 0;

function resetVideoThumbQueue() {
  videoThumbQueue.length = 0;
  videoThumbQueued.clear();
}

function enqueueVideoThumb(it, imgEl) {
  const key = `${it.path}|${it.mtime}|${it.size}`;
  if ((failedVideoThumbs.get(key) || 0) >= 3 || videoThumbQueued.has(key)) return;
  videoThumbQueued.add(key);
  videoThumbQueue.push({ it, imgEl, key });
  pumpVideoThumbs();
}

function abortActiveVideoThumbs() {
  for (const fn of [...activeThumbAborters]) { try { fn(); } catch {} }
}

function pumpVideoThumbs() {
  if (currentModalPath) return; // prioritize modal playback bandwidth
  while (videoThumbActive < 4 && videoThumbQueue.length) {
    const job = videoThumbQueue.shift();
    if (!job.imgEl.isConnected) { videoThumbQueued.delete(job.key); continue; }
    videoThumbActive++;
    extractVideoFrame(job.it)
      .then((res) => {
        const dataUrl = res && res.dataUrl;
        const abortedForModal = res && res.aborted;
        if (dataUrl && job.imgEl.isConnected) {
          job.imgEl.src = dataUrl;
          job.imgEl.classList.remove('oculto');
          failedVideoThumbs.delete(job.key);
          api.salvarThumb(job.it.path, dataUrl).catch(() => {});
        } else if (abortedForModal) {
          videoThumbQueue.push(job);
        } else {
          failedVideoThumbs.set(job.key, (failedVideoThumbs.get(job.key) || 0) + 1);
        }
      })
      .catch(() => { failedVideoThumbs.set(job.key, (failedVideoThumbs.get(job.key) || 0) + 1); })
      .finally(() => {
        videoThumbActive--;
        videoThumbQueued.delete(job.key);
        pumpVideoThumbs();
      });
  }
}

function extractVideoFrame(it) {
  return new Promise((resolve) => {
    const url = streamUrl(it.path, true);
    if (!url) return resolve({ dataUrl: null });
    const v = document.createElement('video');
    v.crossOrigin = 'anonymous';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    let settled = false;
    const finish = (dataUrl, aborted = false) => {
      if (settled) return;
      settled = true;
      activeThumbAborters.delete(cancelForModal);
      clearTimeout(timer);
      v.onloadeddata = null;
      v.onseeked = null;
      v.onerror = null;
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
      resolve({ dataUrl, aborted });
    };
    const cancelForModal = () => finish(null, true);
    activeThumbAborters.add(cancelForModal);
    const timer = setTimeout(() => finish(null), 25000);
    const grab = () => {
      try {
        const vw = v.videoWidth || 0, vh = v.videoHeight || 0;
        if (!vw || !vh) return finish(null);
        const w = Math.min(380, vw);
        const h = Math.max(1, Math.round((vh / vw) * w));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(v, 0, 0, w, h);
        const dataUrl = c.toDataURL('image/jpeg', 0.82);
        finish(dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : null);
      } catch {
        finish(null);
      }
    };
    v.onerror = () => finish(null);
    v.onloadeddata = () => {
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      if (dur > 0.6) {
        v.onseeked = grab;
        try { v.currentTime = Math.min(0.5, dur * 0.1); } catch { grab(); }
      } else {
        grab();
      }
    };
    v.src = url;
  });
}

let mediaObserver = null;
let mediaLoadMoreObserver = null;

function createMediaCard(it) {
  const card = document.createElement('div');
  card.className = 'media-card';
  const isVid = it.category === 'Videos';
  const tUrl = thumbUrl(it.path);
  const thumbBox = document.createElement('div');
  thumbBox.className = 'media-thumb';

  const img = document.createElement('img');
  img.alt = '';
  if (isVid) img.className = 'oculto';

  const loadThumbNow = () => {
    if (img.dataset.loaded) return;
    img.dataset.loaded = '1';
    if (isVid) {
      img.onload = () => img.classList.remove('oculto');
      img.onerror = () => {
        img.classList.add('oculto');
        enqueueVideoThumb(it, img);
      };
      img.src = tUrl;
    } else {
      img.onerror = () => { img.onerror = null; img.src = streamUrl(it.path); };
      img.src = tUrl;
    }
  };
  card._loadThumbNow = loadThumbNow;

  thumbBox.appendChild(img);

  if (isVid) {
    const play = document.createElement('div');
    play.className = 'media-play';
    play.textContent = '▶';
    thumbBox.appendChild(play);
  }

  const delBtn = document.createElement('button');
  delBtn.className = 'media-del';
  delBtn.title = 'Move to Trash';
  delBtn.textContent = '🗑 Delete';
  delBtn.onclick = async (e) => {
    e.stopPropagation();
    if (await chamar(delBtn, 'apagarItem', it.path)) {
      toast('Moved to Trash.');
      carregarMedia(true);
    }
  };
  thumbBox.appendChild(delBtn);

  const tag = document.createElement('span');
  tag.className = 'media-tag';
  tag.textContent = `${isVid ? 'Video' : 'Photo'}${it.encrypted ? ' 🔒' : ''}`;
  thumbBox.appendChild(tag);

  const info = document.createElement('div');
  info.className = 'media-info';
  info.innerHTML = `<div class="media-name"></div><div class="media-meta"></div>`;
  info.querySelector('.media-name').textContent = it.name;
  info.querySelector('.media-meta').textContent = `${fmt(it.size)} · ${fmtDate(it.mtime)}`;

  card.append(thumbBox, info);
  card.onclick = () => openMediaModal(it);
  return card;
}

async function carregarMedia(force = true) {
  const showProj = $('optShowProjectMedia') ? $('optShowProjectMedia').checked : false;
  const search = $('mediaSearch').value;
  const sort = $('mediaSort').value;
  const items = await api.listarItens({
    kind: 'media',
    category: mediaCat,
    search,
    includeProjectMedia: showProj,
  });
  if (!items || !items.ok) return;
  let list = items.data || [];
  if (sort === 'oldest') list.sort((a, b) => a.mtime - b.mtime);
  else if (sort === 'largest') list.sort((a, b) => b.size - a.size);
  const sig = `${mediaCat}|${sort}|${showProj}|${search}|${estado?.serverPort}|${list.length}|` + list.slice(0, 120).map((x) => `${x.path}:${x.mtime}:${x.size}`).join(',');
  if (!force && sig === lastMediaSig) return;
  lastMediaSig = sig;
  resetVideoThumbQueue();
  if (mediaObserver) { mediaObserver.disconnect(); mediaObserver = null; }
  if (mediaLoadMoreObserver) { mediaLoadMoreObserver.disconnect(); mediaLoadMoreObserver = null; }

  const grid = $('mediaGrid');
  if (!list.length) { grid.innerHTML = '<p class="vazio">No photos or videos match this filter.</p>'; return; }
  grid.innerHTML = '';

  // Scroll-ahead IntersectionObserver: preloads thumbnails well before they scroll into view
  mediaObserver = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      if (ent.isIntersecting) {
        if (ent.target._loadThumbNow) ent.target._loadThumbNow();
        mediaObserver.unobserve(ent.target);
      }
    }
  }, { rootMargin: '1400px 0px' });

  let rendered = 0;
  const BATCH = 80;
  const sentinel = document.createElement('div');
  sentinel.style.height = '1px';
  sentinel.style.gridColumn = '1 / -1';

  const appendBatch = () => {
    if (sentinel.parentNode) sentinel.remove();
    const slice = list.slice(rendered, rendered + BATCH);
    const frag = document.createDocumentFragment();
    const addedCards = [];
    for (const it of slice) {
      const card = createMediaCard(it);
      frag.appendChild(card);
      mediaObserver.observe(card);
      addedCards.push(card);
    }
    grid.appendChild(frag);
    rendered += slice.length;
    setTimeout(() => {
      for (const c of addedCards) {
        if (c.isConnected && c._loadThumbNow) c._loadThumbNow();
      }
    }, 150);
    if (rendered < list.length) {
      grid.appendChild(sentinel);
      if (mediaLoadMoreObserver) mediaLoadMoreObserver.observe(sentinel);
    }
  };

  mediaLoadMoreObserver = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) appendBatch();
  }, { rootMargin: '1600px 0px' });

  appendBatch();
}

let zoomState = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };
function applyZoomTransform(img) {
  if (!img) return;
  img.style.transform = `translate3d(${zoomState.x}px, ${zoomState.y}px, 0) scale(${zoomState.scale})`;
}
function setZoomControlsVisible(show) {
  $('btZoomOut').classList.toggle('oculto', !show);
  $('btZoomReset').classList.toggle('oculto', !show);
  $('btZoomIn').classList.toggle('oculto', !show);
}
function updateZoom(nextScale) {
  const img = $('modalBody').querySelector('img.zoomable');
  if (!img) return;
  zoomState.scale = Math.max(0.5, Math.min(8, nextScale));
  if (zoomState.scale <= 1) { zoomState.x = 0; zoomState.y = 0; }
  applyZoomTransform(img);
}
$('btZoomIn').onclick = () => updateZoom(zoomState.scale * 1.35);
$('btZoomOut').onclick = () => updateZoom(zoomState.scale / 1.35);
$('btZoomReset').onclick = () => { zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0; applyZoomTransform($('modalBody').querySelector('img.zoomable')); };

function openMediaModal(it) {
  currentModalPath = it.path;
  abortActiveVideoThumbs();
  $('modalTitle').textContent = it.name;
  $('modalMeta').textContent = `${fmt(it.size)} · ${fmtDate(it.mtime)} · ${it.path}`;
  const body = $('modalBody');
  body.classList.remove('zoom-stage', 'dragging');
  zoomState = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };
  const url = streamUrl(it.path, true);
  if (it.category === 'Videos') {
    setZoomControlsVisible(false);
    body.innerHTML = `<video controls autoplay playsinline preload="metadata" src="${url}"></video>`;
    const vid = body.querySelector('video');
    vid.play().catch(() => {});
    vid.onerror = () => {
      body.innerHTML = `<div style="padding:28px;text-align:center;color:var(--suave)"><p>This video codec cannot play in the embedded player.</p><button class="prim btn-sm btFallbackOpenPc">Open on PC Player</button></div>`;
      const b = body.querySelector('.btFallbackOpenPc');
      if (b) b.onclick = () => chamar(b, 'abrirArquivo', it.path);
    };
  } else {
    setZoomControlsVisible(true);
    body.classList.add('zoom-stage');
    body.innerHTML = `<img class="zoomable" src="${url}" alt="">`;
    const img = body.querySelector('img.zoomable');
    body.onwheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      updateZoom(zoomState.scale * factor);
    };
    body.ondblclick = () => {
      if (zoomState.scale > 1.1) { zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0; }
      else { zoomState.scale = 2.2; }
      applyZoomTransform(img);
    };
    body.onpointerdown = (e) => {
      if (zoomState.scale <= 1) return;
      zoomState.dragging = true;
      zoomState.sx = e.clientX - zoomState.x;
      zoomState.sy = e.clientY - zoomState.y;
      body.classList.add('dragging');
      body.setPointerCapture(e.pointerId);
    };
    body.onpointermove = (e) => {
      if (!zoomState.dragging) return;
      zoomState.x = e.clientX - zoomState.sx;
      zoomState.y = e.clientY - zoomState.sy;
      applyZoomTransform(img);
    };
    const stopDrag = () => {
      zoomState.dragging = false;
      body.classList.remove('dragging');
    };
    body.onpointerup = stopDrag;
    body.onpointercancel = stopDrag;
  }
  $('mediaModal').classList.remove('oculto');
}

function closeMediaModal() {
  const body = $('modalBody');
  const vid = body.querySelector('video');
  if (vid) { vid.pause(); vid.removeAttribute('src'); vid.load(); }
  body.onwheel = null; body.ondblclick = null; body.onpointerdown = null; body.onpointermove = null; body.onpointerup = null; body.onpointercancel = null;
  body.classList.remove('zoom-stage', 'dragging');
  body.innerHTML = '';
  setZoomControlsVisible(false);
  $('mediaModal').classList.add('oculto');
  currentModalPath = null;
  pumpVideoThumbs();
}

// ---------- Folder PIN Lock Modal ----------
let pinResolver = null;
let pinMode = 'unlock';
let pinTargetPath = '';
function askFolderPin(mode, folderPath) {
  return new Promise((resolve) => {
    pinResolver = resolve;
    pinMode = mode;
    pinTargetPath = folderPath || '';
    const titles = {
      lock: 'Lock Folder with PIN',
      unlock: 'Unlock Locked Folder',
      remove: 'Remove Folder PIN Lock',
      change: 'Change Folder PIN',
    };
    const labels = {
      lock: 'New PIN (min 4 characters)',
      unlock: 'Enter folder PIN to unlock',
      remove: 'Enter current PIN to remove lock',
      change: 'New PIN (min 4 characters)',
    };
    $('pinModalTitle').textContent = titles[mode] || 'Folder PIN';
    $('pinModalSub').textContent = folderPath || '';
    $('pinInputLabel').textContent = labels[mode] || 'Enter PIN';
    $('pinOldWrap').classList.toggle('oculto', mode !== 'change');
    $('pinConfirmWrap').classList.toggle('oculto', mode !== 'lock' && mode !== 'change');
    $('btPinSwitchChange').classList.toggle('oculto', mode !== 'unlock');
    $('pinOldInput').value = '';
    $('pinInput').value = '';
    $('pinConfirmInput').value = '';
    $('pinModal').classList.remove('oculto');
    setTimeout(() => (mode === 'change' ? $('pinOldInput') : $('pinInput')).focus(), 20);
  });
}
function closePinModal(result) {
  $('pinModal').classList.add('oculto');
  $('pinOldInput').value = '';
  $('pinInput').value = '';
  $('pinConfirmInput').value = '';
  const r = pinResolver;
  pinResolver = null;
  if (r) r(result);
}
$('btPinOk').onclick = () => {
  const pin = $('pinInput').value.trim();
  if (pin.length < 4) return toast('PIN must be at least 4 characters.', true);
  if (pinMode === 'lock' || pinMode === 'change') {
    const confirmPin = $('pinConfirmInput').value.trim();
    if (pin !== confirmPin) return toast('PINs do not match. Please re-enter.', true);
  }
  if (pinMode === 'change') {
    const oldPin = $('pinOldInput').value.trim();
    if (oldPin.length < 4) return toast('Enter your current (old) PIN.', true);
    return closePinModal({ oldPin, newPin: pin });
  }
  closePinModal(pin);
};
$('btPinSwitchChange').onclick = async () => {
  const target = pinTargetPath;
  closePinModal(null);
  const res = await askFolderPin('change', target);
  if (res && await chamar(null, 'changeFolderPin', target, res.oldPin, res.newPin)) {
    toast('Folder PIN changed!');
  }
};
$('btPinCancel').onclick = () => closePinModal(null);
$('btPinCancelTop').onclick = () => closePinModal(null);
$('pinBackdrop').onclick = () => closePinModal(null);
for (const inp of [$('pinOldInput'), $('pinInput'), $('pinConfirmInput')]) {
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('btPinOk').click(); }
    else if (e.key === 'Escape') { e.preventDefault(); closePinModal(null); }
  });
}

api.aoPedirPinPasta(async (folderPath) => {
  if (!folderPath || pinResolver) return;
  const pin = await askFolderPin('unlock', folderPath);
  if (!pin) return;
  if (await chamar(null, 'unlockFolder', folderPath, pin)) {
    toast(`Unlocked ${folderPath}! Refresh Explorer if needed.`);
    if (telaAtual === 'arquivos') carregarArquivos(true);
  }
});

// ---------- Files & Folders Browser + Trash + Breadcrumbs ----------
let renameResolver = null;
function askRename(currentName) {
  return new Promise((resolve) => {
    renameResolver = resolve;
    $('renameOldName').textContent = currentName || '';
    $('renameInput').value = currentName || '';
    $('renameModal').classList.remove('oculto');
    setTimeout(() => { const i = $('renameInput'); i.focus(); i.select(); }, 20);
  });
}
function closeRename(result) {
  $('renameModal').classList.add('oculto');
  const r = renameResolver;
  renameResolver = null;
  if (r) r(result);
}
$('btRenameOk').onclick = () => {
  const n = $('renameInput').value.trim();
  if (!n) return toast('Enter a valid name.', true);
  closeRename(n);
};
$('btRenameCancel').onclick = () => closeRename(null);
$('btRenameCancelTop').onclick = () => closeRename(null);
$('renameBackdrop').onclick = () => closeRename(null);
$('renameInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('btRenameOk').click(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeRename(null); }
});

function renderBreadcrumb() {
  const bc = $('fileBreadcrumb');
  const show = (fileCat === 'all' || fileCat === 'folders') && !$('fileSearch').value.trim();
  bc.classList.toggle('oculto', !show);
  if (!show) return;
  const parts = currentDir === '/' ? [] : currentDir.split('/').filter(Boolean);
  bc.innerHTML = '';
  const rootBtn = document.createElement('button');
  rootBtn.textContent = '🏠 Root';
  rootBtn.onclick = () => { currentDir = '/'; carregarArquivos(true); };
  bc.appendChild(rootBtn);
  let acc = '';
  for (const seg of parts) {
    acc += '/' + seg;
    const target = acc;
    const sep = document.createElement('span');
    sep.textContent = '/';
    bc.appendChild(sep);
    const b = document.createElement('button');
    b.textContent = seg;
    b.onclick = () => { currentDir = target; carregarArquivos(true); };
    bc.appendChild(b);
  }
}

function openTrashPreview(it) {
  const ext = (it.name || '').split('.').pop().toLowerCase();
  const isVid = /^(mp4|mkv|mov|avi|wmv|webm|m4v|3gp)$/i.test(ext);
  const isImg = /^(jpe?g|png|gif|webp|bmp|svg)$/i.test(ext);
  if (!isVid && !isImg) return toast('Preview is available for photos and videos. Restore to open other files.', true);
  const port = estado?.serverPort;
  const tok = estado?.serverToken || '';
  if (!port) return;
  const url = `http://127.0.0.1:${port}/__trash?id=${encodeURIComponent(it.id)}&token=${encodeURIComponent(tok)}`;
  currentModalPath = null;
  abortActiveVideoThumbs();
  $('modalTitle').textContent = `🗑 ${it.name} (Trash)`;
  $('modalMeta').textContent = `${fmt(it.size)} · Deleted ${fmtDate(it.deletedAt)} · ${it.path}`;
  const body = $('modalBody');
  body.classList.remove('zoom-stage', 'dragging');
  zoomState = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };
  if (isVid) {
    setZoomControlsVisible(false);
    body.innerHTML = `<video controls autoplay playsinline preload="metadata" src="${url}"></video>`;
    body.querySelector('video').play().catch(() => {});
  } else {
    setZoomControlsVisible(true);
    body.classList.add('zoom-stage');
    body.innerHTML = `<img class="zoomable" src="${url}" alt="">`;
    const img = body.querySelector('img.zoomable');
    body.onwheel = (e) => { e.preventDefault(); updateZoom(zoomState.scale * (e.deltaY < 0 ? 1.18 : 1 / 1.18)); };
    body.ondblclick = () => { zoomState.scale = zoomState.scale > 1.1 ? 1 : 2.2; if (zoomState.scale === 1) { zoomState.x = 0; zoomState.y = 0; } applyZoomTransform(img); };
    body.onpointerdown = (e) => { if (zoomState.scale <= 1) return; zoomState.dragging = true; zoomState.sx = e.clientX - zoomState.x; zoomState.sy = e.clientY - zoomState.y; body.classList.add('dragging'); body.setPointerCapture(e.pointerId); };
    body.onpointermove = (e) => { if (!zoomState.dragging) return; zoomState.x = e.clientX - zoomState.sx; zoomState.y = e.clientY - zoomState.sy; applyZoomTransform(img); };
    const stopDrag = () => { zoomState.dragging = false; body.classList.remove('dragging'); };
    body.onpointerup = stopDrag;
    body.onpointercancel = stopDrag;
  }
  $('mediaModal').classList.remove('oculto');
}

async function carregarArquivos(force = true) {
  const isTrash = fileCat === 'trash';
  $('btEmptyTrash').classList.toggle('oculto', !isTrash);
  $('btNovaPasta').classList.toggle('oculto', isTrash);
  $('btUploadFiles').classList.toggle('oculto', isTrash);
  $('btMoveFilesFromPc').classList.toggle('oculto', isTrash);
  $('btMoveFoldersFromPc').classList.toggle('oculto', isTrash);
  $('fileDropZone').classList.toggle('oculto', isTrash);
  renderBreadcrumb();

  const el = $('fileList');
  if (isTrash) {
    const res = await api.listarLixeira();
    if (!res || !res.ok) return;
    const list = res.data || [];
    const sig = 'trash|' + list.map((x) => x.id).join(',');
    if (!force && sig === lastFilesSig) return;
    lastFilesSig = sig;
    if (!list.length) { el.innerHTML = '<p class="vazio" style="padding:14px">Trash is empty.</p>'; return; }
    el.innerHTML = '<div class="file-row hdr"><span></span><span>Deleted File &amp; Original Path</span><span>Type</span><span>Deleted</span><span>Size</span><span>Action</span></div>';
    for (const it of list) {
      const row = document.createElement('div');
      row.className = 'file-row folder-row';
      row.innerHTML = `<span>🗑</span><div><span class="file-name"></span><small class="file-sub"></small></div><span>Trash</span><span></span><span></span><div class="acoes"></div>`;
      row.querySelector('.file-name').textContent = it.name;
      row.querySelector('.file-sub').textContent = it.path;
      row.children[3].textContent = fmtDate(it.deletedAt);
      row.children[4].textContent = fmt(it.size);
      row.onclick = (e) => { if (!e.target.closest('button')) openTrashPreview(it); };
      const acts = row.children[5];
      const bView = document.createElement('button');
      bView.className = 'sec btn-sm'; bView.textContent = '👁 View';
      bView.onclick = (e) => { e.stopPropagation(); openTrashPreview(it); };
      const bRes = document.createElement('button');
      bRes.className = 'prim btn-sm'; bRes.textContent = 'Restore';
      bRes.onclick = async (e) => { e.stopPropagation(); if (await chamar(bRes, 'restaurarLixeira', it.id)) { toast('Restored!'); carregarArquivos(true); } };
      const bPur = document.createElement('button');
      bPur.className = 'perigo btn-sm'; bPur.textContent = 'Delete';
      bPur.onclick = async (e) => { e.stopPropagation(); if (await chamar(bPur, 'esvaziarLixeira', it.id)) { toast('Permanently deleted.'); carregarArquivos(true); } };
      acts.append(bView, bRes, bPur);
      el.appendChild(row);
    }
    return;
  }

  const search = $('fileSearch').value;
  const items = await api.listarItens({ kind: 'files', category: fileCat, search, dir: currentDir });
  if (!items || !items.ok) return;
  const list = items.data || [];
  const sig = `${fileCat}|${currentDir}|${search}|` + list.slice(0, 400).map((x) => `${x.path}:${x.type}:${x.mtime}:${x.size}:${x.locked ? 1 : 0}:${x.hasLock ? 1 : 0}`).join(',');
  if (!force && sig === lastFilesSig) return;
  lastFilesSig = sig;
  if (!list.length) { el.innerHTML = '<p class="vazio" style="padding:14px">No files or folders here yet.</p>'; return; }
  el.innerHTML = '<div class="file-row hdr"><span></span><span>Name &amp; Path</span><span>Type</span><span>Date</span><span>Size</span><span>Action</span></div>';
  for (const it of list.slice(0, 400)) {
    const row = document.createElement('div');
    row.className = 'file-row' + (it.type === 'dir' ? ' folder-row' : '');
    const icon = it.type === 'dir' ? (it.locked ? '🔒' : '📁') : (it.category === 'Documents' ? '📄' : it.category === 'Archives' ? '🗜️' : it.category === 'Programs' ? '⚙️' : '📎');
    row.innerHTML = `<span>${icon}</span><div><span class="file-name"></span><small class="file-sub"></small></div><span></span><span></span><span></span><div class="acoes"></div>`;
    const lockTag = it.type === 'dir' ? (it.locked ? ' 🔒 Locked' : (it.hasLock ? ' 🔓 Unlocked' : '')) : '';
    row.querySelector('.file-name').textContent = it.name + lockTag + (it.encrypted ? ' 🔒' : '') + (it.localOnly ? ' ⚡Local' : '');
    row.querySelector('.file-sub').textContent = it.path;
    row.children[2].textContent = it.type === 'dir' ? (it.locked ? 'Locked Folder' : 'Folder') : it.category;
    row.children[3].textContent = fmtDate(it.mtime);
    row.children[4].textContent = it.type === 'dir' ? '—' : fmt(it.size);
    if (it.type === 'dir') {
      row.onclick = async (e) => {
        if (e.target.closest('button')) return;
        if (it.locked) {
          const pin = await askFolderPin('unlock', it.path);
          if (!pin) return;
          if (!(await chamar(null, 'unlockFolder', it.path, pin))) return;
          toast(`Unlocked ${it.name}!`);
        }
        currentDir = it.path;
        fileCat = 'all';
        $('fileFilters').querySelectorAll('.pill').forEach((x) => x.classList.toggle('ativo', x.dataset.cat === 'all'));
        carregarArquivos(true);
      };
    }
    const acts = row.children[5];
    if (it.type === 'dir') {
      if (it.locked) {
        const bUnl = document.createElement('button');
        bUnl.className = 'prim btn-sm'; bUnl.textContent = '🔓 Unlock';
        bUnl.onclick = async (e) => {
          e.stopPropagation();
          const pin = await askFolderPin('unlock', it.path);
          if (pin && await chamar(bUnl, 'unlockFolder', it.path, pin)) {
            toast(`Unlocked ${it.name}!`);
            carregarArquivos(true);
          }
        };
        const bChgPin = document.createElement('button');
        bChgPin.className = 'sec btn-sm'; bChgPin.textContent = '🔑 PIN';
        bChgPin.title = 'Change folder PIN';
        bChgPin.onclick = async (e) => {
          e.stopPropagation();
          const res = await askFolderPin('change', it.path);
          if (res && await chamar(bChgPin, 'changeFolderPin', it.path, res.oldPin, res.newPin)) { toast('Folder PIN changed!'); }
        };
        const bRemPin = document.createElement('button');
        bRemPin.className = 'sec btn-sm'; bRemPin.textContent = '✕ Remove';
        bRemPin.title = 'Remove PIN lock';
        bRemPin.onclick = async (e) => {
          e.stopPropagation();
          const pin = await askFolderPin('remove', it.path);
          if (pin && await chamar(bRemPin, 'removeFolderLock', it.path, pin)) { toast('Folder PIN removed.'); carregarArquivos(true); }
        };
        acts.append(bUnl, bChgPin, bRemPin);
      } else if (it.hasLock) {
        const bReLock = document.createElement('button');
        bReLock.className = 'sec btn-sm'; bReLock.textContent = '🔒 Lock';
        bReLock.title = 'Lock folder again';
        bReLock.onclick = async (e) => {
          e.stopPropagation();
          if (await chamar(bReLock, 'lockFolder', it.path)) { toast('Folder locked.'); carregarArquivos(true); }
        };
        const bChgPin = document.createElement('button');
        bChgPin.className = 'sec btn-sm'; bChgPin.textContent = '🔑 PIN';
        bChgPin.title = 'Change folder PIN';
        bChgPin.onclick = async (e) => {
          e.stopPropagation();
          const res = await askFolderPin('change', it.path);
          if (res && await chamar(bChgPin, 'changeFolderPin', it.path, res.oldPin, res.newPin)) { toast('Folder PIN changed!'); }
        };
        const bRemPin = document.createElement('button');
        bRemPin.className = 'sec btn-sm'; bRemPin.textContent = '✕ Remove';
        bRemPin.title = 'Remove PIN lock';
        bRemPin.onclick = async (e) => {
          e.stopPropagation();
          const pin = await askFolderPin('remove', it.path);
          if (pin && await chamar(bRemPin, 'removeFolderLock', it.path, pin)) { toast('Folder PIN removed.'); carregarArquivos(true); }
        };
        acts.append(bReLock, bChgPin, bRemPin);
      } else {
        const bLock = document.createElement('button');
        bLock.className = 'sec btn-sm'; bLock.textContent = '🔒 Lock';
        bLock.title = 'Lock folder with PIN';
        bLock.onclick = async (e) => {
          e.stopPropagation();
          const pin = await askFolderPin('lock', it.path);
          if (pin && await chamar(bLock, 'setFolderLock', it.path, pin)) { toast('Folder locked with PIN!'); carregarArquivos(true); }
        };
        acts.appendChild(bLock);
      }
    }
    if (it.type === 'file') {
      const bOpen = document.createElement('button');
      bOpen.className = 'sec btn-sm act-open'; bOpen.textContent = 'Open';
      bOpen.onclick = () => {
        if (it.category === 'Videos' || it.category === 'Photos') openMediaModal(it);
        else chamar(bOpen, 'abrirArquivo', it.path);
      };
      const bSave = document.createElement('button');
      bSave.className = 'sec btn-sm act-dl'; bSave.textContent = '⬇'; bSave.title = 'Download to PC';
      bSave.onclick = async () => { if (await chamar(bSave, 'baixarArquivo', it.path)) toast('Saved to PC!'); };
      acts.append(bOpen, bSave);
    }
    const bRen = document.createElement('button');
    bRen.className = 'sec btn-sm act-ren'; bRen.textContent = '✏️'; bRen.title = 'Rename';
    bRen.onclick = async (e) => {
      if (e) e.stopPropagation();
      const n = await askRename(it.name);
      if (n && n !== it.name && await chamar(bRen, 'renomearItem', it.path, n)) { toast('Renamed.'); carregarArquivos(true); }
    };
    const bDel = document.createElement('button');
    bDel.className = 'perigo btn-sm act-del'; bDel.textContent = 'Delete';
    bDel.onclick = async () => {
      if (await chamar(bDel, 'apagarItem', it.path)) { toast('Moved to Trash.'); carregarArquivos(true); }
    };
    acts.append(bRen, bDel);
    el.appendChild(row);
  }
}

// ---------- Navigation & Events ----------
document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.nav').forEach((x) => x.classList.toggle('ativo', x === b));
  telaAtual = b.dataset.tela;
  if (telaAtual === 'opcoes') {
    carregarOpcoes();
    const uKey = estado && estado.user ? `${estado.user.id}:${estado.channel ? estado.channel.id : ''}` : null;
    if (uKey && settingsChannelsUserKey !== uKey) loadSettingsPrivateChannels(false);
  }
  if (estado) render(estado);
}));

$('mediaFilters').querySelectorAll('.pill').forEach((p) => p.addEventListener('click', () => {
  $('mediaFilters').querySelectorAll('.pill').forEach((x) => x.classList.toggle('ativo', x === p));
  mediaCat = p.dataset.cat;
  carregarMedia();
}));
$('mediaSearch').addEventListener('input', carregarMedia);
$('mediaSort').addEventListener('change', carregarMedia);
$('optShowProjectMedia').addEventListener('change', carregarMedia);

$('fileFilters').querySelectorAll('.pill').forEach((p) => p.addEventListener('click', () => {
  $('fileFilters').querySelectorAll('.pill').forEach((x) => x.classList.toggle('ativo', x === p));
  fileCat = p.dataset.cat;
  carregarArquivos();
}));
$('fileSearch').addEventListener('input', carregarArquivos);

$('btNovaPasta').onclick = () => { $('novaPastaBox').classList.remove('oculto'); $('novaPastaNome').focus(); };
$('btCriarPastaCancel').onclick = () => { $('novaPastaBox').classList.add('oculto'); $('novaPastaNome').value = ''; };
$('btCriarPastaOk').onclick = async () => {
  const name = $('novaPastaNome').value.trim();
  if (!name) return toast('Enter a folder name.', true);
  if (await chamar($('btCriarPastaOk'), 'criarPasta', currentDir, name)) {
    $('novaPastaNome').value = '';
    $('novaPastaBox').classList.add('oculto');
    toast(estado && estado.folderChannels ? 'Folder & private archived/muted channel created!' : 'Folder created!');
    carregarArquivos();
  }
};

$('btUploadFiles').onclick = async () => {
  const r = await chamar($('btUploadFiles'), 'escolherEEnviarArquivos', currentDir);
  if (r) { toast(`Uploaded ${r.uploaded} file(s)${r.deduped ? ` (${r.deduped} deduplicated)` : ''}!`); carregarArquivos(); }
};
$('btMoveFilesFromPc').onclick = async () => {
  const r = await chamar($('btMoveFilesFromPc'), 'escolherEMoverParaDrive', currentDir, 'files');
  if (r) { toast(`Moved ${r.moved || r.uploaded} file(s) from PC to TB Drive!`); carregarArquivos(true); }
};
$('btMoveFoldersFromPc').onclick = async () => {
  const r = await chamar($('btMoveFoldersFromPc'), 'escolherEMoverParaDrive', currentDir, 'folders');
  if (r) { toast(`Moved ${r.moved || r.uploaded} file(s) from PC folder(s) to TB Drive!`); carregarArquivos(true); }
};
$('btUploadMedia').onclick = async () => {
  const r = await chamar($('btUploadMedia'), 'escolherEEnviarArquivos', '/');
  if (r) { toast(`Uploaded ${r.uploaded} file(s)${r.deduped ? ` (${r.deduped} deduplicated)` : ''}!`); carregarMedia(); }
};
$('btEmptyTrash').onclick = async () => {
  if (!confirm('Permanently delete all items in Trash from Telegram?')) return;
  await chamar($('btEmptyTrash'), 'esvaziarLixeira', 'all');
  toast('Trash emptied.');
  carregarArquivos();
};
const dz = $('fileDropZone');
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
dz.addEventListener('drop', async (e) => {
  e.preventDefault(); dz.classList.remove('dragover');
  const paths = [...(e.dataTransfer?.files || [])].map((f) => f.path).filter(Boolean);
  if (!paths.length) return;
  const r = await chamar(null, 'enviarCaminhos', paths, currentDir);
  if (r) { toast(`Uploaded ${r.uploaded} file(s)${r.deduped ? ` (${r.deduped} deduplicated)` : ''}!`); carregarArquivos(); }
});
$('btPauseUploads').onclick = () => chamar($('btPauseUploads'), 'setControleUpload', { paused: !(estado && estado.uploadPaused) });

$('btModalClose').onclick = closeMediaModal;
$('mediaBackdrop').onclick = closeMediaModal;
$('btModalDownload').onclick = async () => { if (currentModalPath && await chamar($('btModalDownload'), 'baixarArquivo', currentModalPath)) toast('Saved to PC!'); };
$('btModalOpenPc').onclick = () => { if (currentModalPath) chamar($('btModalOpenPc'), 'abrirArquivo', currentModalPath); };
$('btModalDelete').onclick = async () => {
  if (!currentModalPath) return;
  const p = currentModalPath;
  if (await chamar($('btModalDelete'), 'apagarItem', p)) {
    closeMediaModal();
    toast('Moved to Trash.');
    if (telaAtual === 'media') carregarMedia(true);
    if (telaAtual === 'arquivos') carregarArquivos(true);
  }
};

// Theme quick toggle
$('btThemeQuick').onclick = () => chamar(null, 'setTheme', (estado && estado.theme === 'light') ? 'dark' : 'light');
$('btThemeDark').onclick = () => chamar(null, 'setTheme', 'dark');
$('btThemeLight').onclick = () => chamar(null, 'setTheme', 'light');

// Login & API Key (direct clickable links open external browser)
document.querySelectorAll('[data-external-url]').forEach((el) => {
  el.addEventListener('click', (e) => {
    e.preventDefault();
    chamar(null, 'abrirUrl', el.dataset.externalUrl || 'https://my.telegram.org/apps');
  });
});
function normalizaTelefone(p, countrySelect) {
  const s = String(p || '').trim();
  if (!s) return null;
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  else if (!s.startsWith('+')) {
    const country = phoneCountryByRegion.get(countrySelect?.value) || phoneCountryByRegion.get('US');
    if (!country) return null;
    if (d.startsWith(country.callingCode) && d.length > country.callingCode.length + 7) return d.length <= 15 ? '+' + d : null;
    d = country.callingCode + d.replace(/^0+/, '');
  }
  return d.length >= 8 && d.length <= 15 ? '+' + d : null;
}
const phoneCountryByRegion = new Map();
function regionFlag(region) {
  return [...region].map((c) => String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 65)).join('');
}
function detectedPhoneRegion(available) {
  const byZone = {
    'Asia/Dhaka': 'BD', 'Asia/Karachi': 'PK', 'Asia/Kolkata': 'IN', 'Asia/Kathmandu': 'NP',
    'Asia/Colombo': 'LK', 'Asia/Tokyo': 'JP', 'Asia/Seoul': 'KR', 'Asia/Shanghai': 'CN',
    'Asia/Singapore': 'SG', 'Asia/Bangkok': 'TH', 'Asia/Jakarta': 'ID', 'Asia/Kuala_Lumpur': 'MY',
    'Asia/Dubai': 'AE', 'Europe/London': 'GB', 'Europe/Paris': 'FR', 'America/New_York': 'US',
    'America/Toronto': 'CA', 'America/Sao_Paulo': 'BR', 'Australia/Sydney': 'AU', 'Africa/Cairo': 'EG',
  };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (available.has(byZone[zone])) return byZone[zone];
  for (const lang of navigator.languages || [navigator.language]) {
    const match = String(lang || '').replace('_', '-').match(/-([a-z]{2})(?:-|$)/i);
    if (match && available.has(match[1].toUpperCase())) return match[1].toUpperCase();
  }
  return available.has('US') ? 'US' : available.values().next().value;
}
async function initPhoneCountryPickers() {
  const result = await api.phoneCountries();
  if (!result?.ok || !Array.isArray(result.data)) return;
  const names = new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' });
  const countries = result.data.map(({ region, callingCode }) => ({
    region, callingCode, name: names.of(region) || region,
  })).sort((a, b) => a.name.localeCompare(b.name, navigator.language || 'en'));
  for (const country of countries) phoneCountryByRegion.set(country.region, country);
  const preferred = detectedPhoneRegion(new Set(phoneCountryByRegion.keys()));
  for (const id of ['telCountry', 'bTelCountry']) {
    const select = $(id);
    if (!select) continue;
    const options = document.createDocumentFragment();
    for (const country of countries) {
      const option = document.createElement('option');
      option.value = country.region;
      option.textContent = `${regionFlag(country.region)} ${country.name} (+${country.callingCode})`;
      options.appendChild(option);
    }
    select.replaceChildren(options);
    select.value = preferred;
  }
}
function updatePhonePreview() {
  const v = $('tel').value.trim(), n = normalizaTelefone(v, $('telCountry'));
  $('telPrevia').textContent = v ? (n ? 'Code will be sent to: ' + n : 'Enter a complete phone number.') : '';
}
$('tel').addEventListener('input', updatePhonePreview);
$('telCountry').addEventListener('change', updatePhonePreview);
initPhoneCountryPickers().catch(() => {});
$('abas').querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
  aba = b.dataset.aba;
  if (aba === 'tel') { api.qrCancelar(); setTimeout(() => $('tel').focus(), 50); }
  else qrPedido = false;
  if (estado) render(estado);
}));
api.aoErro((m) => { toast(m, true); qrPedido = aba === 'qr'; setTimeout(() => { qrPedido = false; if (estado) render(estado); }, 5000); });
$('btCodigo').onclick = async () => {
  const phone = normalizaTelefone($('tel').value, $('telCountry'));
  if (!phone) return toast('Enter a complete phone number and check its country code.', true);
  const r = await chamar($('btCodigo'), 'enviarCodigo', phone);
  if (r) { $('dicaCod').textContent = r.viaApp ? 'Code arrived in your Telegram app.' : 'Code sent via SMS.'; setTimeout(() => $('cod').focus(), 50); }
};
$('btVoltarTel').onclick = () => { aba = 'tel'; render({ ...estado, status: 'desconectado' }); };
$('btEntrar').onclick = async () => {
  const r = await chamar($('btEntrar'), 'entrar', $('cod').value);
  if (r && !r.needPassword) toast('Account verified! Select your Main private channel.');
  if (r && r.needPassword) setTimeout(() => $('senha').focus(), 50);
};
$('btSenha').onclick = async () => {
  const r = await chamar($('btSenha'), 'senha', $('senha').value);
  $('senha').value = '';
  if (r) toast('Account verified! Select your Main private channel.');
};

function renderChannelRows(containerEl, channels, filterText, activeId, onPick, pickLabel) {
  if (!containerEl) return;
  const q = String(filterText || '').trim().toLowerCase();
  const filtered = (channels || []).filter((c) => !q || String(c.title || '').toLowerCase().includes(q));
  containerEl.innerHTML = '';
  if (!filtered.length) {
    containerEl.innerHTML = `<p class="vazio" style="padding:10px">${q ? 'No matching private channels.' : 'No private channels found on this Telegram account yet.'}</p>`;
    return;
  }
  for (const ch of filtered) {
    const row = document.createElement('div');
    row.className = 'conv';
    const isAct = activeId && String(ch.id) === String(activeId);
    const kindBadge = ch.isBackup
      ? '<span class="badge">TB Drive Backup</span>'
      : ch.isTbDrive
        ? '<span class="badge ok">TB Drive</span>'
        : '<span class="badge">Private Channel</span>';
    row.innerHTML = `<span style="flex:1;min-width:0"><b style="word-break:break-word"></b> <small class="dica"></small></span>${kindBadge}`;
    row.querySelector('b').textContent = ch.title || 'Untitled';
    row.querySelector('small').textContent = ch.participantsCount ? `(${ch.participantsCount} members)` : '';
    if (isAct) {
      const actBadge = document.createElement('span');
      actBadge.className = 'badge ok';
      actBadge.textContent = '● Active Main';
      row.appendChild(actBadge);
    } else {
      const btn = document.createElement('button');
      btn.className = ch.isTbDrive && !ch.isBackup ? 'prim btn-sm' : 'sec btn-sm';
      btn.textContent = pickLabel;
      btn.onclick = () => onPick(ch, btn);
      row.appendChild(btn);
    }
    containerEl.appendChild(row);
  }
}

function renderLoginChannelPicker(s) {
  const lc = s.loginChannels || {};
  $('loginCanalUserBadge').textContent = s.user ? (s.user.name || s.user.phone || 'Connected') : 'Connected';
  const st = lc.stats || {};
  $('loginCanalCounts').innerHTML = `
    <span class="badge ok">TB Drive Channels: ${st.tbDriveMainCount ?? 0}</span>
    <span class="badge">Total Private Channels: ${st.totalPrivate ?? 0}</span>
  `;
  $('loginCanalLoading').classList.toggle('oculto', !lc.loading);
  const errEl = $('erroCanalLogin');
  if (lc.error) { errEl.textContent = lc.error; errEl.classList.remove('oculto'); }
  else { errEl.classList.add('oculto'); }
  renderChannelRows(
    $('listaCanaisLogin'),
    lc.channels || [],
    $('filtroCanalLogin').value,
    null,
    async (ch, btn) => {
      toast(`Connecting "${ch.title}" as Main Telegram...`);
      if (await chamar(btn, 'selecionarCanalLogin', { channelId: ch.id })) {
        toast(`Logged into "${ch.title}"!`);
      }
    },
    'Login as Main'
  );
}

$('filtroCanalLogin').addEventListener('input', () => { if (estado && estado.status === 'escolhendo-canal') renderLoginChannelPicker(estado); });
$('btRecarregarCanaisLogin').onclick = () => chamar($('btRecarregarCanaisLogin'), 'recarregarCanaisLogin');
$('btCriarCanalLogin').onclick = async () => {
  const name = ($('novoCanalLoginNome').value || '').trim() || 'TB Drive';
  toast(`Creating channel "${name}" and signing in...`);
  if (await chamar($('btCriarCanalLogin'), 'selecionarCanalLogin', { createTitle: name })) {
    $('novoCanalLoginNome').value = '';
    toast(`Created & logged into "${name}"!`);
  }
};
$('btCancelarCanalLogin').onclick = async () => {
  qrPedido = false;
  await chamar($('btCancelarCanalLogin'), 'cancelarCanalLogin');
};
for (const [inp, bt] of [['tel', 'btCodigo'], ['cod', 'btEntrar'], ['senha', 'btSenha']]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}

$('btMontar').onclick = async () => { toast('Mounting TB Drive...'); if (await chamar($('btMontar'), 'montar', $('letra').value)) toast('Drive mounted!'); };
$('btAbrir').onclick = () => api.abrirUnidade();
$('btOutraConta').onclick = () => { qrPedido = false; api.pararReconexao(); };
$('btWinfsp').onclick = async () => { toast('Installing WinFsp...'); if (await chamar($('btWinfsp'), 'instalarWinfsp')) toast('WinFsp installed!'); };
$('letra').addEventListener('focus', () => api.letras());

// First-time Encryption Setup + Unlock
$('btSetupCifra').onclick = async () => {
  if ($('setupCifra1').value.length < 6) return toast('Password must be at least 6 characters.', true);
  if ($('setupCifra1').value !== $('setupCifra2').value) return toast('Passwords do not match.', true);
  if (await chamar($('btSetupCifra'), 'cifraLigar', $('setupCifra1').value)) {
    $('setupCifra1').value = ''; $('setupCifra2').value = '';
    toast('AES-256 Encryption enabled!');
  }
};
$('btSkipCifra').onclick = async () => {
  if (!confirm('Turn off encryption? Files uploaded without encryption can be viewed directly in Telegram.')) return;
  if (await chamar($('btSkipCifra'), 'cifraDesligar')) toast('Encryption turned off.');
};
$('btUnlockCifraDash').onclick = async () => {
  if (await chamar($('btUnlockCifraDash'), 'cifraDesbloquear', $('unlockCifraInput').value)) {
    $('unlockCifraInput').value = '';
    toast('Drive unlocked!');
  }
};

// Settings Options
const DEFAULT_CACHE_GB = 5;
const DEFAULT_PREV_GB = 2;
const parseSizeInput = (value, fallback) => {
  const s = String(value == null ? '' : value).replace(/gb/ig, '').trim();
  if (!s || /^auto/i.test(s)) return fallback;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const atualizaToggles = () => {
  $('optCache').classList.toggle('oculto', !$('optDiskCache').checked);
  $('optPrevias').classList.toggle('oculto', !$('optPrevCache').checked);
  if ($('optDiskCache').checked && !$('optCache').value.trim()) $('optCache').value = String(DEFAULT_CACHE_GB);
  if ($('optPrevCache').checked && !$('optPrevias').value.trim()) $('optPrevias').value = String(DEFAULT_PREV_GB);
};
let cacheSaveTimer = null;
async function autoSaveCacheOptions(silent = false) {
  const diskOn = $('optDiskCache').checked;
  const prevOn = $('optPrevCache').checked;
  const cacheGB = parseSizeInput($('optCache').value, DEFAULT_CACHE_GB);
  const prevGB = parseSizeInput($('optPrevias').value, DEFAULT_PREV_GB);
  const r = await chamar(null, 'salvarOpcoes', {
    cacheSizeGB: cacheGB,
    modoEnvio: diskOn ? 'cache' : 'direto',
    cachePreviasMB: prevOn ? Math.round(prevGB * 1024) : 0,
  });
  if (r && !silent) {
    if (r.remontar === 'feito') toast('Cache settings auto-saved & drive remounted!');
    else if (r.remontar === 'depois') toast('Cache settings saved! Remount will apply after upload.');
    else toast('Cache settings auto-saved!');
  }
}
const scheduleAutoSaveCache = () => {
  clearTimeout(cacheSaveTimer);
  cacheSaveTimer = setTimeout(() => autoSaveCacheOptions(false), 700);
};
const atualizaSyncModo = () => {
  const isHorario = $('optSyncModo').value === 'horario';
  $('lblSyncIntervalo').classList.toggle('oculto', isHorario);
  $('lblSyncHorario').classList.toggle('oculto', !isHorario);
};
$('optDiskCache').addEventListener('change', () => { atualizaToggles(); autoSaveCacheOptions(false); });
$('optPrevCache').addEventListener('change', () => { atualizaToggles(); autoSaveCacheOptions(false); });
$('optCache').addEventListener('input', scheduleAutoSaveCache);
$('optCache').addEventListener('change', () => { clearTimeout(cacheSaveTimer); autoSaveCacheOptions(false); });
$('optPrevias').addEventListener('input', scheduleAutoSaveCache);
$('optPrevias').addEventListener('change', () => { clearTimeout(cacheSaveTimer); autoSaveCacheOptions(false); });
$('optSyncModo').addEventListener('change', atualizaSyncModo);
$('optAutoMount').addEventListener('change', async () => {
  if (await chamar(null, 'salvarOpcoes', { autoMount: $('optAutoMount').checked })) {
    toast($('optAutoMount').checked ? 'Auto Mount ON (drive mounted).' : 'Auto Mount OFF (drive unmounted).');
  }
});
$('optAutoStart').addEventListener('change', async () => {
  if (await chamar(null, 'salvarOpcoes', { autoStart: $('optAutoStart').checked })) {
    toast($('optAutoStart').checked ? 'Start with Windows ON.' : 'Start with Windows OFF.');
  }
});
$('optMiniaturas').addEventListener('change', async () => {
  if (await chamar(null, 'salvarOpcoes', { miniaturas: $('optMiniaturas').checked })) {
    toast($('optMiniaturas').checked ? 'Preload Thumbnails ON.' : 'Preload Thumbnails OFF.');
  }
});
async function carregarOpcoes() {
  const o = await chamar(null, 'opcoes');
  if (!o) return;
  $('optAutoMount').checked = o.autoMount !== false;
  $('optAutoStart').checked = !!o.autoStart;
  const cacheOn = o.modoEnvio === 'cache';
  $('optDiskCache').checked = cacheOn;
  $('optCache').value = String(Number(o.cacheSizeGB) || DEFAULT_CACHE_GB);
  $('optMiniaturas').checked = o.miniaturas === true;
  const prevMB = o.cachePreviasMB ?? (DEFAULT_PREV_GB * 1024);
  $('optPrevCache').checked = prevMB > 0;
  const prevGB = prevMB > 0 ? +(prevMB / 1024).toFixed(2) : DEFAULT_PREV_GB;
  $('optPrevias').value = String(prevGB);
  $('optCifrarIndice').checked = o.cifrarIndice !== false;
  if (estado && estado.sync) {
    $('optSyncAuto').checked = estado.sync.auto !== false;
    $('optSyncModo').value = estado.sync.modo === 'horario' ? 'horario' : 'intervalo';
    $('optSyncIntervalo').value = estado.sync.intervaloMin || 15;
    $('optSyncHorario').value = estado.sync.horario || '03:00';
    atualizaSyncModo();
  }
  pastaCacheEscolhida = undefined;
  $('infoPastaCache').textContent = 'Cache folder: ' + o.pastaCache;
  atualizaToggles();
}
$('btPastaCache').onclick = async () => { const p = await chamar($('btPastaCache'), 'escolherPastaCache'); if (p) { pastaCacheEscolhida = p; $('infoPastaCache').textContent = p + ' (click Save)'; } };
$('btPastaPadrao').onclick = () => { pastaCacheEscolhida = ''; $('infoPastaCache').textContent = 'Default folder (click Save)'; };
$('btSalvarOpc').onclick = async () => {
  const diskOn = $('optDiskCache').checked;
  const prevOn = $('optPrevCache').checked;
  const o = {
    autoMount: $('optAutoMount').checked,
    autoStart: $('optAutoStart').checked,
    cacheSizeGB: parseSizeInput($('optCache').value, DEFAULT_CACHE_GB),
    modoEnvio: diskOn ? 'cache' : 'direto',
    miniaturas: $('optMiniaturas').checked,
    cachePreviasMB: prevOn ? Math.round(parseSizeInput($('optPrevias').value, DEFAULT_PREV_GB) * 1024) : 0,
    cifrarIndice: $('optCifrarIndice').checked,
  };
  if (pastaCacheEscolhida !== undefined) o.pastaCache = pastaCacheEscolhida;
  const r = await chamar($('btSalvarOpc'), 'salvarOpcoes', o);
  if (r) {
    pastaCacheEscolhida = undefined;
    if (r && r.remontar === 'feito') toast('Settings saved & drive remounted!');
    else if (r && r.remontar === 'depois') toast('Settings saved! Remount will apply once current upload finishes.');
    else toast('Settings saved!');
    carregarOpcoes();
  }
};
$('optCifrarIndice').onchange = () => chamar(null, 'salvarOpcoes', { cifrarIndice: $('optCifrarIndice').checked });
$('btLimparPrevias').onclick = async () => { if (await chamar($('btLimparPrevias'), 'limparPrevias')) toast('Preview cache cleared.'); };

// Encryption Settings
function renderCifra(c, needsSetup) {
  if (!c) return;
  $('cifraNova').classList.toggle('oculto', c.existe);
  $('cifraDesbloq').classList.toggle('oculto', !c.precisaSenha);
  $('cifraAtiva').classList.toggle('oculto', !(c.existe && c.desbloqueada));
  if (document.activeElement !== $('optCifrar')) $('optCifrar').checked = c.ligado;
  $('cifraStatus').textContent = !c.existe
    ? (needsSetup ? 'No password set yet. Encryption is ON by default.' : 'Encryption is OFF (skipped). Create a password below to enable AES-256 encryption.')
    : c.precisaSenha ? 'Locked on this PC: enter your password to unlock encrypted files.'
    : c.ligado ? '🔒 Active: all new files are encrypted before leaving your PC.' : 'Paused for future uploads (already encrypted files still open).';
}
const limpaSenhas = () => ['cifraSenha1', 'cifraSenha2', 'cifraSenhaDesbloq', 'cifraToggleSenha', 'cifraToggleSenha2', 'cifraAtual', 'cifraNova1', 'cifraNova2'].forEach((id) => { $(id).value = ''; });
let cifraTargetOn = null;
$('btCifraLigar').onclick = async () => {
  if ($('cifraSenha1').value.length < 6) return toast('Password must be at least 6 characters.', true);
  if ($('cifraSenha1').value !== $('cifraSenha2').value) return toast('Passwords do not match.', true);
  if (await chamar($('btCifraLigar'), 'cifraLigar', $('cifraSenha1').value)) { limpaSenhas(); toast('Encryption enabled!'); }
};
$('btCifraDesbloq').onclick = async () => { if (await chamar($('btCifraDesbloq'), 'cifraDesbloquear', $('cifraSenhaDesbloq').value)) { limpaSenhas(); toast('Unlocked!'); } };
$('optCifrar').onchange = () => {
  const wantOn = $('optCifrar').checked;
  $('optCifrar').checked = !wantOn; // keep actual state until password is verified
  cifraTargetOn = wantOn;
  $('cifraTogglePrompt').textContent = wantOn ? 'Enter your encryption password to turn Encryption ON' : 'Enter your encryption password to turn Encryption OFF';
  $('cifraToggleConfirm2Wrap').classList.toggle('oculto', !wantOn);
  $('cifraToggleConfirm').classList.remove('oculto');
  $('cifraToggleSenha').value = '';
  $('cifraToggleSenha2').value = '';
  $('cifraToggleError').classList.add('oculto');
  $('cifraToggleSenha').focus();
};
$('btCifraToggleCancel').onclick = () => {
  cifraTargetOn = null;
  $('cifraToggleSenha').value = '';
  $('cifraToggleSenha2').value = '';
  $('cifraToggleError').classList.add('oculto');
  $('cifraToggleStatus').classList.add('oculto');
  $('cifraToggleConfirm2Wrap').classList.add('oculto');
  $('cifraToggleConfirm').classList.add('oculto');
};
$('btCifraToggleOk').onclick = async () => {
  const pw = $('cifraToggleSenha').value;
  if (!pw) return toast('Enter your encryption password.', true);
  if (cifraTargetOn && pw !== $('cifraToggleSenha2').value) return toast('Passwords do not match.', true);
  if (cifraTargetOn === null) return toast('Choose the encryption setting again and confirm it.', true);
  const targetOn = cifraTargetOn;
  const fn = targetOn ? 'cifraLigar' : 'cifraDesligar';
  const button = $('btCifraToggleOk'), status = $('cifraToggleStatus');
  const oldText = button.textContent;
  status.textContent = 'Checking your password and saving the setting…';
  status.classList.remove('oculto');
  button.textContent = 'Confirming…';
  $('optCifrar').disabled = true;
  let r;
  try { r = await chamar(button, fn, pw); }
  finally {
    status.classList.add('oculto');
    button.textContent = oldText;
    $('optCifrar').disabled = false;
  }
  if (r) {
    $('cifraToggleConfirm').classList.add('oculto');
    $('cifraToggleConfirm2Wrap').classList.add('oculto');
    limpaSenhas();
    toast(targetOn ? 'Encryption turned ON.' : 'Encryption turned OFF for future uploads.');
    cifraTargetOn = null;
  }
};
$('btCifraTrocar').onclick = async () => {
  if ($('cifraNova1').value !== $('cifraNova2').value) return toast('New passwords do not match.', true);
  if (await chamar($('btCifraTrocar'), 'cifraTrocar', $('cifraAtual').value, $('cifraNova1').value)) { limpaSenhas(); toast('Password updated.'); }
};

// API Key
function renderChave(k) {
  if (!k) return;
  $('chaveStatus').textContent = k.source === 'user' ? `Using your API key (api_id ${k.apiId}).` : k.source === 'builtin' ? `Using built-in key (api_id ${k.apiId}).` : 'No API key configured.';
  $('btLimparChave').classList.toggle('oculto', !(k.source === 'user' && k.hasBuiltin));
}
const recarregarEstado = () => chamar(null, 'estado').then((x) => x && render(x));
async function salvarChave(idEl, hashEl, botao, primeiraVez) {
  const id = $(idEl).value.trim(), hash = $(hashEl).value.trim();
  if (!id || !hash) return toast('Enter both api_id and api_hash.', true);
  if (!primeiraVez && !confirm('Save new API key? You will need to sign in again.')) return;
  const vr = await api.validarChaveApi(id, hash);
  if (!vr.ok) {
    if (primeiraVez) { $('erroChave').textContent = vr.error; $('erroChave').classList.remove('oculto'); }
    return toast(vr.error, true);
  }
  if (await chamar(botao, 'salvarChaveApi', id, hash)) {
    $(idEl).value = ''; $(hashEl).value = '';
    editandoChave = false; qrPedido = false;
    toast('API key saved!'); recarregarEstado();
  }
}
$('btSalvarChave').onclick = () => salvarChave('apiId', 'apiHash', $('btSalvarChave'), false);
$('btSalvarChaveLogin').onclick = () => salvarChave('apiIdLogin', 'apiHashLogin', $('btSalvarChaveLogin'), !(estado && estado.hasApi));
$('btTrocarChave').onclick = () => { editandoChave = true; recarregarEstado(); };
$('btCancelarChave').onclick = () => { editandoChave = false; qrPedido = false; recarregarEstado(); };
$('btLimparChave').onclick = async () => { if (await chamar($('btLimparChave'), 'limparChaveApi')) { toast('Restored built-in key.'); recarregarEstado(); } };

// Main & Multi-Backup Health + Backup Login
let bAba = 'qr';
let lastBackupCount = -1;
function renderBackup(b, user, ch) {
  if (!b) return;
  const mc = $('mainHealthCard'), mh = b.mainHealth || {};
  mc.className = 'health-card ' + (mh.ok ? 'healthy' : 'error');
  $('mainHealthBadge').textContent = mh.ok ? '● Healthy' : '● Problem';
  $('mainHealthInfo').textContent = `${user ? (user.name || user.phone) : 'Not signed in'} · ${ch ? ch.title : 'No channel'} — ${mh.reason || ''}`;
  $('btRecoverMain').classList.toggle('oculto', !(b.backupHealth && b.backupHealth.ok && (mh.channelDeleted || !mh.ok)));

  const promo = $('promotedNoticeBanner');
  if (promo) {
    promo.textContent = b.promotedNotice || '';
    promo.classList.toggle('oculto', !b.promotedNotice);
  }

  const listEl = $('backupAccountsList');
  const accounts = Array.isArray(b.accounts) ? b.accounts : [];
  if (lastBackupCount >= 0 && accounts.length > lastBackupCount && !$('backupLoginBox').classList.contains('oculto')) {
    $('backupLoginBox').classList.add('oculto');
    backupReplaceId = null;
    toast('Backup Telegram account connected!');
  }
  lastBackupCount = accounts.length;
  const dm = b.demotedMain;
  if (listEl) {
    listEl.innerHTML = '';
    if (dm) {
      const dmCard = document.createElement('div');
      const dh = dm.health || {};
      dmCard.className = 'health-card error';
      dmCard.innerHTML = `
        <div class="row-between">
          <b></b>
          <span class="health-badge">● Problem</span>
        </div>
        <div class="dica info-txt"></div>
        <div class="health-bar"></div>
        <div class="dica">Moved from Main after failure. Re-link, recreate, or remove this account.</div>
        <div class="acoes"></div>
      `;
      dmCard.querySelector('b').textContent = `Previous Main${dm.user ? ` · ${dm.user.name || dm.user.phone}` : ''}`;
      dmCard.querySelector('.info-txt').textContent = `${dm.channel ? dm.channel.title : 'Main Channel'} — ${dh.reason || 'Unavailable'}`;
      const dmActs = dmCard.querySelector('.acoes');
      if (dh.channelDeleted && !/revoked|banned/i.test(dh.reason || '')) {
        const bRec = document.createElement('button');
        bRec.className = 'prim btn-sm';
        bRec.textContent = 'Recreate Channel';
        bRec.onclick = async () => {
          if (await chamar(bRec, 'recuperarMainAntigo')) toast('Channel recreated and moved to Backup!');
        };
        dmActs.appendChild(bRec);
      }
      const bRelink = document.createElement('button');
      bRelink.className = 'sec btn-sm';
      bRelink.textContent = 'Change / Re-link';
      bRelink.onclick = () => openBackupLoginBox('__demoted_main__', 'Re-link Previous Main Account');
      const bDismiss = document.createElement('button');
      bDismiss.className = 'perigo btn-sm';
      bDismiss.textContent = 'Remove';
      bDismiss.onclick = async () => {
        if (await chamar(bDismiss, 'descartarMainAntigo')) toast('Previous failed Main card removed.');
      };
      dmActs.append(bRelink, bDismiss);
      listEl.appendChild(dmCard);
    }
    if (!accounts.length && !dm) {
      const emptyCard = document.createElement('div');
      emptyCard.className = 'health-card';
      emptyCard.innerHTML = `
        <div class="row-between">
          <b>Backup Telegram Accounts</b>
          <span class="health-badge">Not Added</span>
        </div>
        <div class="dica">No Backup Telegram added yet. Click "+ Add Backup Telegram" to add one or more backup accounts for automatic failover.</div>
        <div class="health-bar"></div>
      `;
      listEl.appendChild(emptyCard);
    } else {
      accounts.forEach((acc, i) => {
        const bh = acc.health || {};
        const card = document.createElement('div');
        const stCls = bh.status === 'healthy' ? 'healthy' : bh.status === 'error' ? 'error' : '';
        card.className = 'health-card ' + stCls;
        const badgeTxt = bh.status === 'healthy' ? '● Healthy' : bh.status === 'error' ? '● Problem' : 'Connecting...';
        const accTitle = `Backup #${i + 1}${acc.user ? ` · ${acc.user.name || acc.user.phone}` : ''}`;
        const chName = acc.channel ? acc.channel.title : 'TB Drive Backup';
        const pr = acc.progress || {};
        const prTxt = `Synced: ${pr.done || 0} / ${pr.total || 0} parts${pr.active && pr.current ? ` · Syncing ${pr.current}` : ''}`;

        card.innerHTML = `
          <div class="row-between">
            <b></b>
            <span class="health-badge"></span>
          </div>
          <div class="dica info-txt"></div>
          <div class="health-bar"></div>
          <div class="dica prog-txt"></div>
          <div class="acoes"></div>
        `;
        card.querySelector('b').textContent = accTitle;
        card.querySelector('.health-badge').textContent = badgeTxt;
        card.querySelector('.info-txt').textContent = `${chName} — ${bh.reason || ''}`;
        card.querySelector('.prog-txt').textContent = prTxt;

        const acts = card.querySelector('.acoes');
        if (bh.ok && acc.status === 'connected' && acc.channel) {
          const bMain = document.createElement('button');
          bMain.className = 'prim btn-sm';
          bMain.textContent = 'Make Main';
          bMain.title = 'Promote this Backup Telegram to Main in 1 click';
          bMain.onclick = async () => {
            toast(`Switching Main Telegram to ${acc.user?.name || chName}...`);
            if (await chamar(bMain, 'promoverBackupPrincipal', acc.id)) {
              toast(`"${acc.user?.name || chName}" is now your Main Telegram!`);
            }
          };
          acts.appendChild(bMain);
        }
        if (bh.channelDeleted && !/revoked|banned/i.test(bh.reason || '')) {
          const bRec = document.createElement('button');
          bRec.className = 'prim btn-sm';
          bRec.textContent = 'Recreate Backup Channel';
          bRec.onclick = async () => {
            if (await chamar(bRec, 'recuperarCanalBackup', acc.id)) toast('New Backup channel created! Re-syncing files gently...');
          };
          acts.appendChild(bRec);
        }
        const bRelink = document.createElement('button');
        bRelink.className = 'sec btn-sm';
        bRelink.textContent = bh.status === 'error' ? 'Change / Re-link' : 'Change';
        bRelink.onclick = () => openBackupLoginBox(acc.id, `Change / Re-link Backup #${i + 1}`);
        acts.appendChild(bRelink);
        const bRem = document.createElement('button');
        bRem.className = 'perigo btn-sm';
        bRem.textContent = 'Remove';
        bRem.onclick = async () => {
          if (await chamar(bRem, 'backupRemover', acc.id)) toast('Backup account removed.');
        };
        acts.appendChild(bRem);
        listEl.appendChild(card);
      });
    }
  }

  const addState = b.adding;
  const addSt = addState ? addState.status : '';
  if (addState && addState.replaceId !== undefined) backupReplaceId = addState.replaceId;
  const showLogin = !!(addState && (addSt === 'waiting-qr' || addSt === 'waiting-code' || addSt === 'waiting-password' || addSt === 'connecting'));
  if (showLogin) {
    backupLoginWasActive = true;
    $('backupLoginBox').classList.remove('oculto');
  } else if (!addState && backupLoginWasActive && !$('backupLoginBox').classList.contains('oculto')) {
    backupLoginWasActive = false;
    backupReplaceId = null;
    $('backupLoginBox').classList.add('oculto');
  }
  const inCodeOrPw = addSt === 'waiting-code' || addSt === 'waiting-password';
  $('bPassoQr').classList.toggle('oculto', !(bAba === 'qr' && !inCodeOrPw));
  $('bPassoTel').classList.toggle('oculto', !(bAba === 'tel' && !inCodeOrPw));
  $('bPassoCod').classList.toggle('oculto', addSt !== 'waiting-code');
  $('bPassoSenha').classList.toggle('oculto', addSt !== 'waiting-password');
  if (addState && addState.qr) { $('bQrImg').src = addState.qr.dataUrl; $('bQrLoading').classList.add('oculto'); }
  else { $('bQrImg').removeAttribute('src'); $('bQrLoading').classList.remove('oculto'); }
}

$('btRecoverMain').onclick = async () => {
  if (!confirm('Recreate the deleted Main channel and gently restore all files from Backup?')) return;
  if (await chamar($('btRecoverMain'), 'recuperarCanalPrincipal')) toast('New Main channel created! Restoring files gently from Backup...');
};

function renderProfiles(list, activeId) {
  const el = $('profilesList');
  if (!el) return;
  if (!list.length) { el.innerHTML = '<p class="vazio">Default drive channel active.</p>'; return; }
  el.innerHTML = '';
  for (const p of list) {
    const row = document.createElement('div');
    row.className = 'conv';
    const isAct = p.id === activeId;
    row.innerHTML = `<span style="flex:1"><b></b> <small class="dica"></small></span>`;
    row.querySelector('b').textContent = p.name;
    row.querySelector('small').textContent = `(${p.channelTitle || p.name})`;
    if (isAct) {
      const b = document.createElement('span');
      b.className = 'badge ok'; b.textContent = '● Active Drive';
      row.appendChild(b);
    }
    const btn = document.createElement('button');
    btn.className = 'prim btn-sm'; btn.textContent = 'Switch Drive';
    if (isAct) { btn.disabled = true; btn.title = 'Already active'; }
    btn.onclick = async () => {
      if (p.id === activeId) return;
      toast(`Switching to ${p.name}...`);
      if (await chamar(btn, 'trocarPerfilDrive', p.id)) toast(`Active Drive switched to ${p.name}!`);
    };
    const del = document.createElement('button');
    del.className = 'perigo btn-sm'; del.textContent = 'Delete'; del.title = 'Remove this drive profile';
    del.onclick = async () => {
      if (!confirm(`Delete drive profile "${p.name}" from this app? Its Telegram messages stay untouched.`)) return;
      if (await chamar(del, 'excluirPerfilDrive', p.id)) toast(`Drive profile "${p.name}" deleted.`);
    };
    row.append(btn, del);
    el.appendChild(row);
  }
}

$('btShowNewProfile').onclick = () => { $('newProfileBox').classList.remove('oculto'); $('newProfileName').focus(); };
$('btCancelNewProfile').onclick = () => { $('newProfileBox').classList.add('oculto'); $('newProfileName').value = ''; };
$('btCreateProfile').onclick = async () => {
  const name = $('newProfileName').value.trim();
  if (!name) return toast('Enter a channel / drive name.', true);
  toast(`Creating channel "${name}" and mounting Drive...`);
  if (await chamar($('btCreateProfile'), 'criarPerfilDrive', name)) {
    $('newProfileName').value = '';
    $('newProfileBox').classList.add('oculto');
    toast(`Switched to new Drive "${name}"!`);
  }
};

$('btChecarSaude').onclick = async () => { if (await chamar($('btChecarSaude'), 'checarSaude')) toast('Health check complete.'); };
$('btTrocarMain').onclick = async () => {
  if (!confirm('Switch your Main Telegram account? Your Backup account & local index will stay intact.')) return;
  await chamar($('btTrocarMain'), 'trocarContaPrincipal');
};
function openBackupLoginBox(replaceId = null, title = 'Connect Backup Telegram Account') {
  backupReplaceId = replaceId || null;
  backupLoginWasActive = false;
  if ($('backupLoginTitle')) $('backupLoginTitle').textContent = title;
  bAba = 'qr';
  $('backupLoginBox').classList.remove('oculto');
  $('bTabQr').classList.add('ativo'); $('bTabTel').classList.remove('ativo');
  api.backupQrIniciar(backupReplaceId);
}

$('btAddBackup').onclick = () => openBackupLoginBox(null, 'Connect Backup Telegram Account');
$('btCancelBackupLogin').onclick = () => { backupReplaceId = null; $('backupLoginBox').classList.add('oculto'); api.backupQrCancelar(); };
$('bTabQr').onclick = () => { bAba = 'qr'; $('bTabQr').classList.add('ativo'); $('bTabTel').classList.remove('ativo'); api.backupQrIniciar(backupReplaceId); };
$('bTabTel').onclick = () => { bAba = 'tel'; $('bTabTel').classList.add('ativo'); $('bTabQr').classList.remove('ativo'); api.backupQrCancelar(); renderBackup(estado.backup, estado.user, estado.channel); };
$('btBCodigo').onclick = async () => {
  const phone = normalizaTelefone($('bTel').value, $('bTelCountry'));
  if (!phone) return toast('Enter a complete backup phone number and check its country code.', true);
  await chamar($('btBCodigo'), 'backupEnviarCodigo', phone, backupReplaceId);
};
$('btBEntrar').onclick = async () => {
  const r = await chamar($('btBEntrar'), 'backupEntrar', $('bCod').value);
  if (r && !r.needPassword) { $('backupLoginBox').classList.add('oculto'); backupReplaceId = null; toast('Backup Telegram connected!'); }
};
$('btBSenha').onclick = async () => {
  const r = await chamar($('btBSenha'), 'backupSenha', $('bSenha').value);
  $('bSenha').value = '';
  if (r) { $('backupLoginBox').classList.add('oculto'); backupReplaceId = null; toast('Backup Telegram connected!'); }
};

function renderSettingsPrivateChannels() {
  const countsEl = $('opcoesCanalCounts');
  const listEl = $('listaCanaisOpcoes');
  if (!countsEl || !listEl) return;
  if (!settingsChannelsState) {
    countsEl.innerHTML = '';
    return;
  }
  const st = settingsChannelsState.stats || {};
  countsEl.innerHTML = `
    <span class="badge ok">TB Drive Channels: ${st.tbDriveMainCount ?? 0}</span>
    <span class="badge">Total Private Channels: ${st.totalPrivate ?? 0}</span>
  `;
  const activeId = (estado && estado.channel && settingsChannelsState.activeChannelId) || settingsChannelsState.activeChannelId || null;
  renderChannelRows(
    listEl,
    settingsChannelsState.channels || [],
    $('filtroCanaisOpcoes').value,
    activeId,
    async (ch, btn) => {
      if (!confirm(`Log into "${ch.title}" as your Main Telegram channel?\nAny Backup Telegrams linked to "${ch.title}" will be restored automatically.`)) return;
      toast(`Switching Main Telegram channel to "${ch.title}"...`);
      if (await chamar(btn, 'selecionarCanalPrincipal', { channelId: ch.id })) {
        settingsChannelsUserKey = null;
        await loadSettingsPrivateChannels(true);
        toast(`Switched Main channel to "${ch.title}"!`);
      }
    },
    'Login as Main'
  );
}

async function loadSettingsPrivateChannels(showSpinner = true) {
  const listEl = $('listaCanaisOpcoes');
  if (showSpinner && listEl) listEl.innerHTML = '<p class="vazio" style="padding:10px">Loading private channels from Telegram...</p>';
  const res = await chamar($('btCarregarCanaisOpcoes'), 'listarCanaisPrivados');
  if (res) {
    settingsChannelsState = res;
    settingsChannelsUserKey = estado && estado.user ? `${estado.user.id}:${estado.channel ? estado.channel.id : ''}` : null;
    renderSettingsPrivateChannels();
  }
}

$('btCarregarCanaisOpcoes').onclick = () => loadSettingsPrivateChannels(true);
$('filtroCanaisOpcoes').addEventListener('input', renderSettingsPrivateChannels);

// Sync & Misc
$('btLoadConvs').onclick = async () => {
  const r = await chamar($('btLoadConvs'), 'conversas');
  if (!r) return;
  conversas = r;
  $('listaConvWrap').classList.remove('oculto');
  desenharConversas();
};
function desenharConversas() {
  const f = $('filtroConv').value.trim().toLowerCase();
  const el = $('listaConv');
  el.innerHTML = '';
  for (const c of (conversas || []).filter((x) => !f || x.title.toLowerCase().includes(f))) {
    const row = document.createElement('label');
    row.className = 'conv';
    row.innerHTML = '<input type="checkbox"><span></span>';
    row.querySelector('input').checked = c.on;
    row.querySelector('input').onchange = (e) => { c.on = e.target.checked; };
    row.querySelector('span').textContent = c.title;
    el.appendChild(row);
  }
}
$('filtroConv').addEventListener('input', () => conversas && desenharConversas());
$('btSalvarConv').onclick = async () => {
  if (!conversas) return;
  if (await chamar($('btSalvarConv'), 'salvarSync', { conversas: conversas.map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on })) })) toast('Chats saved.');
};
$('btSincronizar').onclick = async () => {
  if (conversas) await chamar(null, 'salvarSync', { conversas: conversas.map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on })) });
  if (await chamar($('btSincronizar'), 'sincronizar')) toast('Sync started...');
};
$('btBuscar').onclick = async () => { const r = await chamar($('btBuscar'), 'buscarMudancas'); if (r !== null) toast(r ? 'Synced changes from other device!' : 'Already up to date.'); };
$('optSyncAuto').addEventListener('change', async () => {
  const r = await chamar(null, 'salvarSync', {
    auto: $('optSyncAuto').checked,
    modo: $('optSyncModo').value,
    intervaloMin: Number($('optSyncIntervalo').value),
    horario: $('optSyncHorario').value,
  });
  if (r) toast($('optSyncAuto').checked ? 'Auto-sync enabled!' : 'Auto-sync turned off.');
});
$('btSalvarSyncSched').onclick = async () => {
  const r = await chamar($('btSalvarSyncSched'), 'salvarSync', {
    auto: $('optSyncAuto').checked,
    modo: $('optSyncModo').value,
    intervaloMin: Number($('optSyncIntervalo').value),
    horario: $('optSyncHorario').value,
  });
  if (r) toast('Sync schedule saved!');
};
function renderSyncPastas(pastas) {
  const wrap = $('syncPastasWrap');
  const list = $('syncPastasList');
  if (!wrap || !list) return;
  if (!pastas || !pastas.length) { wrap.classList.add('oculto'); return; }
  wrap.classList.remove('oculto');
  list.innerHTML = '';
  for (const p of pastas) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = `<span style="flex:1"><b></b> <small class="dica"></small></span>`;
    row.querySelector('b').textContent = p.path;
    row.querySelector('small').textContent = p.off ? 'Removed from Drive (channel kept)' : `Active (${p.arquivos || 0} files)`;
    if (p.off) {
      const bRes = document.createElement('button');
      bRes.className = 'prim btn-sm'; bRes.textContent = 'Restore';
      bRes.onclick = async () => { if (await chamar(bRes, 'reativarPasta', p.chave)) toast(`Restored ${p.path}!`); };
      const bFgt = document.createElement('button');
      bFgt.className = 'sec btn-sm'; bFgt.textContent = 'Forget';
      bFgt.onclick = async () => { if (await chamar(bFgt, 'esquecerPasta', p.chave)) toast('Removed from list.'); };
      row.append(bRes, bFgt);
    }
    list.appendChild(row);
  }
}
$('btBackup').onclick = async () => { if (await chamar($('btBackup'), 'backup')) toast('Index backed up to Telegram.'); };
$('btDados').onclick = () => api.abrirDados();
$('btLimparCacheDisco').onclick = async () => { if (await chamar($('btLimparCacheDisco'), 'limparCacheDisco')) toast('Local cache cleared! Login and Telegram files stay untouched.'); };
$('btSair').onclick = async () => { if (confirm('Log out from TB Drive? Your files stay safely in Telegram, and you can log in with the same or another account.')) await chamar($('btSair'), 'sair'); };

// ---------- Draggable & Resizable Drive Dashboard Canvas ----------
const DASH_LAYOUT_KEY = 'tbdrive.dashLayout.v1';
const WIDGET_MINS = {
  drive: { w: 250, h: 185 },
  transfers: { w: 240, h: 120 },
  analytics: { w: 320, h: 250 },
  shredder: { w: 300, h: 180 },
};
let dashLayout = null;
let dashZ = 10;

function getDefaultDashLayout(canvasW) {
  const W = Math.max(700, canvasW || 1060);
  if (W < 740) {
    return {
      drive: { x: 0, y: 0, w: W, h: 225 },
      transfers: { x: 0, y: 240, w: W, h: 150 },
      analytics: { x: 0, y: 405, w: W, h: 360 },
      shredder: { x: 0, y: 780, w: W, h: 235 },
    };
  }
  const leftW = 320;
  const gap = 14;
  return {
    drive: { x: 0, y: 0, w: leftW, h: 220 },
    transfers: { x: 0, y: 234, w: leftW, h: 140 },
    analytics: { x: leftW + gap, y: 0, w: Math.max(360, W - leftW - gap), h: 374 },
    shredder: { x: 0, y: 388, w: W, h: 210 },
  };
}

function loadDashLayout() {
  try {
    const raw = localStorage.getItem(DASH_LAYOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.drive && parsed.transfers && parsed.analytics && parsed.shredder) return parsed;
  } catch {}
  return null;
}

function saveDashLayout() {
  try { if (dashLayout) localStorage.setItem(DASH_LAYOUT_KEY, JSON.stringify(dashLayout)); } catch {}
}

function applyDashLayout() {
  const canvas = $('dashCanvas');
  if (!canvas || canvas.offsetParent === null) return;
  const W = canvas.clientWidth || 1060;
  if (!dashLayout) dashLayout = loadDashLayout() || getDefaultDashLayout(W);
  let maxBottom = 640;
  for (const el of canvas.querySelectorAll('.dash-widget')) {
    const id = el.dataset.widgetId;
    const g = dashLayout[id];
    if (!g) continue;
    const min = WIDGET_MINS[id] || { w: 220, h: 140 };
    const w = Math.max(min.w, Math.round(g.w));
    const h = Math.max(min.h, Math.round(g.h));
    const x = Math.max(0, Math.round(g.x));
    const y = Math.max(0, Math.round(g.y));
    g.x = x; g.y = y; g.w = w; g.h = h;
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.style.width = w + 'px';
    el.style.height = h + 'px';
    maxBottom = Math.max(maxBottom, y + h + 20);
  }
  canvas.style.minHeight = maxBottom + 'px';
}

function ensureDashLayout() {
  requestAnimationFrame(() => applyDashLayout());
}

(function initDashDragResize() {
  const canvas = $('dashCanvas');
  if (!canvas) return;
  let active = null;

  const isInteractive = (t) => !!t.closest('button, input, select, textarea, a, label, .resize-handle, .shred-list, .atividade');

  canvas.addEventListener('pointerdown', (e) => {
    const widget = e.target.closest('.dash-widget');
    if (!widget) return;
    widget.style.zIndex = String(++dashZ);
    const id = widget.dataset.widgetId;
    const resizeEl = e.target.closest('.resize-handle');
    const dragBar = e.target.closest('.widget-drag-bar');

    if (resizeEl) {
      e.preventDefault();
      if (!dashLayout) dashLayout = loadDashLayout() || getDefaultDashLayout(canvas.clientWidth);
      const g = dashLayout[id];
      widget.classList.add('resizing');
      active = { mode: 'resize', dir: resizeEl.dataset.resize, id, widget, sx: e.clientX, sy: e.clientY, start: { ...g } };
      return;
    }

    if (dragBar || !isInteractive(e.target)) {
      if (e.button !== 0) return;
      e.preventDefault();
      if (!dashLayout) dashLayout = loadDashLayout() || getDefaultDashLayout(canvas.clientWidth);
      const g = dashLayout[id];
      widget.classList.add('dragging');
      active = { mode: 'drag', id, widget, sx: e.clientX, sy: e.clientY, start: { ...g } };
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (!active) return;
    const dx = e.clientX - active.sx;
    const dy = e.clientY - active.sy;
    const g = dashLayout[active.id];
    const min = WIDGET_MINS[active.id] || { w: 220, h: 140 };
    const maxW = Math.max(canvas.clientWidth || 1060, 400);

    if (active.mode === 'drag') {
      g.x = Math.max(0, Math.min(maxW - g.w, active.start.x + dx));
      g.y = Math.max(0, active.start.y + dy);
    } else {
      if (active.dir === 'r' || active.dir === 'br') {
        g.w = Math.max(min.w, Math.min(maxW - g.x, active.start.w + dx));
      }
      if (active.dir === 'b' || active.dir === 'br') {
        g.h = Math.max(min.h, active.start.h + dy);
      }
    }
    applyDashLayout();
  });

  window.addEventListener('pointerup', () => {
    if (!active) return;
    active.widget.classList.remove('dragging', 'resizing');
    saveDashLayout();
    active = null;
  });

  window.addEventListener('resize', () => {
    if (!loadDashLayout()) dashLayout = getDefaultDashLayout(canvas.clientWidth);
    if (telaAtual === 'unidade') applyDashLayout();
  });

  $('btResetLayout').onclick = () => {
    try { localStorage.removeItem(DASH_LAYOUT_KEY); } catch {}
    dashLayout = getDefaultDashLayout(canvas.clientWidth);
    applyDashLayout();
    toast('Dashboard layout reset.');
  };
})();

// ---------- Permanent Delete Tool (Bypasses Recycle Bin & TB Drive Trash) ----------
let shredQueue = [];
let installedAppsCache = null;

function renderShredList() {
  const listEl = $('shredList');
  const runBtn = $('btShredRun');
  const clrBtn = $('btShredClear');
  if (!listEl) return;
  if (!shredQueue.length) {
    listEl.innerHTML = '<div class="shred-empty">Drop files, folders, or app shortcuts here — or use the buttons above to choose items from your computer or TB Drive.</div>';
    runBtn.disabled = true;
    clrBtn.classList.add('oculto');
    return;
  }
  runBtn.disabled = false;
  clrBtn.classList.remove('oculto');
  listEl.innerHTML = '';
  shredQueue.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'shred-row';
    const icon = item.kind === 'dir' ? '📁' : (/\.exe$/i.test(item.path) ? '🧩' : '📄');
    row.innerHTML = `<span>${icon}</span><div style="min-width:0"><span class="shred-name"></span><small class="shred-path"></small></div><span class="shred-size"></span><button class="sec btn-sm" title="Remove from list">✕</button>`;
    row.querySelector('.shred-name').textContent = item.name + (item.inDrive ? ' (TB Drive)' : ' (PC)');
    row.querySelector('.shred-path').textContent = item.path;
    row.querySelector('.shred-size').textContent = fmt(item.size || 0);
    row.querySelector('button').onclick = () => { shredQueue.splice(idx, 1); renderShredList(); };
    listEl.appendChild(row);
  });
}

function addShredItems(items) {
  const seen = new Set(shredQueue.map((x) => x.path.toLowerCase()));
  let added = 0;
  for (const it of items || []) {
    if (!it || !it.path) continue;
    const k = it.path.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    shredQueue.push(it);
    added++;
  }
  renderShredList();
  if (added) toast(`Added ${added} item(s) to Permanent Delete list.`);
}

$('btShredFiles').onclick = async () => {
  const items = await chamar($('btShredFiles'), 'escolherParaApagar', 'files');
  if (items) addShredItems(items);
};
$('btShredFolders').onclick = async () => {
  const items = await chamar($('btShredFolders'), 'escolherParaApagar', 'folders');
  if (items) addShredItems(items);
};
$('btShredClear').onclick = () => { shredQueue = []; renderShredList(); };

$('btShredRun').onclick = async () => {
  if (!shredQueue.length) return;
  const preview = shredQueue.slice(0, 5).map((x) => `• ${x.path}`).join('\n') + (shredQueue.length > 5 ? `\n...and ${shredQueue.length - 5} more` : '');
  const ok = confirm(`PERMANENT DELETE (${shredQueue.length} item(s)):\n\n${preview}\n\nThese items will be permanently erased from your computer / TB Drive WITHOUT going to Recycle Bin or Trash. This CANNOT be undone. Continue?`);
  if (!ok) return;
  const res = await chamar($('btShredRun'), 'apagarPermanente', shredQueue.map((x) => x.path));
  if (!res) return;
  const delSet = new Set((res.deleted || []).map((p) => p.toLowerCase()));
  shredQueue = shredQueue.filter((x) => !delSet.has(x.path.toLowerCase()));
  renderShredList();
  if (res.failed && res.failed.length) {
    toast(`Deleted ${res.deleted.length}, failed ${res.failed.length}: ${res.failed[0].error}`, true);
  } else {
    toast(`Permanently deleted ${res.deleted.length} item(s)!`);
  }
};

const shredDz = $('shredDropZone');
if (shredDz) {
  shredDz.addEventListener('dragover', (e) => { e.preventDefault(); shredDz.classList.add('dragover'); });
  shredDz.addEventListener('dragleave', () => shredDz.classList.remove('dragover'));
  shredDz.addEventListener('drop', async (e) => {
    e.preventDefault(); shredDz.classList.remove('dragover');
    const paths = [...(e.dataTransfer?.files || [])].map((f) => f.path).filter(Boolean);
    if (!paths.length) return;
    const items = await chamar(null, 'inspecionarCaminhosApagar', paths);
    if (items) addShredItems(items);
  });
}

function renderAppPicker() {
  const q = ($('appPickerSearch').value || '').trim().toLowerCase();
  const el = $('appPickerList');
  const filtered = (installedAppsCache || []).filter((a) => !q || a.name.toLowerCase().includes(q) || a.path.toLowerCase().includes(q));
  if (!filtered.length) { el.innerHTML = '<p class="vazio" style="padding:10px">No matching applications found.</p>'; return; }
  el.innerHTML = '';
  for (const appItem of filtered.slice(0, 150)) {
    const row = document.createElement('div');
    row.className = 'app-row';
    row.innerHTML = `<div style="min-width:0"><b></b><small></small></div><span class="badge"></span>`;
    row.querySelector('b').textContent = appItem.name;
    row.querySelector('small').textContent = appItem.path;
    row.querySelector('.badge').textContent = appItem.source || 'App';
    row.onclick = async () => {
      $('appPickerModal').classList.add('oculto');
      const inspected = await chamar(null, 'inspecionarCaminhosApagar', [appItem.path]);
      if (inspected && inspected.length) addShredItems(inspected);
      else addShredItems([{ path: appItem.path, name: appItem.name, kind: appItem.kind || 'dir', size: 0, inDrive: false }]);
    };
    el.appendChild(row);
  }
}

$('btShredApp').onclick = async () => {
  $('appPickerModal').classList.remove('oculto');
  $('appPickerSearch').value = '';
  $('appPickerList').innerHTML = '<p class="vazio" style="padding:10px">Scanning installed apps & shortcuts...</p>';
  if (!installedAppsCache) installedAppsCache = await chamar($('btShredApp'), 'listarAppsInstalados') || [];
  renderAppPicker();
  $('appPickerSearch').focus();
};
$('appPickerSearch').addEventListener('input', renderAppPicker);
$('btAppPickerClose').onclick = () => $('appPickerModal').classList.add('oculto');
$('appPickerBackdrop').onclick = () => $('appPickerModal').classList.add('oculto');

api.aoMudarEstado(render);
chamar(null, 'estado').then((s) => s && render(s));

let appUpdateInfo = null;
function renderUpdate(u) {
  if (!u) return;
  appUpdateInfo = u;

  // Settings row status
  const statusEl = $('updateSettingsStatus');
  const btSettingsNow = $('btSettingsUpdateNow');
  if (statusEl) {
    if (u.status === 'checking') statusEl.textContent = 'Checking GitHub Releases for updates...';
    else if (u.status === 'up-to-date') statusEl.textContent = `You are on the latest version (v${u.currentVersion}).`;
    else if (u.status === 'available') statusEl.textContent = `New version v${u.latestVersion} is available (current: v${u.currentVersion}).`;
    else if (u.status === 'downloading') statusEl.textContent = `Downloading v${u.latestVersion}... ${u.percent || 0}% (${fmt(u.downloadedBytes)} / ${fmt(u.totalBytes)})`;
    else if (u.status === 'ready') statusEl.textContent = `Update v${u.latestVersion} is downloaded and ready to install.`;
    else if (u.status === 'error') statusEl.textContent = `Update check failed: ${u.error || 'Unknown error'}`;
    else statusEl.textContent = `Current version: v${u.currentVersion}. Checks GitHub Releases automatically.`;
  }
  if (btSettingsNow) {
    const showSettingsBtn = u.status === 'available' || u.status === 'ready';
    btSettingsNow.classList.toggle('oculto', !showSettingsBtn);
    btSettingsNow.textContent = u.status === 'ready' ? `Install v${u.latestVersion}` : `Download v${u.latestVersion}`;
  }

  // Top notification banner
  const banner = $('updateBanner');
  if (!banner) return;
  const dismissed = u.dismissedVersion && u.dismissedVersion === u.latestVersion && u.status === 'available';
  const showBanner = !dismissed && (u.status === 'available' || u.status === 'downloading' || u.status === 'ready');
  banner.classList.toggle('oculto', !showBanner);
  if (!showBanner) return;

  const isDl = u.status === 'downloading';
  const isReady = u.status === 'ready';
  $('updateTitle').textContent = isReady
    ? `TB Drive v${u.latestVersion} ready to install`
    : (isDl ? `Downloading TB Drive v${u.latestVersion}...` : `New update available: v${u.latestVersion}`);

  const sizeTxt = u.totalBytes ? ` · ${fmt(u.totalBytes)}` : '';
  $('updateSub').textContent = isReady
    ? `${u.assetName || 'Installer'} downloaded. Click Install & Restart to finish updating.`
    : (isDl
      ? `${u.percent || 0}% (${fmt(u.downloadedBytes)}${u.totalBytes ? ' / ' + fmt(u.totalBytes) : ''})`
      : `You are on v${u.currentVersion}${sizeTxt}`);

  $('updateBar').classList.toggle('oculto', !isDl && !isReady);
  $('updateBarFill').style.width = `${isReady ? 100 : (u.percent || 0)}%`;

  $('btUpdateDownload').classList.toggle('oculto', isDl || isReady);
  $('btUpdateInstall').classList.toggle('oculto', !isReady);
  $('btUpdateFolder').classList.toggle('oculto', !isReady);
  $('btUpdateDismiss').classList.toggle('oculto', isDl);
}

async function startDownloadAndInstall(btn) {
  const st = await chamar(btn, 'appUpdateDownload');
  if (!st || st.status !== 'ready') return;
  toast(`Downloaded v${st.latestVersion}. Launching installer...`);
  await chamar($('btUpdateInstall'), 'appUpdateInstall');
}

$('btUpdateDownload').onclick = () => startDownloadAndInstall($('btUpdateDownload'));
$('btUpdateInstall').onclick = () => chamar($('btUpdateInstall'), 'appUpdateInstall');
$('btUpdateFolder').onclick = () => chamar($('btUpdateFolder'), 'appUpdateOpenFolder');
$('btUpdateNotes').onclick = () => {
  const url = (appUpdateInfo && appUpdateInfo.releaseUrl) || 'https://github.com/rubel0-dev/TB-Drive/releases';
  chamar(null, 'abrirUrl', url);
};
$('btUpdateDismiss').onclick = () => chamar(null, 'appUpdateDismiss');
$('btCheckUpdate').onclick = async () => {
  const st = await chamar($('btCheckUpdate'), 'appUpdateCheck');
  if (!st) return;
  renderUpdate(st);
  if (st.status === 'up-to-date') toast(`TB Drive v${st.currentVersion} is up to date!`);
  else if (st.status === 'available') toast(`New version v${st.latestVersion} found!`);
};
$('btSettingsUpdateNow').onclick = () => {
  if (appUpdateInfo && appUpdateInfo.status === 'ready') chamar($('btSettingsUpdateNow'), 'appUpdateInstall');
  else startDownloadAndInstall($('btSettingsUpdateNow'));
};

if (api.aoAppUpdate) api.aoAppUpdate(renderUpdate);
if (api.appUpdateState) chamar(null, 'appUpdateState').then((u) => u && renderUpdate(u));

export { render, salvarChave };
