import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sameInboundTail, acquireLock, replyStatus, tick } from './web-channel.mjs';
import { selectConversation } from './web-dm.mjs';

test('精确选择检查会话类型、可见尺寸和原生 ID', () => {
  const privateRow = { name: '一样', isGroup: false, conversationId: 'private-1', index: 0, w: 40, h: 20 };
  const groupRow = { name: '一样（12）', isGroup: true, conversationId: 'group-1', index: 1, w: 40, h: 20 };
  const rows = [privateRow, groupRow];
  assert.equal(selectConversation(rows, '一样', { conversationKind: 'private' }), privateRow);
  assert.equal(selectConversation(rows, '一样', { conversationKind: 'group' }), groupRow);
  assert.equal(selectConversation(rows, '一样', { conversationKind: 'private', conversationId: 'wrong' }), null);
  assert.equal(selectConversation([...rows, { ...privateRow, conversationId: 'private-2' }], '一样', { conversationKind: 'private' }), null);
  assert.equal(selectConversation([{ ...privateRow, h: 0 }], '一样', { conversationKind: 'private' }), null);
});

test('状态检查可读出活跃 PID 和浏览器登录状态，重复启动被挡住', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-douyin-worker-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const lockFile = path.join(directory, 'web-channel.lock');
  const stateFile = path.join(directory, 'watermark.json');
  fs.writeFileSync(stateFile, JSON.stringify({ convs: {}, replyStatus: { group: { lastError: '测试失败' } } }));
  const release = acquireLock(lockFile);
  assert.equal(typeof release, 'function');
  assert.equal(acquireLock(lockFile), null);
  const inspectBrowser = async () => ({ login: 'login-required' });
  const status = await replyStatus({ stateFile, lockFile, inspectBrowser });
  assert.deepEqual(status.worker, { running: true, pid: process.pid });
  assert.deepEqual(status.browser, { login: 'login-required' });
  assert.equal(status.group.lastError, '测试失败');
  release();
  assert.deepEqual((await replyStatus({ stateFile, lockFile, inspectBrowser })).worker, { running: false, pid: 0 });
});

const inputMessage = (id, text, extra = {}) => ({ id, text, fromMe: false, kind: 'text', ...extra });

function fixture(t, { mode = 'active', group = false, trigger = 'auto' } = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-douyin-'));
  t.after(() => fs.rmSync(temporary, { force: true, recursive: true }));
  const stateFile = path.join(temporary, 'state.json');
  const name = '测试会话';
  const log = { requests: [], receipts: [], outbound: [], legacy: 0 };
  const client = {
    mode: () => f.mode,
    draft: async (input, options) => {
      log.requests.push({ input, options });
      return { action: 'reply', text: 'SurfCore 回复' };
    },
    receipt: async (input, text, options) => log.receipts.push({ input, text, options }),
  };
  const f = {
    mode,
    rows: [inputMessage('1', '来了吗')],
    preview: '第一条',
    sent: { ok: true },
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).convs[name],
    options: {
      stateFile,
      readConfig: () => ({ identity: { selfNickname: '大肥鱼' }, social: { trigger, groupWhitelist: ['101'], friendWhitelist: ['101'] } }),
      readChannels: () => ({ [group ? 'groups' : 'friends']: [{ id: '101', name }] }),
      clients: { group: client, private: client },
      list: async () => [{ name, conversationId: 'c101', preview: f.preview }],
      read: async (_name, options) => {
        assert.equal(options.exact, f.mode === 'active');
        assert.equal(options.conversationId, 'c101');
        return { header: _name, messages: f.rows };
      },
      send: async (_name, text, options) => {
        const current = f.outboundRows || f.rows;
        if (!options.verify(current)) return { ok: false, superseded: true };
        options.beforeDispatch(current);
        assert.equal(f.state().pending.reply, text);
        log.outbound.push(text);
        return f.sent;
      },
      ask: async () => { log.legacy += 1; return { ok: true, reply: '原回复' }; },
      observeImage: async () => ({ ok: true, text: '一只橘猫' }),
      observeVideo: async () => ({ ok: true, text: '一场雪' }),
      publish() {},
      record() {},
    },
    client,
    log,
  };
  return f;
}

test('新绑定的群要核对网页会话标识，首次只登记历史水位', async (t) => {
  const f = fixture(t, { group: true });
  const [group] = f.options.readChannels().groups;
  f.options.readChannels = () => ({ groups: [{ ...group, webConversationId: 'c101' }] });
  let conversationId = 'other';
  f.options.list = async () => [{ name: group.name, isGroup: true, conversationId, preview: f.preview }];
  await tick(f.options);
  assert.equal(f.log.requests.length, 0);
  conversationId = 'c101';
  await tick(f.options);
  assert.equal(f.log.requests.length, 0);
  assert.equal(f.state().verifiedGroupId, 'c101');
  f.rows.push(inputMessage('2', '这是新的测试消息'));
  f.preview = '第二条';
  await tick(f.options);
  assert.equal(f.log.requests.length, 1);
  assert.equal(f.log.requests[0].input.conversationKind, 'group');
  assert.equal(f.log.receipts.length, 1);
});

test('私聊保留图像和视频观察，发送成功才登记回执', async (t) => {
  const f = fixture(t);
  f.rows.push(inputMessage('2', '', { kind: 'image' }));
  f.rows.push(inputMessage('3', '', { kind: 'video' }));
  await tick(f.options);
  assert.deepEqual(f.log.requests[0].input.media, [
    { kind: 'image', text: '一只橘猫' }, { kind: 'video', text: '一场雪' },
  ]);
  assert.equal(f.log.requests[0].input.identityVerified, false);
  assert.equal(f.log.requests[0].input.conversationId, 'name:c101');
  assert.deepEqual(f.log.outbound, ['SurfCore 回复']);
  assert.equal(f.log.legacy, 0);
  assert.equal(f.log.receipts[0].input.messageId, f.log.requests[0].input.messageId);
  assert.equal(f.log.receipts[0].options.mode, 'active');
  await tick(f.options);
  assert.equal(f.log.outbound.length, 1);
});

test('从无链接作品卡核验到的 ID 在下一轮仍对应原气泡', async t => {
  const f = fixture(t);
  const videoId = '7600000000000000001';
  f.rows = [inputMessage('card', '分享了一条作品', { kind: 'shared-work', sharedWork: {}, src: 'https://example.com/cover' })];
  f.options.observeVideo = async () => ({ ok: true, text: '一只猫', videoId });
  await tick(f.options);
  assert.equal(f.log.requests[0].input.recent[0].videoId, videoId);
  f.rows.push(inputMessage('reply', 'SurfCore 回复', { fromMe: true }),
    inputMessage('forward', '把刚才那条视频转发到我微信'));
  f.preview = '转发指令';
  await tick(f.options);
  assert.equal(f.log.requests[1].input.recent[0].videoId, videoId);
});

test('连发图片时逐条核验最近两张，合在同一轮回复', async (t) => {
  const f = fixture(t);
  const seen = [];
  f.rows.push(
    inputMessage('2', '', { kind: 'image' }),
    inputMessage('3', '', { kind: 'image' }),
    inputMessage('4', '这张呢', { kind: 'image' }),
  );
  f.options.observeImage = async (_name, _options, images) => {
    assert.equal(images.length, 1);
    seen.push(images[0].id);
    return { ok: true, text: images[0].id === '3' ? '蓝圆' : '黄方块' };
  };
  await tick(f.options);
  assert.deepEqual(seen, ['3', '4']);
  const { input } = f.log.requests[0];
  assert.match(input.text, /没看清）\n（图片）蓝圆\n这张呢\n（图片）黄方块/);
  assert.deepEqual(input.media, [{ kind: 'image', text: '蓝圆' }, { kind: 'image', text: '黄方块' }]);
  assert.equal(f.log.outbound.length, 1);
});

test('一张图片取不到时，其他图片的观察仍能送进同一轮回复', async (t) => {
  const f = fixture(t);
  const log = [];
  f.options.record = (...args) => log.push(args);
  f.rows.push(inputMessage('2', '', { kind: 'image' }), inputMessage('3', '', { kind: 'image' }));
  f.options.observeImage = async (_name, _options, [image]) => image.id === '2'
    ? { ok: false, error: '媒体对应不唯一' }
    : { ok: true, text: '黄方块' };
  await tick(f.options);
  assert.ok(log.some(entry => entry[0] === 'IMG_EMPTY' && entry[2] === '媒体对应不唯一'));
  assert.match(f.log.requests[0].input.text, /没看清）\n（图片）黄方块/);
  assert.deepEqual(f.log.requests[0].input.media, [{ kind: 'image', text: '黄方块' }]);
  assert.equal(f.log.outbound.length, 1);
});

test('群聊影子请求后仍发送原回复，群触发和收件范围独立', async (t) => {
  const f = fixture(t, { mode: 'shadow', group: true });
  await tick(f.options);
  assert.equal(f.log.requests[0].options.mode, 'shadow');
  assert.equal(f.log.requests[0].input.conversationKind, 'group');
  assert.equal(f.log.requests[0].input.addressed, false);
  assert.deepEqual(f.log.outbound, ['原回复']);
  assert.equal(f.log.receipts[0].options.mode, 'shadow');

  const gated = fixture(t, { group: true, trigger: 'mention' });
  await tick(gated.options);
  assert.equal(gated.log.requests.length, 0);
  assert.equal(gated.log.outbound.length, 0);

  const mentioned = fixture(t, { group: true, trigger: 'mention' });
  mentioned.rows = [inputMessage('2', '@ 大肥鱼 来了吗')];
  await tick(mentioned.options);
  assert.equal(mentioned.log.requests[0].input.addressed, true);
});

test('发送状态未知时重启先核对，未发现新出站气泡时不会重发', async (t) => {
  const f = fixture(t);
  f.sent = { ok: false };
  await tick(f.options);
  await tick(f.options);
  assert.equal(f.log.receipts.length, 0);
  assert.equal(f.log.outbound.length, 1);
  f.rows.push({ id: 'reply-1', text: 'SurfCore 回复', fromMe: true });
  await tick(f.options);
  assert.equal(f.log.receipts.length, 1);
  assert.equal(f.state().pending, undefined);
  assert.equal(f.log.outbound.length, 1);
});

test('发送期间原会话已被手动答复时丢弃草稿', async (t) => {
  const f = fixture(t);
  f.outboundRows = [...f.rows, { id: 'answered', text: '我已回', fromMe: true }];
  await tick(f.options);
  assert.equal(f.state().pending, undefined);
  assert.equal(f.log.outbound.length, 0);
  assert.equal(f.log.receipts.length, 0);
});

test('主动分享只把已核验的白名单私聊交给受限执行器', async t => {
  const f = fixture(t);
  f.rows = [inputMessage('1', '再找个大肥鱼视频')];
  const requests = [];
  f.client.draft = async input => { f.log.requests.push({ input }); return { action: 'share_request', query: '猫咪' }; };
  f.options.shareRequested = async request => {
    requests.push(request);
    f.rows.push({ id: 'out-card', kind: 'shared-work', fromMe: true });
    return { confirmed: true, videoId: '1234567890' };
  };
  await tick(f.options);
  assert.deepEqual(requests, [{ target: '测试会话', conversationId: 'c101', sourceMessageId: f.log.requests[0].input.messageId,
    query: '猫咪', explicit: true }]);
  assert.deepEqual(f.log.outbound, ['给你挑了这条，看看合不合你口味。']);
  assert.equal(f.state().pending, undefined);

  const group = fixture(t, { group: true });
  group.client.draft = async () => ({ action: 'share_request', query: '猫咪' });
  const blocked = [];
  group.options.shareRequested = async request => { blocked.push(request); return { confirmed: true }; };
  await tick(group.options);
  assert.deepEqual(blocked, []);
  assert.equal(group.log.outbound.length, 0);
});

test('候选搜索失败会给当前私聊一条实际结果，重复轮询不再发送', async t => {
  const f = fixture(t);
  f.rows = [inputMessage('1', '再找个大肥鱼视频')];
  f.client.draft = async input => {
    assert.equal(input.triggerText, '再找个大肥鱼视频');
    return { action: 'share_request', query: '大肥鱼' };
  };
  f.options.runDouyin = async action => {
    assert.equal(action, 'candidates');
    return { ok: true, result: { candidates: [] } };
  };
  await tick(f.options);
  f.preview = '变化';
  await tick(f.options);
  assert.deepEqual(f.log.outbound, ['我刚搜了，没找到能确认的合适作品。']);
});

test('主动分享确认一次作品卡，并在同一私聊发一句 SurfCore 配文', async t => {
  const f = fixture(t);
  f.rows = [inputMessage('1', '给我分享一个猫咪视频')];
  const calls = [];
  f.client.draft = async input => { f.log.requests.push({ input }); return { action: 'share_request', query: '猫咪' }; };
  f.client.selectShare = async (input, candidates, options) => {
    calls.push({ kind: 'select', input, candidates, options });
    return { action: 'selected', videoId: candidates[0].videoId, comment: '这只橘猫看得我也想伸手揉一下。' };
  };
  f.options.runDouyin = (action, args) => {
    calls.push({ kind: action, args });
    if (action === 'candidates') return { ok: true, result: { candidates: [
      { videoId: '1234567890', title: '猫咪', frames: [{ mime: 'image/png', data: 'aGVsbG8=' }] },
      { videoId: '1234567891', title: '小猫', frames: [] },
      { videoId: '1234567892', title: '猫咪日常', frames: [] },
    ] } };
    f.rows.push({ id: 'out-card', kind: 'shared-work', fromMe: true, sharedWork: { videoId: args.awemeId } });
    return { ok: true, result: { confirmed: true, deliveryUncertain: false, videoId: args.awemeId } };
  };
  await tick(f.options);
  assert.deepEqual(calls.map(call => call.kind), ['candidates', 'select', 'share']);
  assert.equal(calls[0].args.query, '猫咪');
  assert.equal(calls[1].candidates.length, 3);
  assert.equal(calls[1].options.mode, 'active');
  assert.deepEqual(calls[2].args, { target: '测试会话', expectedUserId: '101', awemeId: '1234567890', explicit: true, dryRun: false });
  assert.equal(f.state().shareDone.length, 1);
  assert.equal(f.state().sharePending, undefined);
  assert.deepEqual(f.log.outbound, ['这只橘猫看得我也想伸手揉一下。']);
  assert.equal(f.state().lastShare.comment, f.log.outbound[0]);
  f.preview = '已分享作品';
  await tick(f.options);
  assert.equal(calls.length, 3);
  assert.equal(f.log.outbound.length, 1);
});

test('发出作品卡后遇到人工回复、新入站或卡片不匹配时取消配文', async t => {
  for (const change of [
    { id: 'manual', kind: 'text', text: '我手动回了', fromMe: true },
    inputMessage('new', '等一下'),
    { id: 'other-card', kind: 'shared-work', fromMe: true, sharedWork: { videoId: '1234567891' } },
  ]) {
    const f = fixture(t);
    f.client.draft = async () => ({ action: 'share_request', query: '猫咪' });
    f.options.shareRequested = async () => {
      f.rows.push({ id: 'out-card', kind: 'shared-work', fromMe: true, sharedWork: { videoId: '1234567890' } });
      f.outboundRows = [...f.rows, change];
      return { confirmed: true, videoId: '1234567890' };
    };
    await tick(f.options);
    assert.equal(f.state().shareDone.length, 1);
    assert.equal(f.state().pending, undefined);
    assert.equal(f.log.outbound.length, 0);
  }
});

test('配文回执未知时只回读，下一轮不会重复发卡或配文', async t => {
  const f = fixture(t);
  f.client.draft = async () => ({ action: 'share_request', query: '猫咪' });
  let cards = 0;
  f.options.shareRequested = async () => {
    cards += 1;
    f.rows.push({ id: 'out-card', kind: 'shared-work', fromMe: true });
    return { confirmed: true, videoId: '1234567890' };
  };
  f.sent = { ok: false };
  await tick(f.options);
  assert.equal(f.state().pending.shareComment, true);
  await tick(f.options);
  assert.equal(f.state().pending.shareComment, true);
  f.rows.push({ id: 'out-comment', fromMe: true, kind: 'text', text: f.log.outbound[0] });
  await tick(f.options);
  assert.equal(f.state().pending, undefined);
  assert.equal(cards, 1);
  assert.equal(f.log.outbound.length, 1);
});

test('发送前核对允许旧消息被虚拟化，拒绝新消息和手动回复', () => {
  const a = inputMessage('1', '上一句');
  const b = inputMessage('2', '当前这句');
  assert.equal(sameInboundTail([a, b], [b]), true);
  assert.equal(sameInboundTail([a, b], [inputMessage('old', '重建了旧气泡'), b]), true);
  assert.equal(sameInboundTail([a, b], [a, b, b]), false);
  assert.equal(sameInboundTail([a, b], [a, b, inputMessage('3', '新消息')]), false);
  assert.equal(sameInboundTail([a, b], [a, b, { text: '已手动回答', fromMe: true }]), false);
});

test('旧正文水位迁移后允许同正文的新 DOM 消息且重启不重复', async t => {
  const f = fixture(t);
  f.rows = [inputMessage('dom:101', '同一句请求'), inputMessage('dom:102', '同一句请求')];
  fs.writeFileSync(f.options.stateFile, JSON.stringify({ convs: { '测试会话': { done: ['同一句请求'] } } }));
  await tick(f.options);
  assert.equal(f.log.requests.length, 1);
  assert.equal(f.log.requests[0].input.text, '同一句请求');
  const migrated = JSON.parse(fs.readFileSync(f.options.stateFile, 'utf8')).convs['测试会话'];
  assert.equal(migrated.legacyWatermarkMigrated, true);
  assert.ok(migrated.doneIds.includes('dom:101'));
  assert.ok(migrated.doneIds.includes('dom:102'));
  await tick(f.options);
  assert.equal(f.log.requests.length, 1);
  assert.equal(f.log.outbound.length, 1);
});

test('回复之后再次收到同正文，在复用 DOM 序号时仍处理一次', async t => {
  const f = fixture(t);
  const request = '给我分享一个大肥鱼的视频';
  f.rows = [
    inputMessage('dom:1', '上一轮已回复', { fromMe: true }),
    inputMessage('dom:0', request),
  ];
  fs.writeFileSync(f.options.stateFile, JSON.stringify({
    convs: { '测试会话': { legacyWatermarkMigrated: true, doneIds: ['dom:0'] } },
  }));
  await tick(f.options);
  f.preview = '更新了列表时间';
  await tick(f.options);
  assert.equal(f.log.requests.length, 1);
  assert.equal(f.log.requests[0].input.text, request);
});

test('已绑定群的新 @ 复用旧气泡 ID 时重新读回并只回复一次', async t => {
  const f = fixture(t, { group: true, trigger: 'mention' });
  const [group] = f.options.readChannels().groups;
  f.options.readChannels = () => ({ groups: [{ ...group, webConversationId: 'c101' }] });
  f.options.list = async () => [{ name: group.name, isGroup: true, conversationId: 'c101', preview: f.preview }];
  f.rows = [
    inputMessage('dom:1', '上一轮已回复', { fromMe: true }),
    inputMessage('dom:0', '肥鱼，你在干嘛？', { atMe: true }),
  ];
  fs.writeFileSync(f.options.stateFile, JSON.stringify({ convs: {
    [group.name]: { verifiedGroupId: 'c101', preview: f.preview, at: Date.now(),
      legacyWatermarkMigrated: true, doneIds: ['dom:0'] },
  } }));
  await tick(f.options);
  f.preview = '列表预览刷新';
  await tick(f.options);
  assert.equal(f.log.requests.length, 1);
  assert.equal(f.log.requests[0].input.addressed, true);
  assert.equal(f.log.receipts.length, 1);
});
