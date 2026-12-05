import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createFishReplies } from '../src/fish-replies.js';
import { generateFishText } from '../src/fish-model.js';
import { createFishConversation, fishMessageKey, unifiedReplyMode } from '../src/fish-conversation.js';
import { createFishWiki, fishWikiRequest } from '../src/fish-wiki.js';
import { historyRequest, ownerHistoryRows } from '../integrations/fish/owner-history.mjs';
import { createFishStickerLibrary, fishStickerRequest } from '../integrations/fish/fish-stickers.mjs';

const qq = { accountId: 'botqq', senderId: 'ownerqq', conversationId: 'ownerqq' };
const wechat = { accountId: 'wxid_bot', senderId: 'wxid_owner', conversationId: 'wxid_owner' };
const owner = { identityVerified: true, conversationKind: 'private' };
const token = 'w'.repeat(48);

test('统一对话只导入 24 小时内最多 20 条，按来源去重并隔离换绑', async () => {
  const now = 1_800_000_000_000;
  const bindings = { qq, wechat, douyin: { accountId: 'dy-bot', conversationId: 'dy-chat', senderId: 'dy-user' } };
  const cfg = { enabled: true, unified: { qq: { mode: 'active', scope: 'owner' } }, bindings };
  const saved = { timeline: {}, importStatus: {}, sequence: 0 };
  const rows = Array.from({ length: 21 }, (_, i) => ({ sourceId: String(i), text: '可核验消息 ' + i, at: now - 1000 + i }));
  const timeline = createFishConversation({
    state: () => saved, change: (_dir, apply) => apply(saved), secretText: () => false, now: () => now,
    bindingFor: (settings, platform) => settings.bindings[platform],
    currentBinding: (_dir, scope) => timeline.ownerScope(cfg) === scope,
    history: async platform => platform === 'qq' ? [
      ...rows, rows.at(-1), { sourceId: 'no-time', text: '缺时间' },
      { sourceId: 'expired', text: '超出时间范围', at: now - 86_400_001 },
      { text: '缺来源', at: now },
    ] : [],
  });
  const scope = timeline.ownerScope(cfg);
  saved.initialOwnerScope = scope;
  const source = { ...qq, platform: 'qq', conversationKind: 'private', messageId: '20' };
  const observed = timeline.record('test', scope, source, '同一条先在线收到');
  const report = await timeline.importHistory('test', cfg);
  assert.deepEqual(report.platforms.qq, { state: 'checked', added: 19, skipped: 6 });
  assert.equal(saved.timeline[scope].length, 20);
  assert.equal(saved.timeline[scope].at(-1), observed);
  assert.equal(timeline.latest('test', scope, fishMessageKey(source)), true);
  assert.equal(timeline.record('test', scope, source, '重放'), observed);
  const newer = { ...wechat, platform: 'wechat', conversationKind: 'private', messageId: 'next' };
  timeline.record('test', scope, newer, '接下一句');
  assert.equal(timeline.latest('test', scope, fishMessageKey(source)), false);
  assert.equal(timeline.previous('test', scope, fishMessageKey(newer)).at(-1), observed);
  const changed = { ...cfg, bindings: { ...bindings, wechat: { ...wechat, senderId: 'wxid_new' } } };
  assert.deepEqual(timeline.previous('test', timeline.ownerScope(changed)), []);
  assert.deepEqual(await timeline.importHistory('test', changed), { state: 'binding-changed' });
  assert.equal(unifiedReplyMode(cfg, 'qq', { owner: true, conversationKind: 'private' }), 'active');
  assert.equal(unifiedReplyMode(cfg, 'qq', { owner: false, conversationKind: 'private' }), 'legacy');
  assert.equal(unifiedReplyMode(cfg, 'qq', { owner: true, conversationKind: 'group' }), 'legacy');
});

test('已核验的主人读到 QQ 近期记录和显式查阅结果，群聊、同名与重新绑定隔离', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-continuity-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const configFile = path.join(dir, 'config.json');
  const cfg = { enabled: true, owners: { wechat }, channels: { wechat: { token, mode: 'active' } } };
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const requests = [], reads = [];
  const service = () => createFishReplies({
    configFile, memoryDir: () => dir, role: () => ({ text: '大肥鱼' }), ownerBinding: () => qq,
    generate: async ({ prompt }) => { requests.push(JSON.parse(prompt)); return { text: '我接上了。' }; },
    history: async (platform, binding) => {
      reads.push({ platform, binding });
      return [{ text: '旧对话里说到章鱼烧', fromMe: false }];
    },
    wiki: { context: () => '本地梗释义' },
    secretText: input => input.includes('不可传内部标记'),
  });
  let api = service();
  api.saveQqTurn({ ...qq, ...owner, messageId: 'qq-new' }, [{ text: '买两盆薄荷' }, { text: '不可传内部标记' }]);
  api = service();
  let sequence = 0;
  async function request(input, options = {}, action = 'draft') {
    let value;
    await api.handle({ method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } }, {}, action,
    { readBody: async () => ({ ...wechat, ...owner, channel: 'wechat', mode: 'active', messageId: String(++sequence), text: input, ...options }),
      sendJson: answer => { value = answer; } });
    return value;
  }
  await request('然后放哪儿？');
  assert.equal(requests.at(-1).ownerPrivateHistory[0].rows[0].text, '买两盆薄荷');
  assert.equal(requests.at(-1).ownerPrivateHistory[0].rows.length, 1);
  assert.equal(requests.at(-1).localMemeNotes, '本地梗释义');
  await request('我在QQ跟你说了啥？');
  assert.deepEqual(reads, [{ platform: 'qq', binding: qq }]);
  assert.equal(requests.at(-1).ownerPrivateHistory[0].rows[0].text, '旧对话里说到章鱼烧');
  for (const changed of [{ identityVerified: false }, { accountId: 'wxid_other' }, { conversationKind: 'group' }]) {
    const count = requests.length;
    await request('我在QQ跟你说了啥？', changed);
    if (requests.length > count) assert.equal(requests.at(-1).ownerPrivateHistory, undefined);
    assert.equal(reads.length, 1);
  }
  const turn = await request('刚才买的是龙井', { messageId: 'wechat-turn' });
  assert.doesNotMatch(api.qqRecall({ ...qq, ...owner }), /龙井/);
  await request('', { messageId: 'wechat-turn', outputText: turn.text }, 'receipt');
  assert.match(api.qqRecall({ ...qq, ...owner }), /龙井/);
  assert.doesNotMatch(api.qqRecall({ ...qq, ...owner, identityVerified: false }), /龙井/);
});

test('本地词库只读查询，平台聊天传递实际来回角色', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-wiki-'));
  const folder = path.join(dir, 'plugins', 'dsh-memewiki', 'data');
  fs.mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'memes.db'));
  db.exec("CREATE TABLE memes(title TEXT, summary TEXT, usage TEXT, origin TEXT, aliases TEXT); INSERT INTO memes VALUES('码头薯条','逛码头的玩笑','接一句薯条','','港口薯条,薯条船');");
  db.close();
  const wiki = createFishWiki(dir);
  t.after(() => { wiki.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  assert.match(wiki.context('今天玩码头薯条梗'), /逛码头/);
  assert.equal(wiki.context('码头'), '');
  fs.writeFileSync(path.join(dir, 'memewiki.json'), JSON.stringify({ 自动思考梗: false }));
  assert.equal(wiki.context('码头薯条'), '');
  assert.deepEqual(fishWikiRequest('梗维基插件能用了吗'), { query: '' });
  assert.deepEqual(fishWikiRequest('用梗维基查「薯条船」'), { query: '薯条船', explicit: true });
  assert.equal(fishWikiRequest('不用查梗维基'), null);
  assert.deepEqual(wiki.lookup('这个词不存在'), { ok: false, code: 'no-match' });
  assert.deepEqual(createFishWiki(path.join(dir, 'missing')).lookup(), { ok: false, code: 'unavailable' });
  const configFile = path.join(dir, 'fish-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, channels: { wechat: { token, mode: 'active' } } }));
  const api = createFishReplies({ configFile, memoryDir: () => dir, role: () => ({ text: '大肥鱼' }), wiki,
    generate: async () => { throw new Error('直接查词库无需生成'); } });
  async function lookup(text) {
    let value;
    await api.handle({ method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } }, {}, 'draft', {
      readBody: async () => ({ ...wechat, ...owner, channel: 'wechat', mode: 'active', messageId: text, text, actionOnly: true }),
      sendJson: answer => { value = answer; },
    });
    return value;
  }
  const capability = await lookup('梗维基插件能用了吗');
  assert.equal(capability.fixed, true);
  assert.match(capability.text, /可以查本地梗维基/);
  assert.match((await lookup('用梗维基查「薯条船」')).text, /逛码头的玩笑/);
  assert.match((await lookup('用梗维基插件查薯条船')).text, /逛码头的玩笑/);
  assert.match((await lookup('用梗维基查某个不存在的梗')).text, /没搜到/);
  let roles;
  await generateFishText({
    llm: { async *stream(options) {
      roles = options.messages.map(row => row.role);
      yield { type: 'text-delta', text: '可以呀', index: 0 };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } },
    route: { provider: 'p', model: 'm' }, system: 'role', frames: [], signal: new AbortController().signal,
    prompt: JSON.stringify({ kind: 'private', dialogue: true, text: '放阳台吗',
      recent: [{ text: '盆到了', self: false }, { text: '还差土', self: true }, { text: '放阳台吗', self: false }] }),
  });
  assert.deepEqual(roles, ['user', 'assistant', 'user']);
});

test('私聊收藏只处理图片字节，同图重试只记录一次', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-stickers-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2cAAAAASUVORK5CYII=', 'base64');
  const library = createFishStickerLibrary({ root: dir, readQq: async () => ({ bytes: png, messageId: 'qq-image' }) });
  const source = { ...qq, ...owner, platform: 'qq', messageId: 'qq-pic' };
  const command = '把刚才那张图存成表情包';
  assert.deepEqual(await library.collect({ ...source, identityVerified: false }, qq, command), { ok: false, code: 'forbidden' });
  assert.deepEqual(await library.collect(source, qq, command, () => false), { ok: false, code: 'expired' });
  assert.equal((await library.collect(source, qq, command)).ok, true);
  assert.equal((await library.collect(source, qq, command)).duplicate, true);
  const { stickers } = JSON.parse(fs.readFileSync(path.join(dir, 'index.json')));
  assert.equal(stickers.length, 1);
  assert.equal(stickers[0].sourceRef.imageId, 'qq-image');
  assert.equal(stickers[0].sourceRef.requestId, 'qq-pic');
  assert.deepEqual(historyRequest('我在QQ跟你说了啥？'), ['qq']);
  assert.equal(historyRequest('把微信聊天记录发到群里'), null);
  assert.deepEqual(ownerHistoryRows([{ text: '验证码 123456' }, { text: '晚饭吃面' }]), [{ text: '晚饭吃面', fromMe: false }]);
});

test('微信只用私聊里相邻的近期图片和表情话题识别短问，跨端公开图片保存要有授权和作品 ID', async t => {
  const recent = [{ self: false, kind: 'sticker', ageSec: 8 }, { self: false, text: '表情包', ageSec: 6 }, { self: true, text: '看到啦' }];
  const opts = { platform: 'wechat', recent };
  assert.equal(fishStickerRequest('存上了吗', opts), true);
  assert.equal(fishStickerRequest('先别存', opts), false);
  assert.equal(fishStickerRequest('存好了吗', { ...opts, platform: 'qq' }), false);
  assert.equal(fishStickerRequest('存好了吗', { ...opts, recent: [...recent, { self: false, kind: 'other' }] }), false);
  assert.equal(fishStickerRequest('存好了吗', { ...opts, recent: [{ ...recent[0], ageSec: 121 }, ...recent.slice(1)] }), false);
  assert.equal(fishStickerRequest('去抖音搜索猫咪表情包然后保存'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-public-stickers-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const library = createFishStickerLibrary({ root: dir });
  const source = { ...qq, ...owner, platform: 'qq' };
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2cAAAAASUVORK5CYII=', 'base64');
  const image = { bytes, workId: '7600000000000000001', query: '猫咪表情包' };
  assert.equal(library.savePublicDouyin(source, image).code, 'forbidden');
  assert.equal(library.savePublicDouyin(source, image, () => false).code, 'expired');
  assert.equal(library.savePublicDouyin(source, { ...image, workId: '无效' }, () => true).code, 'invalid-work');
  const saved = library.savePublicDouyin(source, image, () => true);
  assert.equal(saved.ok, true);
  const again = library.savePublicDouyin(source, image, () => true);
  assert.equal(again.duplicate, true);
  assert.equal(again.path, saved.path);
  assert.deepEqual(library.pick('猫咪'), { ok: true, id: saved.id, path: saved.path });
  assert.equal(library.pick('鲨鱼').code, 'no-match');
  assert.equal(library.pick('', 'different-id').code, 'no-match');
  const [entry] = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'))).stickers;
  assert.equal(entry.workId, image.workId);
  assert.equal(entry.source, 'douyin');
});
