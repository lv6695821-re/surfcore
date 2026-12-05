import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createWechatRelay, ownerAction, wechatReplyInput } from './lib/fish-reply.mjs'
import { createFishClient } from './lib/surfcore-fish-client.mjs'

const incoming = {
  accountId: 'wxid_example_bot', chatId: 'wxid_example_owner', senderId: 'wxid_example_owner',
  messageId: 'source-1', recent: [{ isSelf: true, text: '在呢' }],
}
const options = { chat: '主人', group: false, sender: '主人', text: '肥鱼你来啦', media: [], authenticated: true }
const input = wechatReplyInput(incoming, options)
const submitOptions = {
  mode: 'active', chat: '主人', chatId: incoming.chatId, accountId: incoming.accountId,
  enabled: () => true, dryRun: false, voice: false, lastOutgoing: [],
}

function stub() {
  const drafts = []
  const queued = []
  const logs = []
  const receipts = []
  const fish = {
    status: () => ({ mode: 'active' }),
    canDispatch: async () => ({ allowed: true }),
    draft: async (turn) => {
      drafts.push(turn)
      return { action: 'reply', text: turn.variant ? '我在呀' : '[自动回复] 在呢' }
    },
    receipt: async (...args) => receipts.push(args),
  }
  return { fish, drafts, queued, logs, receipts, queue: (item) => queued.push(item), log: (entry) => logs.push(entry) }
}

test('微信主人识别依赖桥认证和同一私聊的稳定标识', () => {
  assert.equal(input.identityVerified, true)
  assert.equal(input.conversationId, incoming.chatId)
  assert.equal(wechatReplyInput(incoming, { ...options, authenticated: false }).identityVerified, false)
  const other = wechatReplyInput({ ...incoming, senderId: 'wxid_same_name' }, options)
  assert.equal(other.identityVerified, false)
  assert.equal(other.senderId, 'name:主人')
  assert.equal(ownerAction('帮我发张图片'), true)
  assert.equal(ownerAction('把这图存表情包'), true)
  for (const placeholder of ['（发来一个表情包）', '（发来一张图片）', '（发来一段视频）', '（发来一条语音）']) {
    assert.equal(ownerAction(placeholder), false)
  }
  assert.equal(ownerAction('记住我喜欢喝乌龙茶'), false)
})

test('微信影子草稿和试运行不发消息或写确认', async () => {
  const f = stub()
  const relay = createWechatRelay(f)
  await relay.submit(input, { ...submitOptions, mode: 'shadow' })
  await setImmediate()
  assert.equal(relay.status().lastAction, 'shadow')
  assert.equal(f.queued.length, 0)
  await relay.submit(input, { ...submitOptions, dryRun: true })
  await setImmediate()
  assert.equal(relay.status().lastAction, 'dry-run')
  assert.equal(f.queued.length, 0)
  assert.equal(f.receipts.length, 0)
})

test('微信同一来源重拉或重启仅排一次，未知回执不会写记忆', async () => {
  const root = mkdtempSync(join(tmpdir(), 'surfcore-wechat-test-'))
  try {
    const f = stub()
    const settings = { ...f, ledger: join(root, 'sources') }
    const relay = createWechatRelay(settings)
    await Promise.all([relay.submit(input, submitOptions), relay.submit(input, submitOptions)])
    await setImmediate()
    assert.equal(f.queued.length, 1)
    assert.equal(f.queued[0].text, '在呢')
    assert.equal(f.queued[0].chatId, incoming.chatId)
    assert.equal(f.queued[0].replySource, incoming.messageId)
    await relay.ack(f.queued[0].id, false, '等待微信回读')
    assert.equal(relay.status().lastAction, 'delivery-uncertain')
    assert.equal(f.receipts.length, 0)
    const restarted = createWechatRelay(settings)
    await restarted.submit(input, submitOptions)
    await setImmediate()
    assert.equal(f.queued.length, 1)
  } finally {
    rmSync(join(root, 'sources'), { force: true })
    rmdirSync(root)
  }
})

test('微信较新的入站使旧草稿作废，保持明确状态并跳过回执写入', async () => {
  const f = stub()
  const relay = createWechatRelay(f)
  await relay.submit(input, submitOptions)
  await setImmediate()
  await relay.ack(f.queued[0].id, false, '微信已有更新的消息', undefined, true)
  assert.equal(relay.status().lastAction, 'superseded')
  assert.ok(!relay.status().lastError)
  assert.equal(f.receipts.length, 0)
})

test('微信确认回执只写一次，重复草稿经同一路线改写', async () => {
  const f = stub()
  const relay = createWechatRelay(f)
  await relay.submit(input, { ...submitOptions, lastOutgoing: ['在呢'] })
  await setImmediate()
  assert.equal(f.drafts.length, 2)
  assert.equal(f.drafts[1].variant, 'rewrite')
  const [queued] = f.queued
  assert.equal(queued.text, '我在呀')
  await relay.ack(queued.id, true, '', '我在呀')
  await relay.ack(queued.id, true, '', '我在呀')
  assert.equal(f.receipts.length, 1)
  assert.equal(relay.status().lastAction, 'sent')
})

test('微信临发被 SurfCore 判过期时不会写回执', async () => {
  const f = stub()
  f.fish.canDispatch = async (turn, options) => {
    assert.equal(turn.messageId, incoming.messageId)
    assert.equal(options.mode, 'active')
    return { ok: true, allowed: false }
  }
  const relay = createWechatRelay(f)
  await relay.submit(input, submitOptions)
  await setImmediate()
  const [queued] = f.queued
  assert.equal(await relay.canDispatch(queued.id), false)
  assert.equal(relay.status().lastAction, 'superseded')
  assert.equal(relay.status().pending, 0)
  await relay.ack(queued.id, true)
  assert.equal(f.receipts.length, 0)
})

test('微信临发检查提交身份和抢占标志并兼容没有该接口的旧版', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-wechat-dispatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configFile = join(dir, 'fish-replies.json')
  writeFileSync(configFile, JSON.stringify({ channels: { wechat: { mode: 'active', token: 'test-only-'.repeat(5) } } }))
  const request = []
  const client = createFishClient('wechat', { configFile, fetchImpl: async (url, options) => {
    request.push({ url, body: JSON.parse(options.body) })
    return new Response('missing route', { status: 404 })
  } })
  assert.deepEqual(await client.canDispatch(input), { ok: true, allowed: true })
  assert.equal(request[0].url, 'http://127.0.0.1:3100/api/fish/can-dispatch')
  assert.deepEqual(request[0].body, {
    accountId: input.accountId, conversationId: input.conversationId, conversationKind: input.conversationKind,
    messageId: input.messageId, senderId: input.senderId, identityVerified: true, claim: true, channel: 'wechat', mode: 'active',
  })
})
