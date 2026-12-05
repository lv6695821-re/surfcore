import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { normalizeWatchTopics, runPlatformAction } from './platform-actions.mjs'
import { createWechatLinkOutbox, matchesWechatLinkToken } from './wechat-dsh-bridge/lib/wechat-cross-link.mjs'
import { createNativeSettingsRoute } from './douyin-agent/native-settings.mjs'

const id = '7600000000000000001'
const dyUrl = `https://www.douyin.com/video/${id}`
const operationId = 'a'.repeat(64)

test('自主浏览只修正可选兴趣主题，保留原动作交给原生策略核对', () => {
  const sample = { action: 'stay', seconds: 12, reason: '再看一会儿', reflection: '前半段在介绍猫咪' }
  assert.deepEqual(JSON.parse(normalizeWatchTopics(JSON.stringify({ ...sample, topics: '猫咪' }))), { ...sample, topics: [] })
  assert.deepEqual(JSON.parse(normalizeWatchTopics(JSON.stringify({ ...sample, topics: [
    { topic: '猫咪', signal: 'like', extra: true }, { topic: '街舞', signal: 'yes' },
  ] }))), { ...sample, topics: [{ topic: '猫咪', signal: 'like' }] })
  assert.equal(normalizeWatchTopics('我觉得猫咪拍得挺自然。'), '我觉得猫咪拍得挺自然。')
})

test('抖音搜索复用控制器，最多返回三个去重的作品链接', async () => {
  const answer = await runPlatformAction('searchDouyin', { query: '  大肥鱼  ' }, {
    withDouyin: async run => run({
      async execute(action, args) {
        assert.equal(action, 'douyin_search')
        assert.deepEqual(args, { query: '大肥鱼' })
        return { searchResults: [
          { id, title: ' 第一 条 ' }, { id, title: '重复', url: 'https://invalid' },
          { id: 'invalid' }, { id: '7600000000000000002' }, { id: '7600000000000000003' },
          { id: '7600000000000000004' },
        ] }
      },
    }),
  })
  assert.equal(answer.videos.length, 3)
  assert.deepEqual(answer.videos[0], { id, title: '第一 条', url: dyUrl })
})

test('观看抖音链接只交付已核对作品的实拍帧', async () => {
  const other = '7600000000000000002'
  const optionsFor = openedId => ({
    withDouyin: async run => run({
      execute: async (action, args) => {
        if (action === 'douyin_open_video') {
          assert.equal(args.url, dyUrl)
          return { video: { id: openedId } }
        }
        assert.equal(action, 'douyin_observe')
        return { frames: [
          { videoId: other, mimeType: 'image/jpeg', data: 'Zm9v' },
          { videoId: id, mimeType: 'image/jpeg', data: 'YmFy' },
        ] }
      },
    }),
  })
  const observed = await runPlatformAction('observeDouyinWork', { url: dyUrl }, optionsFor(id))
  assert.deepEqual(observed.frames, [{ mime: 'image/jpeg', data: 'YmFy' }])
  assert.equal((await runPlatformAction('observeDouyinWork', { url: dyUrl }, optionsFor(other))).code, 'douyin_wrong_video')
})

test('抖音作品卡发件复核收件账号与作品，并保留未知点击回执', async () => {
  const binding = { accountId: '123456', senderId: '654321', conversationId: '0:1:654321:123456' }
  const args = { ...binding, target: '主人', platform: 'douyin', operationId, card: true, url: dyUrl }
  const execute = async (outcome, identity = binding) => runPlatformAction('sendLink', args, {
    loadDm: async () => ({ readConversation: async () => ({ nativeIdentity: { ...identity, identityVerified: true } }) }),
    createInteractor: async () => ({
      controller: { close: async () => {} },
      async shareVideo(input, { verify }) {
        assert.equal(input.expectedUserId, binding.senderId)
        assert.equal(input.videoUrl, dyUrl)
        assert.equal(await verify(), true)
        return outcome
      },
    }),
  })
  assert.equal((await execute({ confirmed: true, videoId: id })).status, 'confirmed')
  assert.equal((await execute({ deliveryUncertain: true })).status, 'uncertain')
  assert.equal((await execute({ confirmed: true, videoId: '7600000000000000002' })).status, 'uncertain')
  assert.equal((await execute({ confirmed: true, videoId: id }, { ...binding, accountId: '00000' })).status, 'not_sent')
})

test('连接探活按平台给出真实在线、离线和未知状态', async () => {
  const result = await runPlatformAction('platformStatus', { platforms: ['wechat', 'douyin', 'qq'] }, {
    locateDsh: async () => 'http://127.0.0.1:12345',
    readDouyinStatus: async () => ({ browser: { login: 'logged-in' }, worker: { running: true } }),
    fetchImpl: async url => String(url).includes('wechat')
      ? Response.json({ 桥接: { 运行中: false } }) : new Response(null, { status: 503 }),
  });
  assert.deepEqual(result.platforms, { wechat: 'offline', douyin: 'online', qq: 'unknown' });
})

test('搜索表情只取已定位的抖音图文图片，并拒绝任意域名和非图文件', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2cAAAAASUVORK5CYII=', 'base64');
  const fetched = [];
  const options = {
    withDouyin: run => run({
      execute: async (action, params) => {
        assert.equal(action, 'douyin_search');
        assert.equal(params.query, '猫咪表情包');
        return {};
      },
      withPage: work => work({
        goto: async url => assert.equal(url, 'https://www.douyin.com/note/' + id),
        evaluate: async (_reader, workId) => workId
          ? ['https://other.invalid/a', 'https://example.douyinpic.com/not-image', 'https://example.douyinpic.com/image']
          : ['wrong-id', id],
      }),
    }),
    fetchImpl: async (url, params) => {
      assert.equal(params.redirect, 'error');
      fetched.push(url);
      return url.endsWith('/image') ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('not an image');
    },
  };
  const result = await runPlatformAction('searchDouyinSticker', { query: '猫咪表情包' }, options);
  assert.equal(result.workId, id);
  assert.deepEqual(result.bytes, png);
  assert.equal(fetched.length, 2);
  const unavailable = await runPlatformAction('searchDouyinSticker', { query: '猫咪表情包' }, {
    ...options, fetchImpl: async () => new Response('not an image'),
  });
  assert.equal(unavailable.code, 'douyin_no_sticker_image');
  assert.ok(unavailable.hint);
})

test('抖音读评只采集核验过的视频和公开评论文本', async () => {
  const correct = { video: { id, title: '测试作品' }, url: dyUrl }
  const wrong = { video: { id: '7600000000000000002' }, url: dyUrl }
  const readPageState = () => {}
  const readCommentDom = () => {}
  const readCommentBox = () => {}
  async function inspect(state) {
    return runPlatformAction('readDouyinComments', { url: dyUrl + '?ignored=1' }, {
      importReaders: async () => ({ readPageState, readCommentDom, readCommentBox }),
      withDouyin: async run => run({
        execute: async (_action, { url }) => {
          assert.equal(url, dyUrl)
          return correct
        },
        withPage: async callback => callback({
          async evaluate(reader, expected) {
            if (reader === readPageState) return state
            if (reader === readCommentBox) return { panelOpen: true }
            assert.equal(expected, id)
            return { rows: [{ videoId: id, text: '公开评论', user: '不采集' },
              { videoId: wrong.video.id, text: '另一作品' },
              { videoId: id, text: '审核中', pending: true }] }
          },
        }),
      }),
    })
  }
  assert.deepEqual((await inspect(correct)).comments, [{ text: '公开评论' }])
  assert.equal((await inspect(wrong)).code, 'douyin_wrong_video')
})

test('B 站公开评论按原作品 BV 查 aid，不包含账号或昵称', async () => {
  const bvid = 'BV1xx411c7mD'
  const seen = []
  const result = await runPlatformAction('readBiliComments', { url: bvid }, {
    fetchImpl: async url => {
      seen.push(String(url))
      if (String(url).includes('/view?')) return Response.json({ code: 0, data: { bvid, title: '测试作品', aid: 181525 } })
      return Response.json({ code: 0, data: { replies: [{ rpid: 1, member: { mid: 100, uname: '公开作者' }, content: { message: '评论正文' } }] } })
    },
  })
  assert.match(seen[0], /bvid=BV1xx411c7mD$/)
  assert.match(seen[1], /oid=181525/)
  assert.deepEqual(result.comments, [{ text: '评论正文' }])
})

test('短链只接已核对的抖音跳转，接收端使用 QQ 私聊号', async () => {
  const seen = []
  const res = await runPlatformAction('sendLink', {
    platform: 'qq', url: 'https://v.douyin.com/canonical/', note: '看看这条',
    target: 'u:123456', conversationId: '123456', operationId,
  }, {
    fetchImpl: async (url, options) => {
      seen.push(String(url))
      if (String(url).startsWith('https://v.douyin.com')) {
        assert.equal(options.redirect, 'manual')
        return new Response(null, { status: 302, headers: { location: dyUrl + '?tracking=foo' } })
      }
      assert.deepEqual(JSON.parse(options.body), { platform: 'qq', target: 'u:123456', text: '看看这条 ' + dyUrl })
      return Response.json({ ok: true, detail: { data: { message_id: 1 } } })
    },
  })
  assert.equal(res.status, 'confirmed')
  assert.deepEqual(seen, ['https://v.douyin.com/canonical/', 'http://127.0.0.1:3199/send'])

  const bad = await runPlatformAction('sendLink', {
    platform: 'qq', url: 'https://v.douyin.com/other/', target: 'u:123456', conversationId: '123456', operationId,
  }, {
    fetchImpl: async url => {
      assert.equal(url, 'https://v.douyin.com/other/')
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } })
    },
  })
  assert.equal(bad.code, 'douyin_link')
  assert.ok(bad.hint)
})

test('抖音跨端发送将稳定账号、私聊和对方 ID 交给临发核验', async () => {
  const args = { platform: 'douyin', target: '测试',
    accountId: '123456', conversationId: '0:1:123456:789012', senderId: '789012',
    operationId, origin: true, text: '结果出来了。',
  }
  const accepted = await runPlatformAction('sendLink', args, {
    loadDm: async () => ({
      async sendMessage(target, text, options) {
        assert.equal(target, '测试')
        assert.equal(text, '结果出来了。')
        assert.deepEqual(options.requiredIdentity, {
          accountId: args.accountId, conversationId: args.conversationId, senderId: args.senderId,
        })
        await options.beforeDispatch()
        return { ok: true }
      },
    }),
  })
  assert.equal(accepted.status, 'confirmed')
  const denied = await runPlatformAction('sendLink', { ...args, origin: false })
  assert.equal(denied.status, 'not_sent')
})

test('抖音图库图发送要求原私聊、临发许可与出站回读，缺文件时不连接浏览器', async () => {
  const image = path.resolve('no-live-test.png');
  const source = { platform: 'douyin', target: '测试', accountId: '123456',
    conversationId: '0:1:123456:789012', senderId: '789012', operationId, image };
  let calls = 0;
  const loadDm = async () => ({ async sendImage(name, file, options) {
    calls += 1;
    assert.equal(name, source.target);
    assert.equal(file, image);
    assert.deepEqual(options.requiredIdentity, {
      accountId: source.accountId, conversationId: source.conversationId, senderId: source.senderId,
    });
    await options.beforeDispatch();
    return { ok: true };
  } });
  assert.equal((await runPlatformAction('sendImage', source, { loadDm })).status, 'not_sent');
  assert.equal(calls, 0);
  const options = { loadDm, validateMediaFile: () => image };
  assert.equal((await runPlatformAction('sendImage', { ...source, beforeDispatch: () => false }, options)).status, 'not_sent');
  assert.equal((await runPlatformAction('sendImage', { ...source, beforeDispatch: () => true }, options)).status, 'confirmed');
});

test('微信图片或语音请求沿用同一凭据、接收身份和回执接口', async () => {
  const source = { platform: 'wechat', accountId: 'wxid_bot', conversationId: 'wxid_owner', operationId };
  for (const [action, kind, file] of [
    ['sendImage', 'image', 'D:/fixture/image.png'], ['sendVoice', 'voice', 'D:/fixture/audio.wav'],
  ]) {
    const reply = await runPlatformAction(action, { ...source, [kind]: file }, {
      validateMediaFile: () => file,
      readConfig: () => ({ channels: { wechat: { token: 's'.repeat(64) } } }),
      locateDsh: async () => 'http://127.0.0.1:1234',
      fetchImpl: async (url, request) => {
        assert.match(String(url), /\/dsh-wechat-bridge\/cross-link$/);
        assert.equal(request.headers['x-surfcore-fish-token'], 's'.repeat(64));
        assert.deepEqual(JSON.parse(request.body), {
          accountId: source.accountId, conversationId: source.conversationId, operationId, [kind]: file,
        });
        return Response.json({ ok: true, status: 'confirmed', kind });
      },
    });
    assert.equal(reply.status, 'confirmed');
  }
});

test('微信跨端发送通过主人绑定验证，并在重启后保留唯一回执', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-wechat-link-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ledger = path.join(root, 'receipts.jsonl')
  const received = []
  const outbox = () => createWechatLinkOutbox({ ledger, queue: item => received.push(item) })
  const config = {
    active: true, binding: { accountId: 'wxid_fish', conversationId: 'wxid_owner', senderId: 'wxid_owner' },
    ownerIds: ['wxid_owner'], displayName: '测试用户', queueSize: 0,
  }
  const input = { operationId, accountId: 'wxid_fish', conversationId: 'wxid_owner', url: dyUrl, note: '看看' }
  assert.equal(matchesWechatLinkToken({ 'x-surfcore-fish-token': 'a'.repeat(32) }, 'a'.repeat(32)), true)
  assert.equal(matchesWechatLinkToken({ 'x-surfcore-fish-token': 'a'.repeat(31) }, 'a'.repeat(32)), false)
  assert.equal(outbox().request({ ...input, conversationId: 'wxid_other' }, config).code, 'wechat_owner')
  const original = outbox()
  assert.equal(original.request(input, config).status, 'pending')
  assert.equal(outbox().request(input, config).status, 'pending')
  assert.equal(received.length, 1)
  assert.deepEqual([received[0].chatId, received[0].text, received[0].crossLink], ['wxid_owner', '看看 ' + dyUrl, true])
  original.ack(operationId, true)
  assert.equal(outbox().request({ ...input, checkOnly: true }, config).status, 'confirmed')
})

test('共享经历只读公开观看日记和已确认评论，B 站浅略条目不会当成看过', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-experience-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const diary = path.join(root, 'diary.md')
  const memoryDir = path.join(root, 'memory')
  const bili = path.join(root, 'bili')
  fs.mkdirSync(memoryDir)
  fs.mkdirSync(bili)
  fs.writeFileSync(diary, `## 2026-12-03 13:00 · 抖音

- 看过：甲 ｜ ${id} ｜ 0:35 ｜ 看完 ｜ 停

## 2026-12-03 13:01 · 抖音

不应进入共享记录的正文

- 看过：乙 ｜ 7600000000000000002 ｜ 0:30 ｜ 看完 ｜ 停
`)
  const completedAt = '2026-12-03T05:02:00Z'
  fs.writeFileSync(path.join(root, 'comments-ledger.json'), JSON.stringify({ operations: [
    { status: 'confirmed', completedAt, videoId: id, commentId: '1234', text: '评论过的内容' },
    { status: 'uncertain', completedAt, videoId: id, commentId: '1235', text: '回执未知' },
  ] }))
  fs.writeFileSync(path.join(bili, 'watch-history.jsonl'), [
    { at: completedAt, bvid: 'BV1xx411c7mD', title: '看过的 B 站', mode: 'full' },
    { at: completedAt, bvid: 'BV1xx411c7mD', title: '只有标题记录', mode: 'meta' },
  ].map(row => JSON.stringify(row)).join('\n'))
  const result = await runPlatformAction('readExperiences', { memoryDir, biliStateDir: bili }, {
    douyinDiary: diary, douyinStateDir: root,
  })
  assert.ok(result.ok)
  assert.deepEqual(result.experiences.map(row => row.text), [
    '我在抖音发过一条公开评论，正文是「评论过的内容」',
    '我在 B 站看了《看过的 B 站》',
    '我在抖音浏览了《甲》',
  ])
})

test('自主浏览状态只读现有时间窗，关闭调度时不会连接 DSH', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-watch-status-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'video-policy.json'), JSON.stringify({ windows: ['21:00-22:00'], sessionMinutes: 10 }))
  fs.writeFileSync(path.join(root, 'comments-policy.json'), '{"enabled":true}')
  const options = {
    douyinStateDir: root, now: () => Date.parse('2026-12-03T10:00:00Z'),
    readConfig: () => ({ enabled: true, actions: { douyinWatch: { enabled: false } } }),
    locateDsh: () => assert.fail('关闭时不调用启动接口'),
  }
  const current = await runPlatformAction('watchStatus', {}, options)
  assert.deepEqual(current, {
    ok: true, allowed: false, commentsEnabled: true, running: false, status: 'stopped',
    timeZone: 'Asia/Shanghai', windows: ['21:00-22:00'], sessionMinutes: 10, lastError: '',
  })
  assert.equal((await runPlatformAction('startScheduledWatch', {}, options)).code, 'douyin_watch_disabled')
})

test('定时浏览接口复用本机设置令牌，并且调用独立于手动浏览的回调', async () => {
  let started = 0
  const route = createNativeSettingsRoute({
    getController: async () => ({ limits: () => ({ state: () => ({}) }) }),
    modelSettings: { state: () => ({}) },
    startWatch: () => assert.fail('定时接口不能启动手动浏览和它的私信轮询'),
    startScheduledWatch: () => ({ running: ++started === 1 }),
  })
  async function call(method, pathname, remoteAddress, token) {
    const req = {
      method, url: '/api/douyin-browser' + pathname, socket: { remoteAddress },
      headers: { host: '127.0.0.1:3080', 'content-type': 'application/json', 'x-douyin-settings-token': token },
      async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
    }
    let status
    let value
    await route.handler(req, {
      writeHead: actual => { status = actual },
      end: body => { value = JSON.parse(body) },
    })
    return { status, value }
  }
  const { value } = await call('GET', '/state', '127.0.0.1')
  assert.equal((await call('POST', '/watch/start-scheduled', '127.0.0.1', 'bad')).status, 403)
  assert.equal((await call('POST', '/watch/start-scheduled', '192.0.2.1', value.token)).status, 403)
  assert.equal((await call('POST', '/watch/start-scheduled', '127.0.0.1', value.token)).value.running, true)
  assert.equal(started, 1)
})
