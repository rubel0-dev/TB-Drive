<p align="center">
  <img src="assets/icon.png" alt="TB Drive Logo" width="128" height="128" />
</p>

<h1 align="center">TB Drive</h1>

<p align="center">
  <strong>Telegram Cloud Drive on Windows · AES-256 Encrypted · Instant Previews</strong><br/>
  Developed by <strong>Rubel</strong>
</p>

TB Drive mounts your Telegram account as a native Windows disk drive (for example `T:` or `Z:`) with AES-256 encryption enabled by default, progressive byte-range video playback, smart LRU thumbnail & preview caching, PIN-locked folders, multi-drive channels with per-drive backup failover, and coding-agent compatibility.

## Download Windows App (.exe)

You can download and run the ready-to-use Windows application directly from the **[Releases](../../releases)** page (or via the direct download links below) without installing Node.js or building from source:

- **[`TBDrive-Public-1.0.5-setup.exe`](https://github.com/rubel0-dev/TB-Drive/releases/latest/download/TBDrive-Public-1.0.5-setup.exe)** — Standard Windows installer (automatically installs WinFsp when needed and supports Start with Windows background auto-mount).
- **[`TBDrive-Public-1.0.5-portable.exe`](https://github.com/rubel0-dev/TB-Drive/releases/latest/download/TBDrive-Public-1.0.5-portable.exe)** — Portable single-file executable (stores data in `TBDrive-dados/` beside the `.exe`; requires [WinFsp](https://winfsp.dev/rel/) installed for files over 50 MB).

On first launch, enter your own `api_id` and `api_hash` from [my.telegram.org/apps](https://my.telegram.org/apps), then sign in via QR code or phone number (+ 2FA).

## Features

- **Native Windows Drive (`rclone` + `WinFsp`):** Works like a local SSD drive for File Explorer, terminals, Git, npm, VS Code, Claude Code, Codex, and Antigravity.
- **Default-ON AES-256-CTR Encryption:** Files are encrypted locally before uploading to Telegram, keeping contents hidden from Telegram servers while allowing instant video seeking and previews.
- **Progressive Video Playback:** Streams byte ranges directly from Telegram with instant seeking and bounded memory caching.
- **Auto-Archived & Muted Channels:** Private storage channels created by TB Drive (`TB Drive`, additional Drive channels, and `<Channel> Backup`) are automatically archived and muted on Telegram.
- **Multi-Drive Channels & Per-Drive Backup Failover:** Create multiple Drive channels on your Main Telegram account and switch between them in 1 click without logging out. Every added Backup Telegram account automatically creates and pairs its own matching `<Channel Name> Backup` channel and switches with the active Drive.
- **Always-On Background Drive:** Starts silently with Windows in the system tray and automatically mounts the drive in the background.
- **Smart LRU Preview & Thumbnail Cache:** Keeps photo thumbnails and video headers/MOOV indexes (default 2 GB, configurable in GB with auto-save) locally so folders load instantly after restarts without re-downloading. Recently viewed items stay cached while older unclicked items are evicted first.
- **Folder PIN Lock:** Lock any folder with a salted scrypt PIN (with double confirmation, PIN change, and removal) inside TB Drive. Locked folders hide their contents in both the app and Windows Explorer (`T:`/`Z:`), triggering an instant PIN unlock prompt when accessed.
- **Move / Cut from PC to Drive:** Select files or folders directly from `C:` / `D:` inside TB Drive to upload, verify, and automatically free local PC disk space.
- **Trash Media Preview & Smooth Photo Zoom:** Preview deleted photos and videos directly in Trash before restoring or permanently deleting, plus GPU-accelerated wheel zoom and drag-pan in the media viewer.
- **Built-in Update Checker:** Automatically checks GitHub Releases every 90 minutes (with web fallback for GitHub API rate limits) and downloads & launches the installer directly from inside the app in 1 click.
- **Multi-Device Login & Dual Auth:** Sign in via QR Code or Phone Number (+ 2FA) on multiple PCs with automatic 3-way index merging.

## Playback & Local Storage

Direct mode is the default. File contents stay in Telegram and playback streams small chunks at a time using a bounded RAM buffer. Optional Disk Cache stores playback chunks and writes in the selected PC folder.

## Build from Source

Requires **Node.js 20+** on Windows, plus two external binaries (excluded from Git):

1. Download Windows x64 `rclone.exe` from [rclone.org/downloads](https://rclone.org/downloads/) → save as `vendor/rclone.exe`.
2. Download the WinFsp `.msi` from [winfsp.dev/rel](https://winfsp.dev/rel/) → save as `vendor/winfsp.msi`.

Then install dependencies, run tests, or build the Windows `.exe` files:

```bash
npm install
npm test
npm start
npm run dist
```

The built installer and portable `.exe` are output to `dist-public/`. Upload those `.exe` files to a GitHub Release so users can download and run the application directly.
