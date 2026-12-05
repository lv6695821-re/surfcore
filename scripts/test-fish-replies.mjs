import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { createFishReplies, explicitShareRequest, fishMemoryCandidate } from '../src/fish-replies.js';
import { generateFishText } from '../src/fish-model.js';

test('记住我下次和记住我们下次都提取成主人的约定', () => {
  assert.equal(fishMemoryCandidate('记住我下次说海盐薯条，我们就接着聊电影'), '我下次说海盐薯条，我们就接着聊电影');
  assert.equal(fishMemoryCandidate('记住我们下次接着聊电影'), '我们下次接着聊电影');
  assert.equal(fishMemoryCandidate('我下次可能想聊电影'), '');
});

test('跨平台任务由已核验的初次回复回执提交，媒体旧入口可以继续接管', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-action-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const owner = { accountId: 'wxid_bot', conversationId: 'wxid_owner', senderId: 'wxid_owner' };
  const token = 't'.repeat(48);
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, owners: { wechat: owner },
    channels: { wechat: { mode: 'active', token } } }));
  const queued = [];
  const actionPlan = { id: 'job', action: { kind: 'searchDouyin' } };
  const api = createFishReplies({
    configFile, memoryDir: () => dir, role: () => ({ text: '大肥鱼' }), generate: async () => ({ text: '我去找找。' }),
    actions: {
      prepare: (source, text) => source.identityVerified && /猫咪/u.test(text) ? actionPlan : null,
      queue: (source, plan) => queued.push({ source, plan }),
    },
  });
  const body = { ...owner, channel: 'wechat', mode: 'active', conversationKind: 'private', identityVerified: true,
    messageId: '1', text: '找条猫咪视频', actionOnly: true };
  async function request(action, input) {
    let output;
    await api.handle({ method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } }, {}, action,
    { readBody: async () => input, sendJson: value => { output = value; } });
    return output;
  }
  const draft = await request('draft', body);
  assert.equal(draft.background, true);
  assert.equal(queued.length, 0);
  await request('receipt', { ...body, identityVerified: false, outputText: draft.text });
  assert.equal(queued.length, 0);
  await request('receipt', { ...body, outputText: draft.text });
  assert.equal(queued[0].plan.id, actionPlan.id);
  assert.equal((await request('draft', { ...body, messageId: '2', text: '给我发张表情包' })).action, 'passthrough');
});

test('drafts are deduplicated across restart, and only confirmed owner replies share a memory', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-replies-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const binding = { accountId: 'bot', conversationId: 'person', senderId: 'person' };
  const memoryDir = path.join(dir, 'character', 'memory');
  const config = { enabled: true, channels: {
    wechat: { mode: 'active', token: 'x'.repeat(48) },
    'douyin-private': { mode: 'active', token: 'y'.repeat(48) },
    'douyin-group': { mode: 'active', token: 'z'.repeat(48) },
  }, owners: { wechat: binding, douyin: binding }, seedMemories: [
    { characterId: 'character', scope: 'self', platform: 'bili', sourceId: 'public1', text: '我看过一部动画' },
    { characterId: 'another-character', scope: 'self', platform: 'bili', sourceId: 'public2', text: '另一角色的经历' },
  ] };
  function write() { fs.writeFileSync(configFile, JSON.stringify(config)); }
  write();
  const calls = [];
  let ready = true;
  function service() {
    return createFishReplies({ configFile, memoryDir: () => memoryDir, ownerBinding: () => binding,
      role: () => ({ text: '傲娇助手' }), modelReady: async () => ready, generate: async input => { calls.push(input); return { text: '嘿，知道啦' }; } });
  }
  let api = service();
  const body = { ...binding, conversationKind: 'private', messageId: 'm1', identityVerified: true, channel: 'wechat', mode: 'active', text: '记住，我喜欢喝橙汁' };
  async function request(input = body, action = 'draft', { token = config.channels[input.channel]?.token, origin } = {}) {
    let reply;
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(origin ? { origin } : {}) };
    await api.handle({ method: action === 'health' ? 'GET' : 'POST', headers, socket: { remoteAddress: '127.0.0.1' } }, {}, action, {
      readBody: async () => input, sendJson: (value, status = 200) => { reply = { ...value, status }; },
    });
    return reply;
  }
  const qq = { ...binding, conversationKind: 'private', identityVerified: true };
  assert.equal((await request(body, 'health')).modes.wechat, 'active');
  assert.equal((await request(body, 'health', { token: '' })).status, 403);
  assert.equal((await request(body, 'health', { origin: 'http://localhost' })).status, 403);
  ready = false;
  assert.equal((await request(body, 'health')).status, 503);
  ready = true;
  assert.equal(calls.length, 0);
  assert.equal((await request(body, 'draft', { token: config.channels['douyin-private'].token })).status, 409);
  assert.equal((await request(body, 'draft', { origin: 'http://localhost' })).status, 403);
  const [one, two] = await Promise.all([request(), request()]);
  assert.equal(one.action, 'reply');
  assert.equal(two.text, one.text);
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /傲娇助手.*|看过一部动画/);
  assert.doesNotMatch(calls[0].system, /另一角色/);
  assert.doesNotMatch(api.qqRecall(qq), /橙汁/);
  api = service();
  assert.equal((await request()).duplicate, true);
  assert.equal(calls.length, 1);
  await request({ ...body, senderId: 'impostor', outputText: one.text }, 'receipt');
  assert.doesNotMatch(api.qqRecall(qq), /橙汁/);
  await request({ ...body, outputText: one.text }, 'receipt');
  assert.match(api.qqRecall(qq), /橙汁/);
  assert.doesNotMatch(api.qqRecall({ ...qq, identityVerified: false }), /橙汁/);
  await request({ ...body, channel: 'douyin-private', identityVerified: false });
  assert.doesNotMatch(calls.at(-1).system, /橙汁/);
  await request({ ...body, channel: 'douyin-private', messageId: 'm3' });
  assert.match(calls.at(-1).system, /橙汁/);
  await request({ ...body, channel: 'douyin-group', conversationKind: 'group' });
  assert.doesNotMatch(calls.at(-1).system, /橙汁/);
  config.channels.wechat.mode = 'shadow';
  write();
  const shadow = { ...body, mode: 'shadow', messageId: 'm2', text: '记住，我喜欢喝芒果汁' };
  await request(shadow);
  await request({ ...shadow, outputText: one.text }, 'receipt');
  assert.doesNotMatch(api.qqRecall(qq), /芒果汁/);
  const qqSource = { ...qq, messageId: 'qq-preference' };
  api.saveQq(qqSource, '记住，我喜欢乌龙茶');
  api.saveQq(qqSource, '记住，我喜欢乌龙茶');
  api = service();
  await request({ ...body, channel: 'douyin-private', messageId: 'qq-recall' });
  assert.equal(calls.at(-1).system.match(/乌龙茶/g)?.length, 1);
  await request({ ...body, channel: 'douyin-private', messageId: 'wrong-account', accountId: 'other-bot' });
  assert.doesNotMatch(calls.at(-1).system, /乌龙茶/);
});

test('DSH model receives approved media and processes streamed blocks once', async () => {
  const frames = [{ mime: 'image/png', data: Buffer.from('fixture').toString('base64') }];
  const sample = { route: { provider: 'p', model: 'm' }, system: '角色', prompt: '{"media":[{"text":"图"}]}', frames, signal: new AbortController().signal };
  const result = await generateFishText({ ...sample,
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['image'] }),
      async *stream({ messages, tools }) {
        assert.equal(tools, undefined);
        assert.equal(messages[0].content[1].attachment.attachmentId, 'attachment');
        yield { type: 'text-delta', index: 0, text: '嘿' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '嘿' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }, attachments: { saveImages: async () => [{ attachmentId: 'attachment' }] },
  });
  assert.equal(result.text, '嘿');
});

test('作品分享意图仅在抖音私聊的明确请求中返回受限动作', async t => {
  assert.equal(explicitShareRequest('给我分享一个视频'), true);
  assert.equal(explicitShareRequest('找肥鱼视频'), true);
  assert.equal(explicitShareRequest('再找个大肥鱼视频'), true);
  assert.equal(explicitShareRequest('这个视频挺有意思'), false);
  assert.equal(explicitShareRequest('别再找肥鱼视频'), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-share-intent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const config = { enabled: true, channels: {
    'douyin-private': { mode: 'active', token: 'y'.repeat(48) },
    'douyin-group': { mode: 'active', token: 'z'.repeat(48) },
  } };
  fs.writeFileSync(configFile, JSON.stringify(config));
  const api = createFishReplies({ configFile, memoryDir: () => path.join(dir, 'character', 'memory'),
    role: () => ({ text: '角色', silent: false }), generate: async ({ prompt }) => {
      const payload = JSON.parse(prompt);
      assert.equal(payload.allowShareRequest, payload.kind === 'private' && payload.text.includes('分享'));
      return { text: payload.allowShareRequest ? '{"action":"share_request","query":"猫咪"}' : '这个我也挺喜欢的。' };
    } });
  async function draft(channel, kind, text, messageId, recent = [], previousShare) {
    let result;
    const input = { channel, mode: 'active', accountId: 'name:douyin-web', conversationId: 'name:chat', senderId: 'name:owner',
      conversationKind: kind, messageId, identityVerified: false, text, recent, previousShare };
    await api.handle({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.channels[channel].token },
      socket: { remoteAddress: '127.0.0.1' } }, {}, 'draft', {
      readBody: async () => input, sendJson: (value, status = 200) => { result = { ...value, status }; },
    });
    return result;
  }
  assert.deepEqual(await draft('douyin-private', 'private', '给我分享一个视频', 'private-1'),
    { ok: true, action: 'share_request', query: '好看 有趣', status: 200 });
  assert.equal((await draft('douyin-private', 'private', '再找个大肥鱼视频', 'private-3')).query, '大肥鱼');
  assert.equal((await draft('douyin-private', 'private', '再找个别的', 'private-4', [
    { text: '给我分享一个大肥鱼的视频' }, { kind: 'shared-work', isSelf: true }, { text: '再找个别的' },
  ])).query, '大肥鱼');
  assert.equal((await draft('douyin-private', 'private', '再找个别的', 'private-5')).action, 'reply');
  const previousShare = { triggerText: '再找一个', videoId: '1234567890', query: '大肥鱼', comment: '这条肥鱼晃着尾巴呢。' };
  const withComment = [
    { text: previousShare.triggerText },
    { kind: 'shared-work', isSelf: true, videoId: previousShare.videoId },
    { text: previousShare.comment, isSelf: true },
  ];
  assert.equal((await draft('douyin-private', 'private', '再找个别的', 'private-6',
    [...withComment, { text: '再找个别的' }], previousShare)).query, '大肥鱼');
  assert.equal((await draft('douyin-private', 'private', '再找个别的', 'private-7',
    [...withComment, { text: '我先去吃饭' }, { text: '再找个别的' }], previousShare)).action, 'reply');
  assert.equal((await draft('douyin-private', 'private', '再找个别的', 'private-8',
    [...withComment, { text: '再找个别的' }], { ...previousShare, videoId: '1234567891' })).action, 'reply');
  assert.equal((await draft('douyin-group', 'group', '@肥鱼分享一个视频', 'group-1')).action, 'reply');
  assert.equal((await draft('douyin-private', 'private', '这个视频挺有意思', 'private-2')).action, 'reply');
});

test('候选选择只接收原分享请求中的最多三条作品并缓存唯一候选', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-share-select-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const token = 'p'.repeat(48);
  const config = { enabled: true, channels: { 'douyin-private': { mode: 'active', token } } };
  fs.writeFileSync(configFile, JSON.stringify(config));
  const calls = [];
  const api = createFishReplies({ configFile, memoryDir: () => path.join(dir, 'character', 'memory'),
    role: () => ({ text: '傲娇助手', silent: false }), generate: async ({ prompt, frames }) => {
      const payload = JSON.parse(prompt);
      calls.push({ payload, frames });
      if (Array.isArray(payload.candidates)) return { text: '```json\n' + JSON.stringify({
        videoId: payload.candidates[1].videoId, comment: '这只橘猫也太会撒娇了，给你看看。',
      }) + '\n```' };
      return { text: payload.allowShareRequest ? '{"action":"share_request","query":"猫咪"}' : '正常回复' };
    } });
  const base = { channel: 'douyin-private', mode: 'active', accountId: 'name:douyin-web', conversationId: 'name:chat',
    senderId: 'name:owner', conversationKind: 'private', messageId: 'source-1', identityVerified: false, text: '给我分享一个猫咪视频' };
  async function request(action, body) {
    let result;
    await api.handle({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      socket: { remoteAddress: '127.0.0.1' } }, {}, action, {
      readBody: async () => body, sendJson: (value, status = 200) => { result = { ...value, status }; },
    });
    return result;
  }
  const draft = await request('draft', base);
  assert.equal(draft.action, 'share_request');
  const candidates = [
    { videoId: '1234567890', title: '第一条', frames: [{ mime: 'image/png', data: Buffer.from('frame-one').toString('base64') }] },
    { videoId: '1234567891', title: '第二条', frames: [{ mime: 'image/png', data: Buffer.from('frame-two').toString('base64') }] },
  ];
  const selected = await request('select-share', { ...base, candidates });
  assert.deepEqual(selected, { ok: true, action: 'selected', videoId: '1234567891', comment: '这只橘猫也太会撒娇了，给你看看。', status: 200 });
  assert.equal(calls.filter(call => Array.isArray(call.payload.candidates)).length, 1);
  assert.equal(calls.at(-1).frames.length, 2);
  assert.deepEqual(calls.at(-1).payload.candidates.map(item => item.frameNumber), [1, 2]);
  assert.equal((await request('select-share', { ...base, candidates })).duplicate, true);
  assert.equal((await request('select-share', { ...base, candidates: [...candidates, { videoId: '1234567892' }, { videoId: '1234567893' }] })).status, 400);
  assert.equal((await request('select-share', { ...base, messageId: 'other', candidates })).status, 409);
});
