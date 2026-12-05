import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createFishActions, douyinUrl, interpretFishAction } from '../src/fish-actions.js';

const url = 'https://www.douyin.com/video/123456789012';
const owners = {
  qq: { accountId: '11111', conversationId: '22222', senderId: '22222' },
  wechat: { accountId: 'wxid_bot', conversationId: 'wxid_owner', senderId: 'wxid_owner' },
  douyin: { accountId: '123456', conversationId: '0:1:123456:456789', senderId: '456789' },
};
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-actions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actions.json');
  const cfg = { enabled: true, owners, role: 'fish', modes: { qq: 'active', wechat: 'active', 'douyin-private': 'active' },
    destinations: { wechat: true, douyin: true, qq: true } };
  const sent = [];
  const calls = [];
  const shared = [];
  const source = (messageId, platform = 'qq') => ({ ...owners[platform], platform,
    channel: platform === 'douyin' ? 'douyin-private' : platform, conversationKind: 'private', identityVerified: true, messageId });
  const options = { file, config: () => cfg,
    execute: async (kind, params) => {
      calls.push({ kind, params });
      if (kind === 'readDouyinComments') return { ok: true, video: { id: '123456789012', url }, comments: [{ text: '在讨论猫为什么蹭镜头' }] };
      return { ok: true, videos: [{ id: '123456789012', url }, { id: '123456789013', url: url.replace(/2$/, '3') }] };
    },
    deliver: async (target, body, dispatch) => {
      assert.equal(dispatch.beforeDispatch(), true);
      assert.match(dispatch.operationId, /^[0-9a-f]{64}$/);
      sent.push({ target, body });
      return { status: 'confirmed' };
    },
    commentReply: async ({ comments }) => '有人在聊' + comments[0].slice(3) + '。',
    writeExperience: entry => shared.push(entry),
  };
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { action: createFishActions(options), file, cfg, state, options, sent, calls, shared, source };
}
async function settled(instance) {
  for (let counter = 0; counter < 80 && (instance.status().running || instance.status().queued); counter += 1) await delay(5);
  assert.equal(instance.status().running, false);
}

test('混合聊天辨认搜索，明确转给绑定平台，普通话与禁止动作不启动任务', () => {
  assert.deepEqual(interpretFishAction('今天好累，找条肥鱼视频看看', null, 'qq'), { kind: 'searchDouyin', query: '肥鱼' });
  assert.deepEqual(interpretFishAction('把那条链接发到我微信', { url }, 'qq'), { kind: 'sendLink', target: 'wechat', url });
  assert.deepEqual(interpretFishAction('找条喵咪抖音视频发我微信', null, 'qq'), { kind: 'searchDouyin', query: '喵咪', target: 'wechat' });
  assert.deepEqual(interpretFishAction('找条猫咪抖音视频发到微信', null, 'douyin'), { kind: 'searchDouyin', query: '猫咪', target: 'wechat' });
  assert.deepEqual(interpretFishAction('帮我在抖音找猫咪表情包', null, 'qq'), { kind: 'searchDouyinSticker', query: '猫咪表情包' });
  assert.deepEqual(interpretFishAction('找条猫咪视频发给我', null, 'douyin'), { kind: 'searchDouyin', query: '猫咪' });
  assert.equal(interpretFishAction('我分享的抖音视频你看一下', null, 'douyin'), null);
  assert.equal(interpretFishAction('我转发到抖音了', null, 'wechat'), null);
  assert.deepEqual(interpretFishAction('把我刚分享的视频转发到微信', { url }, 'douyin'),
    { kind: 'sendLink', target: 'wechat', url });
  assert.deepEqual(interpretFishAction('把视频转到我微信。', { url }, 'douyin'),
    { kind: 'sendLink', target: 'wechat', url });
  assert.deepEqual(interpretFishAction('转发这条视频', { url }, 'douyin'),
    { kind: 'sendLink', target: 'douyin', url });
  assert.deepEqual(interpretFishAction('分享一个猫咪视频', null, 'douyin'), { kind: 'searchDouyin', query: '猫咪' });
  assert.equal(interpretFishAction('不要帮我找一个视频', null, 'qq'), null);
  assert.equal(interpretFishAction('那个视频挺有意思', null, 'qq'), null);
  assert.deepEqual(interpretFishAction('你能连上微信和抖音吗', null, 'qq'), { kind: 'platformStatus', platforms: ['wechat', 'douyin'] });
  assert.deepEqual(interpretFishAction('你能碰到抖音那边吗', null, 'qq'), { kind: 'platformStatus', platforms: ['douyin'] });
  assert.deepEqual(interpretFishAction('让你去也碰不到吗', { statusPlatforms: ['douyin'] }, 'qq'),
    { kind: 'platformStatus', platforms: ['douyin'] });
  assert.deepEqual(interpretFishAction('去抖音搜索猫咪表情包再保存', null, 'qq'), { kind: 'searchDouyinSticker', query: '猫咪表情包' });
  assert.equal(interpretFishAction('不要去抖音搜索猫咪表情包再保存', null, 'qq'), null);
  assert.equal(douyinUrl('https://www.douyin.com.attacker.invalid/video/123456789012'), '');
  assert.equal(douyinUrl(url + '?track=example'), url);
});

test('后台搜索、同会话追问及跨端发送只执行一次', async t => {
  const f = fixture(t);
  f.cfg.unified = { qq: { mode: 'active' }, wechat: { mode: 'active' }, 'douyin-private': { mode: 'active' } };
  const first = f.source('1');
  const plan = f.action.prepare(first, '找条猫咪视频');
  assert.equal(f.calls.length, 0);
  assert.equal(f.action.queue(first, plan), true);
  assert.equal(f.action.queue(first, plan), false);
  await settled(f.action);
  assert.equal(f.sent[0].body.url, url);
  const second = f.source('2');
  assert.equal(f.action.queue(second, f.action.prepare(second, '再找一个')), true);
  await settled(f.action);
  assert.equal(f.calls[1].params.excludeId, '123456789012');
  const third = f.source('3');
  const share = f.action.prepare(third, '把那条链接发到我微信');
  assert.equal(f.action.queue(third, share), true);
  await settled(f.action);
  assert.deepEqual(f.sent.map(item => item.target.platform), ['qq', 'qq', 'wechat', 'qq']);
  assert.deepEqual(f.sent[2].body, { url: url.replace(/2$/, '3') });
  assert.equal(f.action.queue(third, share), false);
});

test('已核验抖音私聊用作品卡回搜索结果，跨端发链接，明确要链接时不发卡', async t => {
  const f = fixture(t);
  f.cfg.unified = { 'douyin-private': { mode: 'active' } };
  const source = id => ({ ...f.source(id, 'douyin'), unified: true });
  assert.equal(f.action.prepare(source('batch'), '你能发视频吗？', '', ['去抖音找条猫咪视频发给我']).action.query, '猫咪');
  for (const [id, request, work] of [
    ['search', '去抖音找猫咪视频发给我'],
    ['forward', '把这条作品转发到微信', url],
    ['link', '把这条视频的链接发给我', url],
  ]) {
    const trigger = source(id);
    assert.equal(f.action.queue(trigger, f.action.prepare(trigger, request, work)), true);
    await settled(f.action);
  }
  assert.equal(f.sent.filter(row => row.body.card).length, 1);
  assert.equal(f.sent[0].body.url, url);
  assert.equal(f.sent[0].target.platform, 'douyin');
  assert.ok(f.sent.some(row => row.target.platform === 'wechat' && row.body.url === url && !row.body.card));
  assert.ok(f.sent.some(row => row.target.platform === 'douyin' && row.body.url === url && !row.body.card));
});

test('追问进度从同一私聊的操作账本取结果，未提交时不声称正在搜索', async t => {
  const f = fixture(t);
  let finish;
  const execute = () => new Promise(resolve => { finish = resolve; });
  const action = createFishActions({ ...f.options, execute });
  const source = f.source('progress');
  assert.equal(action.progress(source, '现在呢'), '');
  const plan = action.prepare(source, '去抖音找猫咪视频');
  assert.equal(action.progress(source, '现在呢'), '');
  assert.equal(action.queue(source, plan), true);
  assert.match(action.progress(source, '现在呢'), /还在处理/);
  assert.equal(action.progress({ ...source, identityVerified: false }, '现在呢'), '');
  assert.equal(action.progress(f.source('other-platform', 'wechat'), '现在呢'), '');
  finish({ ok: true, videos: [] });
  await settled(action);
  assert.match(action.progress(source, '找到了吗'), /没找到/);
});

test('拒绝其他人、群聊和影子，已确认的明确任务可跨新聊天继续', async t => {
  const f = fixture(t);
  const owner = f.source('1');
  assert.equal(f.action.prepare({ ...owner, senderId: '12345' }, '找条猫视频'), null);
  assert.equal(f.action.prepare({ ...owner, conversationKind: 'group' }, '找条猫视频'), null);
  f.cfg.modes.qq = 'shadow';
  assert.equal(f.action.prepare(owner, '找条猫视频'), null);
  f.cfg.modes.qq = 'active';
  const plan = f.action.prepare(owner, '找条猫视频');
  assert.equal(f.action.prepare(f.source('2'), '我先去吃饭'), null);
  assert.equal(f.action.canStart(owner, plan), true);
  assert.equal(f.action.queue(owner, plan), true);
  await settled(f.action);
  assert.equal(f.sent.length, 1);
  assert.equal(f.state().jobs[plan.id].status, 'confirmed');
  f.cfg.destinations.wechat = false;
  assert.ok(f.action.prepare(f.source('3'), '把 ' + url + ' 发到我微信').text);
});

test('媒体指令区分收藏、明确发图、语音与普通聊天', () => {
  assert.deepEqual(interpretFishAction('找个大肥鱼表情包发给我，并存起来', null, 'douyin'), {
    kind: 'searchDouyinSticker', query: '大肥鱼表情包', send: true,
  });
  assert.equal(interpretFishAction('从图库找个猫咪表情包', null, 'douyin'), null);
  assert.deepEqual(interpretFishAction('去抖音找个猫咪表情包存了再发我微信', null, 'qq'), {
    kind: 'searchDouyinSticker', query: '猫咪表情包', send: true, target: 'wechat',
  });
  assert.deepEqual(interpretFishAction('在微信发张你图库里的猫咪表情包', null, 'douyin'), {
    kind: 'sendSticker', query: '猫咪', target: 'wechat',
  });
  assert.deepEqual(interpretFishAction('用语音说「晚安」，再发到我的微信', null, 'qq'), {
    kind: 'sendVoice', speech: '晚安', target: 'wechat',
  });
  assert.deepEqual(interpretFishAction('用语音说「你把那条发到我微信」', null, 'qq'), {
    kind: 'sendVoice', speech: '你把那条发到我微信',
  });
  assert.deepEqual(interpretFishAction('用语音给我回一句', null, 'wechat'), { kind: 'sendVoice' });
  assert.deepEqual(interpretFishAction('我们刚约了什么语音回答', null, 'qq'), { kind: 'sendVoice' });
  assert.equal(interpretFishAction('我更喜欢语音回答', null, 'qq'), null);
  assert.equal(interpretFishAction('我发来的图片', null, 'wechat'), null);
  assert.equal(interpretFishAction('不要给我发一张表情包', null, 'wechat'), null);
  assert.equal(interpretFishAction('刚才我去抖音搜表情包保存了', null, 'wechat'), null);
  assert.equal(interpretFishAction('把我发来的图片保存成表情包', null, 'wechat'), null);
  assert.deepEqual(interpretFishAction('把刚才抖音找的表情包发我', { stickerQuery: '大肥鱼表情包' }, 'wechat'),
    { kind: 'sendSticker', query: '大肥鱼表情包' });
  assert.deepEqual(interpretFishAction('再次发我', { stickerQuery: '大肥鱼表情包' }, 'wechat'),
    { kind: 'sendSticker', query: '大肥鱼表情包' });
  for (const text of ['那再找一轮', '找别的', '大肥鱼但是不要这张', '去抖音再找一张大肥鱼表情发我', '再找一张发我', '这张不要，换一张']) {
    assert.deepEqual(interpretFishAction(text, {
      search: { kind: 'searchDouyinSticker', query: '大肥鱼表情包', send: true },
      workId: '7705763743283547428',
    }, 'qq'), { kind: 'searchDouyinSticker', query: '大肥鱼表情包', different: true, excludeId: '7705763743283547428', send: true });
  }
  assert.deepEqual(interpretFishAction('找大肥鱼的表情包', null, 'wechat'),
    { kind: 'searchDouyinSticker', query: '大肥鱼表情包' });
});

test('表情续搜沿用同一私聊明确交代的搜索，不重选上一件作品', async t => {
  const f = fixture(t);
  const calls = [];
  const action = createFishActions({ ...f.options,
    execute: async (kind, params) => {
      calls.push({ kind, params });
      return { ok: true, bytes: Buffer.from('image'), workId: '123456789012' };
    },
    saveSticker: () => ({ ok: true, duplicate: calls.length > 2, path: 'D:/fish-fixture/sticker.png' }),
  });
  const first = f.source('first', 'wechat');
  assert.ok(action.queue(first, action.prepare(first, '去抖音找大肥鱼的表情包发给我然后存起来')));
  await settled(action);
  action.prepare(f.source('intervening', 'wechat'), '收到了');
  const next = f.source('next', 'wechat');
  assert.ok(action.queue(next, action.prepare(next, '再找一个')));
  await settled(action);
  assert.equal(calls[1].kind, 'searchDouyinSticker');
  assert.equal(calls[1].params.query, '大肥鱼表情包');
  assert.equal(calls[1].params.excludeId, '123456789012');
  const third = f.source('duplicate-image', 'wechat');
  assert.ok(action.queue(third, action.prepare(third, '去抖音找呀')));
  await settled(action);
  assert.match(f.sent.at(-1).body.text, /没找到另一张/);
  assert.equal(f.sent.filter(({ body }) => body.image).length, 2);
  assert.equal(action.prepare(f.source('different', 'qq'), '再找一个'), null);
  assert.equal(action.prepare(f.source('clarify', 'qq'), '去抖音找呀').text, '你想让我去抖音找什么，视频还是表情包？');
  assert.equal(action.prepare(f.source('batch', 'wechat'), '去抖音找呀', '', ['找条猫咪视频']).action.query, '猫咪');
});

test('抖音搜图三端可存，只有明确提出才送媒体，确认入库和回执各自独立', async t => {
  const f = fixture(t);
  const saved = [];
  const confirmed = [];
  const image = 'D:/fish-fixture/猫咪.png';
  const bytes = Buffer.from('fake executor image');
  const action = createFishActions({ ...f.options,
    execute: async () => ({ ok: true, bytes, workId: '123456789012' }),
    saveSticker: (_source, candidate, allowed) => {
      assert.equal(allowed(), true);
      saved.push(candidate);
      return { ok: true, id: 'chosen', path: image };
    },
    onDelivered: (source, receipt) => confirmed.push({ source, ...receipt }),
  });
  for (const [index, platform] of ['qq', 'wechat', 'douyin'].entries()) {
    const source = f.source(String(index), platform);
    const plan = action.prepare(source, '去抖音搜猫咪表情包再保存');
    assert.ok(action.queue(source, plan));
    await settled(action);
  }
  assert.equal(saved.length, 3);
  assert.equal(f.sent.some(({ body }) => body.image), false);
  const source = f.source('test-send');
  const plan = action.prepare(source, '去抖音搜猫咪表情包，存了再发我微信');
  assert.ok(action.queue(source, plan));
  await settled(action);
  assert.deepEqual(f.sent.slice(-2).map(({ target, body }) => [target.platform, body.image || body.text]), [
    ['wechat', image], ['qq', '找到一张，已经存进我的共用表情库。表情发到你的微信了。'],
  ]);
  assert.equal(action.queue(source, plan), false);
  assert.equal(confirmed.length, 4);
  assert.ok(confirmed.every(receipt => /^[a-f0-9]{64}$/.test(receipt.operationId) && !receipt.text.includes('D:/')));
  assert.equal(f.state().jobs[plan.id].mediaConfirmed, true);
});

test('语音复用用户指定内容或已送达对白，抖音只给确定的文字反馈', async t => {
  const f = fixture(t);
  const spoken = [];
  const wave = 'D:/fish-fixture/voice.wav';
  const action = createFishActions({ ...f.options, synthesizeVoice: (text, options) => {
    assert.match(options.operationId, /^[a-f0-9]{64}$/);
    spoken.push(text);
    return wave;
  } });
  for (const [id, platform, request, reply] of [
    ['one', 'qq', '用语音说晚安', '不应替代'],
    ['two', 'wechat', '发我条语音', '要好好睡啊'],
    ['three', 'douyin', '给我发一条语音', '晚安'],
  ]) {
    const source = f.source(id, platform);
    assert.ok(action.queue(source, action.prepare(source, request), reply));
    await settled(action);
  }
  assert.deepEqual(spoken, ['晚安', '要好好睡啊']);
  assert.deepEqual(f.sent.map(({ body }) => body.voice || body.text), [wave, wave, '抖音这边目前只能回文字，语音可以发微信或 QQ。']);
});

test('任务准备或执行途中换绑和换模式会取消，未核验的媒体不写送达对话', async t => {
  const f = fixture(t);
  let release;
  const receipt = [];
  const picked = new Promise(resolve => { release = resolve; });
  const action = createFishActions({ ...f.options,
    pickSticker: () => picked,
    onDelivered: (_source, body) => receipt.push(body),
  });
  const first = f.source('first');
  const plan = action.prepare(first, '去抖音搜猫咪表情包保存并发到我微信');
  f.cfg.owners = { ...f.cfg.owners, wechat: { ...owners.wechat, senderId: 'wxid_changed' } };
  assert.equal(action.canStart(first, plan), false);
  const second = f.source('second');
  const ready = action.prepare(second, '给我发张猫咪表情包');
  assert.ok(action.queue(second, ready));
  f.cfg.modes.qq = 'shadow';
  release({ ok: true, path: 'D:/fish-fixture/image.png' });
  await settled(action);
  assert.equal(f.state().jobs[ready.id].status, 'superseded');
  assert.equal(f.sent.length, 0);
  assert.equal(receipt.length, 0);
});

test('评论读取只写共享公开摘要，发送结果不明和重启不会重发', async t => {
  const f = fixture(t);
  const read = f.source('1');
  f.action.queue(read, f.action.prepare(read, '看看这条抖音评论区在聊什么 ' + url));
  await settled(f.action);
  assert.match(f.sent[0].body.text, /蹭镜头/);
  assert.equal(f.shared[0].platform, 'douyin');
  const cross = createFishActions({ ...f.options, deliver: async (target, body) => {
    f.sent.push({ target, body });
    return { status: 'uncertain' };
  } });
  const next = f.source('2');
  const plan = cross.prepare(next, '把这条链接发到我微信');
  cross.queue(next, plan);
  await settled(cross);
  assert.equal(f.state().jobs[plan.id].status, 'uncertain');
  const restart = createFishActions(f.options);
  restart.recover();
  await settled(restart);
  assert.equal(restart.queue(next, plan), false);
  assert.equal(f.sent.filter(item => item.target.platform === 'wechat').length, 1);
});
