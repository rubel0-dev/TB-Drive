'use strict';
// Pre-loader for Windows Explorer thumbnails (IThumbnailCache) and app JPEG thumbnails (dados/thumbs).
// Runs in a separate STA PowerShell process at below-normal priority so the main drive server stays fast.
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const EXT = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wma|pdf|docx|xlsx|pptx|exe|epub|psd|svg)$/i;
const LOTE = 60;
const SEM_RESPOSTA = 20 * 1000; // skip stuck file after 20s
const VALIDADE = 30 * 24 * 3600 * 1000; // refresh after 30 days

// ASCII-only for Windows PowerShell 5.1 compatibility.
const SCRIPT = String.raw`param([string]$Lista)
$ErrorActionPreference = 'Continue'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class XtdMini {
  [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; }
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {}
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [ComImport, Guid("091162a4-bc96-411f-aae8-c5122cd03363"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISharedBitmap { [PreserveSig] int GetSharedBitmap(out IntPtr phbm); }
  [ComImport, Guid("F676C15D-596A-4CE2-8234-33996F445DB1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IThumbnailCache {
    [PreserveSig] int GetThumbnail(IShellItem pShellItem, uint cxyRequestedThumbSize, uint flags, out ISharedBitmap ppvThumb, out uint pOutFlags, out Guid pThumbnailID);
    [PreserveSig] int GetThumbnailByID(Guid thumbnailID, uint cxyRequestedThumbSize, out ISharedBitmap ppvThumb, out uint pOutFlags);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  static void SaveJpeg(IntPtr hbm, string outPath) {
    if (hbm == IntPtr.Zero || string.IsNullOrEmpty(outPath) || File.Exists(outPath)) return;
    string dir = Path.GetDirectoryName(outPath);
    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
    string tmp = outPath + ".tmp";
    using (Bitmap bmp = Image.FromHbitmap(hbm)) {
      bmp.Save(tmp, ImageFormat.Jpeg);
    }
    if (!File.Exists(outPath)) File.Move(tmp, outPath);
    else File.Delete(tmp);
  }

  public static int Gerar(string p, string outJpg) {
    object si = null; object tcObj = null; ISharedBitmap sb = null;
    try {
      SHCreateItemFromParsingName(p, IntPtr.Zero, new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), out si);
      try {
        tcObj = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("50EF4544-AC9F-4A8E-B21B-8A26180DB13F")));
        IThumbnailCache tc = (IThumbnailCache)tcObj;
        uint outFlags; Guid tid;
        int hr = tc.GetThumbnail((IShellItem)si, 256, 0x0, out sb, out outFlags, out tid);
        if (hr == 0 && sb != null) {
          if (!string.IsNullOrEmpty(outJpg) && !File.Exists(outJpg)) {
            IntPtr h;
            if (sb.GetSharedBitmap(out h) == 0 && h != IntPtr.Zero) {
              try { SaveJpeg(h, outJpg); } catch {}
            }
          }
          return 1;
        }
      } catch {}
      IShellItemImageFactory f = (IShellItemImageFactory)si;
      IntPtr h2; SIZE s = new SIZE(); s.cx = 256; s.cy = 256;
      int hr2 = f.GetImage(s, 0x04, out h2);
      if (hr2 != 0 || h2 == IntPtr.Zero) hr2 = f.GetImage(s, 0, out h2);
      if (hr2 == 0 && h2 != IntPtr.Zero) {
        if (!string.IsNullOrEmpty(outJpg) && !File.Exists(outJpg)) {
          try { SaveJpeg(h2, outJpg); } catch {}
        }
        DeleteObject(h2);
        return 2;
      }
      return hr2;
    } catch (Exception e) { return Marshal.GetHRForException(e); }
    finally {
      if (sb != null) Marshal.ReleaseComObject(sb);
      if (tcObj != null) Marshal.ReleaseComObject(tcObj);
      if (si != null) Marshal.ReleaseComObject(si);
    }
  }
}
"@
$arqs = [IO.File]::ReadAllLines($Lista, [Text.Encoding]::UTF8)
for ($i = 0; $i -lt $arqs.Length; $i++) {
  $line = $arqs[$i]
  $sep = $line.IndexOf('|')
  $src = if ($sep -ge 0) { $line.Substring(0, $sep) } else { $line }
  $outJpg = if ($sep -ge 0) { $line.Substring($sep + 1) } else { "" }
  [Console]::Out.WriteLine("A $i")
  [Console]::Out.Flush()
  $r = [XtdMini]::Gerar($src, $outJpg)
  [Console]::Out.WriteLine("R $i $r")
  [Console]::Out.Flush()
}
[Console]::Out.WriteLine("FIM")
`;

const chave = (n) => `${n.path}|${n.mtime}|${n.size}`;

class Miniaturas {
  /**
   * @param {object} o
   * @param {string} o.dir     data directory
   * @param {object} o.index   IndexStore
   * @param {()=>string|null} o.letra  mounted drive letter (null = stopped)
   * @param {(n:object)=>string} [o.thumbPathOf]  optional JPEG destination path in dados/thumbs
   */
  constructor({ dir, index, letra, thumbPathOf, log, onChange, powershell }) {
    this.dir = dir;
    this.index = index;
    this.letra = letra;
    this.thumbPathOf = thumbPathOf || null;
    this.log = log || (() => {});
    this.onChange = onChange || (() => {});
    this.ps = powershell || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    this.arqFeitos = path.join(dir, 'miniaturas-v2.json');
    this.feitos = new Map();
    this._timeouts = new Map();
    try { for (const [k, t] of Object.entries(JSON.parse(fs.readFileSync(this.arqFeitos, 'utf8')))) if (Date.now() - t < VALIDADE) this.feitos.set(k, t); } catch {}
    this.prioridade = [];
    this.ativo = false;
    this.proc = null;
    this.atual = null;
    this._info = { feitos: 0, total: 0 };
  }

  iniciar(atraso = 5000) {
    if (this.ativo) return;
    this.ativo = true;
    clearTimeout(this._t1);
    this._t1 = setTimeout(() => this._ciclo(), atraso);
    this._t = setInterval(() => this._ciclo(), 10 * 60 * 1000);
  }

  parar() {
    this.ativo = false;
    clearTimeout(this._t1); clearTimeout(this._t2); clearInterval(this._t);
    this._matar();
    this._salvar();
    this.onChange();
  }

  _matar() {
    const p = this.proc;
    this.proc = null;
    if (p && p.pid) { try { p.kill(); } catch {} spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {}); }
  }

  /** Currently open folder: prioritize its files first. */
  priorizar(arquivos) {
    if (!this.ativo) return;
    const novos = arquivos.filter((n) => n.type === 'file' && EXT.test(n.path) && !this.feitos.has(chave(n))).map((n) => n.path);
    if (!novos.length) return;
    const ja = new Set(novos);
    this.prioridade = novos.concat(this.prioridade.filter((p) => !ja.has(p))).slice(0, 500);
    if (!this.proc) { clearTimeout(this._t1); this._t1 = setTimeout(() => this._ciclo(), 3000); }
  }

  _candidatos() {
    const todos = [];
    for (const n of this.index.nodes.values()) if (n.type === 'file' && n.size > 0 && EXT.test(n.path)) todos.push(n);
    const pend = todos.filter((n) => !this.feitos.has(chave(n)));
    this._info = { feitos: todos.length - pend.length, total: todos.length };
    const porPath = new Map(pend.map((n) => [n.path, n]));
    const lote = [];
    for (const p of this.prioridade) { const n = porPath.get(p); if (n) { lote.push(n); porPath.delete(p); } if (lote.length >= LOTE) break; }
    this.prioridade = this.prioridade.filter((p) => porPath.has(p));
    if (lote.length < LOTE) {
      const resto = [...porPath.values()].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      lote.push(...resto.slice(0, LOTE - lote.length));
    }
    return lote;
  }

  async _ciclo() {
    if (!this.ativo || this.proc) return;
    const L = this.letra();
    if (!L) return;
    const lote = this._candidatos();
    this.onChange();
    if (!lote.length) return;
    const lista = path.join(this.dir, 'miniaturas-lista.txt');
    const script = path.join(this.dir, 'miniaturas.ps1');
    try {
      await fsp.writeFile(script, SCRIPT, 'ascii');
      const lines = lote.map((n) => {
        const winPath = `${L}:` + n.path.replace(/\//g, '\\');
        const jpgOut = this.thumbPathOf ? this.thumbPathOf(n) : '';
        return jpgOut ? `${winPath}|${jpgOut}` : winPath;
      });
      await fsp.writeFile(lista, lines.join('\r\n'), 'utf8');
    } catch (e) { this.log('Thumbnails: could not prepare:', e.message); return; }

    const proc = spawn(this.ps, ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Lista', lista], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc = proc;
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let buf = '', ultimo = Date.now(), atual = -1;
    const marcar = (i) => { const n = lote[i]; if (n) { this.feitos.set(chave(n), Date.now()); this._info.feitos++; } };
    proc.stdout.on('data', (d) => {
      ultimo = Date.now();
      buf += d.toString();
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const linha = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
        let m;
        if ((m = /^A (\d+)/.exec(linha))) { atual = Number(m[1]); this.atual = lote[atual] && lote[atual].path; }
        else if ((m = /^R (\d+)/.exec(linha))) { marcar(Number(m[1])); this.onChange(); }
      }
    });
    let acordar = null;
    const vigia = setInterval(() => {
      if (Date.now() - ultimo <= SEM_RESPOSTA) return;
      clearInterval(vigia);
      const i = Math.max(atual, 0);
      const n = lote[i];
      const k = n ? chave(n) : '';
      const tries = k ? (this._timeouts.get(k) || 0) + 1 : 2;
      if (k) this._timeouts.set(k, tries);
      this.log('Thumbnails: file took too long, skipping:', (n && n.path) || '?');
      if (tries >= 2) marcar(i);
      this._matar();
      setTimeout(() => acordar && acordar(), 3000);
    }, 10000);
    proc.on('error', () => {});
    await new Promise((r) => { acordar = r; proc.on('exit', r); });
    clearInterval(vigia);
    if (this.proc === proc) this.proc = null;
    this.atual = null;
    this._salvar();
    this.onChange();
    if (this.ativo && this.letra()) { clearTimeout(this._t2); this._t2 = setTimeout(() => this._ciclo(), 400); }
  }

  _salvar() {
    try { fs.writeFileSync(this.arqFeitos, JSON.stringify(Object.fromEntries(this.feitos))); } catch {}
  }

  info() { return { ativo: this.ativo, rodando: !!this.proc, feitos: this._info.feitos, total: this._info.total, atual: this.atual }; }
}

module.exports = { Miniaturas, EXT_MINIATURA: EXT };
