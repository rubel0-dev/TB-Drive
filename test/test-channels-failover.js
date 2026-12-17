'use strict';
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Api } = require('telegram');
const { Engine } = require('../src/engine');
const { TelegramStorage } = require('../src/telegram');
const { mesclarIndices } = require('../src/sync');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdchfail-'));

function makeFakeChannelEntity({ id, hash, title, username = null, megagroup = false, left = false, creator = true, adminRights = null }) {
  const ch = Object.create(Api.Channel.prototype);
  ch.id = BigInt(id);
  ch.accessHash = BigInt(hash);
  ch.title = title;
  ch.username = username;
  ch.megagroup = megagroup;
  ch.left = left;
  ch.creator = creator;
  ch.adminRights = adminRights;
  return ch;
}

(async () => {
  // 1) listPrivateChannels() classification & counts
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  const ents = [
    makeFakeChannelEntity({ id: 101, hash: 11, title: 'My Other Private', creator: true }),
    makeFakeChannelEntity({ id: 102, hash: 12, title: 'Work Vault', creator: true }),
    makeFakeChannelEntity({ id: 103, hash: 13, title: 'TB Drive Backup', creator: true }),
    makeFakeChannelEntity({ id: 104, hash: 14, title: 'Public Broadcast', username: 'pubchan', creator: true }),
    makeFakeChannelEntity({ id: 105, hash: 15, title: 'Private Group', megagroup: true, creator: true }),
    makeFakeChannelEntity({ id: 106, hash: 16, title: 'TB Drive', creator: true }),
  ];
  const abouts = {
    '101': 'Personal notes',
    '102': 'Work Vault storage. #tbdrive-v1',
    '103': 'TB Drive Backup storage. #tbdrive-v1',
    '106': 'TB Drive storage. #tbdrive-v1',
  };
  tg.client.iterDialogs = async function* () {
    for (const entity of ents) yield { entity };
  };
  tg.client.invoke = async (req) => {
    if (req instanceof Api.channels.GetFullChannel) {
      const id = req.channel.id.toString();
      return { fullChat: { about: abouts[id] || '', participantsCount: 1 } };
    }
    return true;
  };
  const listed = await tg.listPrivateChannels();
  assert.strictEqual(listed.stats.totalPrivate, 4, 'Excludes public channel and megagroup');
  assert.strictEqual(listed.stats.tbDriveMainCount, 2, 'Counts 2 TB Drive main channels');
  assert.strictEqual(listed.stats.tbDriveBackupCount, 1, 'Counts 1 TB Drive backup channel');
  assert.deepStrictEqual(listed.channels.map((c) => c.id), ['106', '102', '103', '101'], 'Sorted: TB Drive main -> TB Drive backup -> other private');
  console.log('OK: listPrivateChannels() filters, classifies, and counts all private channels');

  // 2) Login pauses at escolhendo-canal, lets user pick channel, and restores encrypted Backup Telegrams on new PC
  const storedIndexByChannel = new Map();
  const makeMockTgForChannel = (channelsList) => ({
    sessionString: () => 'MAIN_SESSION_NEW_PC',
    connect: async () => {},
    disconnect: async () => {},
    signIn: async () => ({ needPassword: false }),
    me: async () => ({ id: '500', name: 'Rubel', phone: '+8801700000000' }),
    listPrivateChannels: async () => ({
      channels: channelsList,
      stats: {
        totalPrivate: channelsList.length,
        tbDriveCount: channelsList.filter((c) => c.isTbDrive).length,
        tbDriveMainCount: channelsList.filter((c) => c.isMainCandidate).length,
        tbDriveBackupCount: channelsList.filter((c) => c.isBackup).length,
      },
    }),
    listDriveChannels: async () => channelsList.filter((c) => c.isMainCandidate),
    ensureChannel: async function (saved) {
      this.peer = this._peerDe({ id: saved.id, hash: saved.hash });
      return { id: String(saved.id), hash: String(saved.hash), title: saved.title, created: false };
    },
    silenciarEArquivar: async () => {},
    _peerDe: (r) => ({ channelId: r.id, accessHash: r.hash }),
    canalExiste: async () => true,
    verificarSaude: async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }),
    findLatestIndex: async function () {
      const chId = this.peer ? String(this.peer.channelId) : null;
      return chId && storedIndexByChannel.has(chId) ? storedIndexByChannel.get(chId) : null;
    },
    backupIndexRedundant: async (json) => ({ msgId: 900, msgIds: [900] }),
    deleteMessages: async () => {},
    mensagensExistem: async () => [true],
  });

  // PC 1: Encrypt + add 2 backups + serialize index
  const pc1Dir = path.join(tmp, 'pc1');
  const pc1 = new Engine({
    dataDir: pc1Dir,
    rclonePath: 'x',
    config: {
      apiId: 1,
      apiHash: 'a'.repeat(32),
      session: 'MAIN_SESS',
      channel: { id: '106', hash: '16', title: 'TB Drive' },
      backups: [
        { id: 'b1', session: 'B1_SESS', channel: { id: '201', hash: '21', title: 'TB Drive Backup' }, user: { id: '601', name: 'Backup One' }, addedAt: 1000 },
        { id: 'b2', session: 'B2_SESS', channel: { id: '202', hash: '22', title: 'TB Drive Backup 2' }, user: { id: '602', name: 'Backup Two' }, addedAt: 1001 },
      ],
    },
    saveConfig: () => {},
  });
  pc1.tg = makeMockTgForChannel([]);
  await pc1.ligarCifra('secret123');
  pc1._onBackupsChanged({ immediateUpload: false });
  assert.ok(pc1.index.meta.backupAccountsMeta && pc1.index.meta.backupAccountsMeta.enc, 'Backup accounts stored encrypted in index.meta');
  assert.strictEqual(pc1.index.meta.backupAccountsMeta.accounts, undefined, 'No plaintext backup sessions stored when encryption is on');

  const cifra = require('../src/cifra');
  const encPayloadA = cifra.cifrarJson(pc1.tg.chave, pc1.index.toJSON());
  storedIndexByChannel.set('106', { msgId: 88, locked: true, cifra: pc1.index.meta.cifra, encryptedPayload: encPayloadA });

  // Channel 102 (Work Vault) has its own single backup b3 (unencrypted)
  storedIndexByChannel.set('102', {
    msgId: 99,
    data: {
      app: 'tb-drive',
      version: 1,
      rev: 3,
      nodes: [{ path: '/work.txt', type: 'file', size: 10, parts: [{ msgId: 7, size: 10 }] }],
      meta: {
        backupAccountsMeta: {
          updatedAt: 2000,
          removed: {},
          accounts: [{ id: 'b3', session: 'B3_SESS', channel: { id: '203', hash: '23', title: 'Work Backup' }, user: { id: '603', name: 'Backup Three' }, addedAt: 1500 }],
        },
      },
    },
  });
  await pc1.shutdown();

  // PC 2: Fresh install, sign in via code -> pauses at escolhendo-canal -> choose channel 106 -> unlock -> b1 & b2 auto-restore!
  const pc2Dir = path.join(tmp, 'pc2');
  const pc2Channels = [
    { id: '106', hash: '16', title: 'TB Drive', isTbDrive: true, isMainCandidate: true, isBackup: false },
    { id: '102', hash: '12', title: 'Work Vault', isTbDrive: true, isMainCandidate: true, isBackup: false },
    { id: '101', hash: '11', title: 'My Other Private', isTbDrive: false, isMainCandidate: false, isBackup: false },
  ];
  const pc2 = new Engine({
    dataDir: pc2Dir,
    rclonePath: 'x',
    config: { apiId: 1, apiHash: 'a'.repeat(32) },
    saveConfig: () => {},
  });
  pc2._newClient = function () { this.tg = makeMockTgForChannel(pc2Channels); };
  pc2.backup.resume = async () => false; // skip network in test
  pc2.backup.startHealthMonitor = () => {};
  pc2._startServer = async () => {};
  pc2._iniciarTimers = () => {};

  pc2._newClient('');
  await pc2.signIn('12345');
  assert.strictEqual(pc2.status, 'escolhendo-canal', 'Login pauses at private channel selection before completing');
  assert.strictEqual(pc2.config.session, undefined, 'Session is not finalized until channel is selected');
  const stPicker = pc2.state();
  assert.strictEqual(stPicker.loginChannels.stats.totalPrivate, 3, 'UI state receives total private channels count');
  assert.strictEqual(stPicker.loginChannels.stats.tbDriveMainCount, 2, 'UI state receives TB Drive main count');

  await pc2.selectLoginChannel({ channelId: '106' });
  assert.strictEqual(pc2.status, 'conectado', 'Logged in after selecting Main channel');
  assert.strictEqual(pc2.config.channel.id, '106');
  assert.strictEqual(pc2.backup.accounts.length, 0, 'Encrypted backups wait until password unlock');

  pc2.desbloquearCifra('secret123');
  assert.strictEqual(pc2.backup.accounts.length, 2, 'Both b1 and b2 auto-restored upon unlocking Main channel');
  assert.deepStrictEqual(pc2.backup.accounts.map((a) => a.id), ['b1', 'b2']);
  console.log('OK: Login channel picker & auto-restore of linked backups after unlock');

  // Remove b1 on PC 2 -> tombstone prevents resurrection during 3-way merge
  await pc2.backup.removeBackup('b1');
  assert.strictEqual(pc2.backup.accounts.length, 1);
  const merged = mesclarIndices(null, pc2.index.toJSON(), {
    app: 'tb-drive',
    version: 1,
    rev: 1,
    nodes: [],
    meta: { backupAccountsMeta: { updatedAt: 1000, removed: {}, accounts: [{ id: 'b1', addedAt: 1000 }, { id: 'b2', addedAt: 1001 }] } },
  });
  assert.ok(merged.json.meta.backupAccountsMeta.removed.b1 > 1000, 'Removal tombstone preserved across merge');

  // 3) Switch Main channel in Settings -> disconnects b2, restores b3 from channel 102
  await pc2.switchMainChannel({ channelId: '102' });
  assert.strictEqual(pc2.config.channel.id, '102');
  assert.strictEqual(pc2.backup.accounts.length, 1, 'Switched channel auto-restores its own linked backup');
  assert.strictEqual(pc2.backup.accounts[0].id, 'b3');
  assert.ok(pc2.index.get('/work.txt'), 'Loaded channel 102 files');
  console.log('OK: Settings channel switch replaces old backups with new channel backups');

  // 4) 1-click manual swap (promoteBackupById) + Auto-failover demotedMain card
  const pc3Dir = path.join(tmp, 'pc3');
  const pc3 = new Engine({
    dataDir: pc3Dir,
    rclonePath: 'x',
    config: {
      apiId: 1,
      apiHash: 'a'.repeat(32),
      session: 'M_SESS',
      channel: { id: '300', hash: '30', title: 'Main Ch' },
      backups: [
        { id: 'b10', session: 'B10_SESS', channel: { id: '301', hash: '31', title: 'Backup Ten' }, user: { id: '710', name: 'Ten' } },
      ],
    },
    saveConfig: () => {},
  });
  pc3.user = { id: '700', name: 'Main User' };
  pc3.tg = {
    peer: { channelId: '300', accessHash: '30' },
    _peerDe: (r) => ({ channelId: r.id, accessHash: r.hash }),
    verificarSaude: async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }),
    findLatestIndex: async () => null,
    backupIndexRedundant: async () => ({ msgId: 1, msgIds: [1] }),
    deleteMessages: async () => {},
    disconnect: async () => {},
  };
  pc3.backup.accounts[0].tg = {
    peer: { channelId: '301', accessHash: '31' },
    _peerDe: (r) => ({ channelId: r.id, accessHash: r.hash }),
    verificarSaude: async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }),
    backupIndexRedundant: async () => ({ msgId: 2, msgIds: [2] }),
    deleteMessages: async () => {},
    disconnect: async () => {},
  };
  pc3.backup.accounts[0].status = 'connected';
  pc3.backup.accounts[0].health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };
  pc3._startServer = async () => {};
  pc3._iniciarTimers = () => {};
  pc3.backup.startHealthMonitor = () => {};
  pc3.backup.startWorker = () => {};

  pc3.index.putFile('/photo.jpg', {
    size: 200,
    parts: [{ msgId: 50, size: 200, backups: { b10: { msgId: 60, size: 200, chat: { type: 'channel', id: '301', hash: '31' } } } }],
  });

  await pc3.promoteBackupById('b10');
  assert.strictEqual(pc3.config.channel.id, '301', '1-click Make Main promoted b10 channel to Main');
  assert.strictEqual(pc3.config.session, 'B10_SESS', '1-click Make Main promoted b10 session');
  assert.strictEqual(pc3.backup.accounts.length, 1, 'Previous healthy Main moved to Backup side');
  assert.strictEqual(pc3.backup.accounts[0].channel.id, '300', 'Previous Main channel preserved on Backup side');
  assert.strictEqual(pc3.backup.accounts[0].health.ok, true, 'Moved previous Main stays healthy');
  const ptAfter = pc3.index.get('/photo.jpg').parts[0];
  assert.strictEqual(ptAfter.msgId, 60, 'Promoted Main uses b10 msgId');
  assert.strictEqual(ptAfter.backups[pc3.backup.accounts[0].id].msgId, 50, 'Previous Main msgId preserved as backup copy');

  // Now simulate fatal failure on new Main -> auto-failover moves it to demotedMain (red Problem card)
  pc3.tg.verificarSaude = async () => ({ ok: false, fatal: true, channelDeleted: true, reason: 'Main channel deleted!' });
  await pc3.backup.checkHealth();
  assert.strictEqual(pc3.config.channel.id, '300', 'Auto-failover promoted Backup back to Main');
  assert.ok(pc3.backup.demotedMain && pc3.backup.demotedMain.health.status === 'error', 'Failed Main moved to red demotedMain card on Backup side');
  assert.strictEqual(pc3.backup.demotedMain.channel.id, '301');
  assert.strictEqual(pc3.backup.info().issueCount, 1, 'issueCount reflects red demotedMain card');
  pc3.backup.dismissDemotedMain();
  assert.strictEqual(pc3.backup.info().demotedMain, null, 'Dismissing removes red demotedMain card');
  console.log('OK: 1-click Make Main swap & red demotedMain auto-failover verified');

  // 5) Multi-Backup per-drive channel auto-creation & auto-switching across multiple Drive channels
  const pc4Dir = path.join(tmp, 'pc4');
  let nextCreatedId = 800;
  const createdByAccount = { main: [], bA: [], bB: [] };
  const makeMultiAccountTg = (who) => ({
    peer: null,
    _peerDe: (r) => ({ channelId: String(r.id), accessHash: String(r.hash) }),
    createNamedChannel: async function (title) {
      const id = String(++nextCreatedId);
      const ch = { id, hash: String(nextCreatedId * 10), title, created: true };
      createdByAccount[who].push(ch);
      this.peer = this._peerDe(ch);
      return ch;
    },
    ensureChannel: async function (saved, titleOverride, skipIds = []) {
      const title = titleOverride || 'TB Drive';
      const skip = new Set((skipIds || []).map(String));
      const existing = createdByAccount[who].find((c) => c.title === title && !skip.has(c.id));
      if (existing) { this.peer = this._peerDe(existing); return { ...existing, created: false }; }
      return this.createNamedChannel(title);
    },
    listPrivateChannels: async () => ({ channels: [], stats: { totalPrivate: 0, tbDriveCount: 0, tbDriveMainCount: 0, tbDriveBackupCount: 0 } }),
    listDriveChannels: async () => [],
    silenciarEArquivar: async () => {},
    canalExiste: async () => true,
    verificarSaude: async () => ({ ok: true, fatal: false, channelDeleted: false, reason: 'Connected & healthy' }),
    findLatestIndex: async () => null,
    backupIndexRedundant: async () => ({ msgId: 1, msgIds: [1] }),
    deleteMessages: async () => {},
    disconnect: async () => {},
  });

  const pc4 = new Engine({
    dataDir: pc4Dir,
    rclonePath: 'x',
    config: {
      apiId: 1,
      apiHash: 'a'.repeat(32),
      session: 'M4_SESS',
      channel: { id: '700', hash: '7000', title: 'TB Drive' },
      backups: [
        { id: 'bA', session: 'BA_SESS', channel: { id: '701', hash: '7010', title: 'TB Drive Backup' }, user: { id: '801', name: 'Backup A' } },
        { id: 'bB', session: 'BB_SESS', channel: { id: '702', hash: '7020', title: 'TB Drive Backup' }, user: { id: '802', name: 'Backup B' } },
      ],
    },
    saveConfig: () => {},
  });
  pc4.tg = makeMultiAccountTg('main');
  pc4.tg.peer = pc4.tg._peerDe(pc4.config.channel);
  pc4.backup.accounts[0].tg = makeMultiAccountTg('bA');
  pc4.backup.accounts[0].tg.peer = pc4.backup.accounts[0].tg._peerDe(pc4.backup.accounts[0].channel);
  pc4.backup.accounts[0].status = 'connected';
  pc4.backup.accounts[0].health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };
  pc4.backup.accounts[1].tg = makeMultiAccountTg('bB');
  pc4.backup.accounts[1].tg.peer = pc4.backup.accounts[1].tg._peerDe(pc4.backup.accounts[1].channel);
  pc4.backup.accounts[1].status = 'connected';
  pc4.backup.accounts[1].health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };
  pc4._startServer = async () => {};
  pc4._iniciarTimers = () => {};
  pc4.backup.startHealthMonitor = () => {};
  pc4.backup.startWorker = () => {};
  pc4.mount = async () => ({ mode: 'rclone', letter: 'T' });
  pc4.unmount = async () => {};

  const workProf = await pc4.createDriveProfile('Work Drive');
  assert.strictEqual(pc4.config.channel.title, 'Work Drive', 'New Drive channel active on Main');
  assert.ok(workProf.backupChannels.bA && workProf.backupChannels.bA.title === 'Work Drive Backup', 'Backup A created matching Work Drive Backup');
  assert.ok(workProf.backupChannels.bB && workProf.backupChannels.bB.title === 'Work Drive Backup', 'Backup B created matching Work Drive Backup');
  assert.notStrictEqual(workProf.backupChannels.bA.id, workProf.backupChannels.bB.id, 'Backup A and B have separate backup channels');
  assert.strictEqual(pc4.backup.accounts[0].tg.peer.channelId, workProf.backupChannels.bA.id, 'Backup A switched peer to Work Drive Backup');
  assert.strictEqual(pc4.backup.accounts[1].tg.peer.channelId, workProf.backupChannels.bB.id, 'Backup B switched peer to Work Drive Backup');

  await pc4.switchDriveProfile('default');
  assert.strictEqual(pc4.config.channel.id, '700', 'Switched back to default TB Drive');
  assert.strictEqual(pc4.backup.accounts[0].tg.peer.channelId, '701', 'Backup A automatically switched back to TB Drive Backup');
  assert.strictEqual(pc4.backup.accounts[1].tg.peer.channelId, '702', 'Backup B automatically switched back to TB Drive Backup');

  await pc4.switchDriveProfile(workProf.id);
  assert.strictEqual(pc4.backup.accounts[0].tg.peer.channelId, workProf.backupChannels.bA.id, 'Backup A switched back to Work Drive Backup');
  assert.strictEqual(pc4.backup.accounts[1].tg.peer.channelId, workProf.backupChannels.bB.id, 'Backup B switched back to Work Drive Backup');

  pc4.backup.resume = async () => {
    for (const acc of pc4.backup.accounts) {
      acc.tg = makeMultiAccountTg(acc.id);
      acc.status = 'connected';
      acc.health = { status: 'healthy', ok: true, fatal: false, reason: 'Connected & healthy' };
    }
    return true;
  };
  await pc4.switchMainChannel({ createTitle: 'Projects' });
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(pc4.config.channel.title, 'Projects');
  assert.strictEqual(pc4.backup.accounts.length, 2, 'Both Backup accounts preserved when creating new channel via switchMainChannel');
  const projInfo = pc4.backup.info();
  assert.strictEqual(projInfo.accounts[0].channel.title, 'Projects Backup', 'Backup A paired with Projects Backup');
  assert.strictEqual(projInfo.accounts[1].channel.title, 'Projects Backup', 'Backup B paired with Projects Backup');
  console.log('OK: Multi-backup per-drive channel creation & automatic switching verified');

  await pc2.shutdown();
  await pc3.shutdown();
  await pc4.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL CHANNEL & FAILOVER TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
