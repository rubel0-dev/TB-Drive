'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const {
  AppUpdater,
  compareVersions,
  selectWindowsAsset,
  isAllowedGitHubUrl,
} = require('../src/updater');

async function run() {
  // 1. Version comparisons
  assert.strictEqual(compareVersions('1.0.2', '1.0.1'), 1);
  assert.strictEqual(compareVersions('v1.10.0', '1.2.9'), 1);
  assert.strictEqual(compareVersions('1.0.1', 'v1.0.1'), 0);
  assert.strictEqual(compareVersions('1.0.1', '1.0.2'), -1);
  assert.strictEqual(compareVersions('1.1.0', '1.1.0-beta.1'), 1);

  // 2. Host whitelist
  assert.strictEqual(isAllowedGitHubUrl('https://github.com/rubel0-dev/TB-Drive/releases/download/v1.0.2/a.exe'), true);
  assert.strictEqual(isAllowedGitHubUrl('https://objects.githubusercontent.com/some/asset.exe'), true);
  assert.strictEqual(isAllowedGitHubUrl('http://github.com/a.exe'), false);
  assert.strictEqual(isAllowedGitHubUrl('https://evil.example.com/a.exe'), false);

  // 3. Asset selection (setup vs portable)
  const assets = [
    { name: 'TBDrive-Public-1.0.2-portable.exe', size: 100, browser_download_url: 'https://github.com/rubel0-dev/TB-Drive/releases/download/v1.0.2/TBDrive-Public-1.0.2-portable.exe' },
    { name: 'TBDrive-Public-1.0.2-setup.exe', size: 200, browser_download_url: 'https://github.com/rubel0-dev/TB-Drive/releases/download/v1.0.2/TBDrive-Public-1.0.2-setup.exe' },
  ];
  assert.strictEqual(selectWindowsAsset(assets, false).name, 'TBDrive-Public-1.0.2-setup.exe');
  assert.strictEqual(selectWindowsAsset(assets, true).name, 'TBDrive-Public-1.0.2-portable.exe');

  // 4. Full check + download + PE verification flow
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbdrive-upd-test-'));
  try {
    const fakeExe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(126, 0x41)]);
    const mockRelease = {
      tag_name: 'v1.0.2',
      name: 'TB Drive v1.0.2',
      html_url: 'https://github.com/rubel0-dev/TB-Drive/releases/tag/v1.0.2',
      body: 'Bug fixes & updater.',
      assets: [
        {
          name: 'TBDrive-Public-1.0.2-setup.exe',
          size: fakeExe.length,
          browser_download_url: 'https://github.com/rubel0-dev/TB-Drive/releases/download/v1.0.2/TBDrive-Public-1.0.2-setup.exe',
        },
      ],
    };

    const updater = new AppUpdater({
      currentVersion: '1.0.1',
      isPortable: false,
      downloadDir: tmpDir,
      fetchRelease: async () => mockRelease,
      streamDownload: async () => {
        const s = new PassThrough();
        s.headers = { 'content-length': String(fakeExe.length) };
        process.nextTick(() => { s.end(fakeExe); });
        return s;
      },
    });

    const st1 = await updater.check();
    assert.strictEqual(st1.status, 'available');
    assert.strictEqual(st1.latestVersion, '1.0.2');

    const st2 = await updater.download();
    assert.strictEqual(st2.status, 'ready');
    assert.strictEqual(st2.percent, 100);
    assert.strictEqual(fs.existsSync(st2.downloadedPath), true);

    // 5. Up-to-date check
    const upToDate = new AppUpdater({
      currentVersion: '1.0.2',
      fetchRelease: async () => mockRelease,
    });
    const st3 = await upToDate.check();
    assert.strictEqual(st3.status, 'up-to-date');

    // 6. Rejects non-PE download
    const badUpdater = new AppUpdater({
      currentVersion: '1.0.1',
      downloadDir: tmpDir,
      fetchRelease: async () => ({
        ...mockRelease,
        assets: [{ ...mockRelease.assets[0], name: 'bad-setup.exe', size: 10 }],
      }),
      streamDownload: async () => {
        const s = new PassThrough();
        s.headers = { 'content-length': '10' };
        process.nextTick(() => { s.end(Buffer.from('NOT_AN_EXE')); });
        return s;
      },
    });
    await assert.rejects(() => badUpdater.download(), /not a valid Windows executable/i);

    console.log('OK: updater version compare, asset picking, PE check, and download flow');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
