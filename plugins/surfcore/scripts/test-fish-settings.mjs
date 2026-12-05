import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFishSettings } from '../lib/fish-settings.js';

test('clean setup keeps outputs disabled and enables sharing only for a verified owner', { skip: process.platform !== 'win32' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-settings-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configFile = path.join(home, 'surfcore', 'fish-replies.json');
  const sharing = [];
  const wechat = {
    status: () => ({ capabilities: {} }),
    verifyOwner: ({ uid }) => ({ binding: { accountId: 'wxid_fixture_bot', conversationId: uid, senderId: uid } }),
    configure: () => ({ ok: true, settings: { privatePath: home } }),
  };
  const douyin = {
    status: () => ({}),
    verifyOwner: ({ uid }) => {
      if (uid === '10001') return null;
      const peer = uid || '10002';
      return { accountId: '10000', conversationId: `private-${peer}`, senderId: peer, identityVerified: true };
    },
    configureShare: value => { sharing.push(value); return { ok: true }; },
  };
  const settings = createFishSettings({ runtime: { configFile }, bridgeBase: () => 'http://127.0.0.1:1',
    startBridge: () => ({ ok: true }), wechat, douyin, wikiReady: () => false });
  const run = (action, fields) => settings.command({ action, ...fields });
  assert.equal((await settings.status()).configured, false);
  assert.deepEqual(await run('initialize'), { ok: true });
  const { channels, modelToken } = settings.config();
  const secrets = [modelToken, ...Object.values(channels).map(channel => channel.token)];
  assert.equal(new Set(secrets).size, 4);
  assert.ok(secrets.every(secret => /^[a-f0-9]{64}$/u.test(secret)));
  assert.ok(Object.values(channels).every(channel => channel.mode === 'legacy'));
  assert.ok(secrets.every(secret => !JSON.stringify(settings.config().unified).includes(secret)));
  const publicStatus = JSON.stringify(await settings.status());
  assert.ok(secrets.every(secret => !publicStatus.includes(secret)));
  const rejected = await run('bind-douyin', { name: '测试私聊', uid: '10001' });
  assert.equal(rejected.code, 'fish.binding');
  assert.ok(rejected.hint);
  assert.deepEqual(await run('find-douyin-owner', { name: '测试私聊' }), { ok: true, uid: '10002' });
  assert.equal(settings.config().owners.douyin, undefined);
  assert.equal((await run('set-douyin-share', { enabled: true, perDay: 5 })).code, 'fish.share');
  assert.deepEqual(await run('bind-douyin', { name: '测试私聊', uid: '10002' }), { ok: true });
  assert.deepEqual(await run('set-platform', { platform: 'douyin', enabled: true }), { ok: true });
  await run('set-douyin-share', { enabled: true, perDay: 3, target: '任意第三人' });
  assert.deepEqual(sharing.pop(), { enabled: true, perDay: 3, target: '测试私聊' });
  await run('set-douyin-groups', { groups: [{ name: '测试群', id: '1000000000' }] });
  await run('set-platform', { platform: 'douyin', enabled: false });
  assert.equal(settings.config().channels['douyin-group'].mode, 'legacy');
  assert.equal(sharing.pop().enabled, false);
  await run('set-platform', { platform: 'douyin', enabled: true });
  assert.equal(settings.config().channels['douyin-group'].mode, 'active');
  await run('bind-douyin', { name: '新测试私聊', uid: '10003' });
  assert.equal(sharing.pop().enabled, false);
  await run('bind-wechat', { name: '测试私聊', uid: 'wxid_fixture_peer' });
  assert.deepEqual(await run('set-wechat-groups', { groups: ['12345@chatroom'] }), { ok: true });
  assert.deepEqual(settings.config().unified.wechat, { mode: 'legacy', scope: 'all' });
  assert.deepEqual(await run('set-wechat-voice', { executable: 'fixture.exe' }), { ok: true });
});
