# TB Drive

**Developed by Rubel**

TB Drive mounts your Telegram account as a native Windows disk drive (for example `T:` or `Z:`) with AES-256 encryption enabled by default, progressive byte-range video playback, multi-drive channels with per-drive backup failover, and coding-agent compatibility.

## Download Windows App (.exe)

You can download and run the ready-to-use Windows application directly from the **[Releases](../../releases)** page (or via the direct download links below) without installing Node.js or building from source:

- **[`TBDrive-Public-1.0.2-setup.exe`](https://github.com/rubel0-dev/TB-Drive/releases/latest/download/TBDrive-Public-1.0.2-setup.exe)** — Standard Windows installer (automatically installs WinFsp when needed and supports Start with Windows background auto-mount).
- **[`TBDrive-Public-1.0.2-portable.exe`](https://github.com/rubel0-dev/TB-Drive/releases/latest/download/TBDrive-Public-1.0.2-portable.exe)** — Portable single-file executable (stores data in `TBDrive-dados/` beside the `.exe`; requires [WinFsp](https://winfsp.dev/rel/) installed for files over 50 MB).

On first launch, enter your own `api_id` and `api_hash` from [my.telegram.org/apps](https://my.telegram.org/apps), then sign in via QR code or phone number (+ 2FA).

## Features

- **Native Windows Drive (`rclone` + `WinFsp`):** Works like a local SSD drive for File Explorer, terminals, Git, npm, VS Code, Claude Code, Codex, and Antigravity.
- **Default-ON AES-256-CTR Encryption:** Files are encrypted locally before uploading to Telegram, keeping contents hidden from Telegram servers while allowing instant video seeking and previews.
- **Progressive Video Playback:** Streams byte ranges directly from Telegram with instant seeking and bounded memory caching.
- **Auto-Archived & Muted Channels:** Private storage channels created by TB Drive (`TB Drive`, additional Drive channels, and `<Channel> Backup`) are automatically archived and muted on Telegram.
- **Multi-Drive Channels & Per-Drive Backup Failover:** Create multiple Drive channels on your Main Telegram account and switch between them in 1 click without logging out. Every added Backup Telegram account automatically creates and pairs its own matching `<Channel Name> Backup` channel and switches with the active Drive.
- **Always-On Background Drive:** Starts silently with Windows in the system tray and automatically mounts the drive in the background.
- **Built-in Update Checker:** Automatically checks GitHub Releases for new versions and downloads & launches the installer directly from inside the app in 1 click.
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
