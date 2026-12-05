import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWechatLinkOutbox } from './lib/wechat-cross-link.mjs'

const binding = { accountId: 'wxid_bot', conversationId: 'wxid_owner', senderId: 'wxid_owner' }
const settings = { active: true, binding, ownerIds: [binding.senderId], displayName: '主人', queueSize: 0 }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fish-wechat-media-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const queued = []
  const config = {
    ledger: join(root, 'ledger.jsonl'), imageRoot: join(root, 'files'), voiceRoot: join(root, 'voices'),
    queue: item => queued.push(item),
  }
  mkdirSync(config.imageRoot)
  mkdirSync(config.voiceRoot)
  const image = join(config.imageRoot, 'fish_image.png')
  const voice = join(config.voiceRoot, 'e'.repeat(64) + '.wav')
  writeFileSync(image, 'image fixture')
  writeFileSync(voice, 'voice fixture')
  return { config, image, voice, queued, outbox: createWechatLinkOutbox(config) }
}

test('微信跨端媒体只接固定目录中的单一文件，并核验主人私聊', t => {
  const { config, image, voice, queued, outbox } = fixture(t)
  const input = { ...binding, operationId: '1'.repeat(64) }
  const outside = join(config.voiceRoot, 'outside.png')
  writeFileSync(outside, 'image fixture')
  for (const [payload, code] of [
    [{ image, voice }, 'wechat_media'],
    [{ image, note: '另发配文' }, 'wechat_media'],
    [{ image: outside }, 'wechat_media_file'],
    [{ voice: image }, 'wechat_media_file'],
    [{ image, conversationId: 'wxid_other' }, 'wechat_owner'],
  ]) {
    const result = outbox.request({ ...input, ...payload }, settings)
    assert.equal(result.code, code)
    assert.ok(result.hint)
  }
  assert.equal(queued.length, 0)
})

test('跨端微信媒体重试只排一次，未知结果持久化，正回执区分图片与原生语音', t => {
  const { config, image, voice, queued, outbox } = fixture(t)
  const picture = { ...binding, image, operationId: '1'.repeat(64) }
  const audio = { ...binding, voice, operationId: '2'.repeat(64) }
  const blockedAudio = { ...binding, voice, operationId: '4'.repeat(64) }
  assert.equal(outbox.request({ ...audio, checkOnly: true }, settings).code, 'wechat_missing')
  assert.equal(outbox.request(picture, settings).status, 'pending')
  assert.equal(outbox.request(picture, settings).status, 'pending')
  assert.equal(outbox.request(audio, settings).status, 'pending')
  assert.equal(queued.length, 2)
  assert.deepEqual(queued.map(item => item.media.kind), ['image', 'voice'])
  assert.ok(queued.every(item => item.crossLink && item.chatId === binding.conversationId))
  outbox.ack(picture.operationId, false)
  outbox.ack(audio.operationId, true)
  assert.equal(outbox.request(blockedAudio, settings).status, 'pending')
  outbox.ack(blockedAudio.operationId, false, true, 'wechat_media_voice')

  const restarted = createWechatLinkOutbox(config)
  assert.equal(restarted.request({ ...picture, checkOnly: true }, settings).status, 'uncertain')
  assert.deepEqual(restarted.request({ ...audio, checkOnly: true }, settings), { ok: true, status: 'confirmed', kind: 'voice' })
  const blockedResult = restarted.request({ ...blockedAudio, checkOnly: true }, settings)
  assert.equal(blockedResult.code, 'wechat_media_voice')
  assert.match(blockedResult.hint, /虚拟声卡/)
  assert.equal(restarted.request(picture, settings).status, 'uncertain')
  assert.equal(queued.length, 3)
})

test('现有微信链接和文字回执保持兼容', t => {
  const { outbox, queued } = fixture(t)
  const operationId = '3'.repeat(64)
  assert.equal(outbox.request({ ...binding, operationId, url: 'https://www.douyin.com/video/10000000000', note: '给你看看' }, settings).status, 'pending')
  assert.equal(queued[0].text, '给你看看 https://www.douyin.com/video/10000000000')
  assert.equal(queued[0].media, undefined)
  outbox.ack(operationId, true)
  assert.deepEqual(outbox.request({ ...binding, operationId, checkOnly: true }, settings), { ok: true, status: 'confirmed' })
})
