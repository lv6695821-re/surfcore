import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import { fishPaths } from '../../../../src/fish-paths.js'

const { stickerRoot, voiceOutbox } = fishPaths()

const pendingTimeoutMs = 85_000
const operationIdPattern = /^[a-f0-9]{64}$/i
const wxid = /^wxid_[a-z0-9_-]+$/i
const videoLink = /^https:\/\/www\.douyin\.com\/video\/\d{10,30}$/
const mediaLimit = 8 * 1024 * 1024
const imageName = /^[a-z0-9_-]+\.(?:png|gif|jpe?g|webp|bmp)$/i
const voiceName = /^[a-f0-9]{64}\.wav$/i
const mediaFailures = new Map([
  ['wechat_media_file', ['微信发送前的媒体文件核验失败', '重新从大肥鱼图库取图或生成语音']],
  ['wechat_media_image', ['微信没有准备好这次图片草稿', '检查目标私聊的图片输入框后重试']],
  ['wechat_media_voice', ['微信原生录音没有进入发送步骤', '检查微信语音按钮和虚拟声卡后重试']],
])

function result(status, code, error, hint) {
  return { ok: status === 'confirmed', status, ...(code && { code, error, hint }) }
}

export function matchesWechatLinkToken(headers, token) {
  const provided = headers?.['x-surfcore-fish-token']
  if (typeof token !== 'string' || token.length < 32 || typeof provided !== 'string') return false
  const supplied = Buffer.from(provided)
  const expected = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

function mediaFile(file, root, name) {
  if (typeof file !== 'string' || !isAbsolute(file) || !name.test(basename(file)) ||
      dirname(resolve(file)) !== resolve(root)) return null
  try {
    if (lstatSync(file).isSymbolicLink()) return null
    const realRoot = realpathSync(root)
    const realFile = realpathSync(file)
    if (dirname(realFile) !== realRoot || basename(realFile) !== basename(file)) return null
    const stat = statSync(realFile)
    return stat.isFile() && stat.size > 0 && stat.size <= mediaLimit ? realFile : null
  } catch {
    return null
  }
}

export function createWechatLinkOutbox({ ledger, queue, now = Date.now,
  imageRoot = join(stickerRoot, 'files'), voiceRoot = voiceOutbox }) {
  const operations = new Map()
  let damaged = false
  try {
    for (const line of readFileSync(ledger, 'utf8').split('\n')) {
      if (!line) continue
      const row = JSON.parse(line)
      if (typeof row.id !== 'string' || typeof row.route !== 'string' ||
          !operationIdPattern.test(row.id) || !operationIdPattern.test(row.route) ||
          !['pending', 'confirmed', 'not_sent', 'uncertain'].includes(row.status) || !Number.isFinite(row.at)) {
        throw new Error('无效的微信跨端发送记录')
      }
      operations.set(row.id, row)
    }
  } catch (error) {
    damaged = error.code !== 'ENOENT'
  }

  function record(row) {
    mkdirSync(dirname(ledger), { recursive: true })
    appendFileSync(ledger, JSON.stringify(row) + '\n', { mode: 0o600, flush: true })
    operations.set(row.id, row)
  }

  function receipt(row) {
    if (row.status === 'confirmed') return { ...result('confirmed'), ...(row.kind && { kind: row.kind }) }
    if (row.status === 'not_sent' && mediaFailures.has(row.code)) return result('not_sent', row.code, ...mediaFailures.get(row.code))
    if (row.status === 'not_sent') return result('not_sent', 'wechat_not_sent', '微信临发前停止，消息未发送', '核对微信目标会话后重试')
    if (row.status === 'pending' && now() - row.at < pendingTimeoutMs) return result('pending', 'wechat_pending', '微信正在核对送达回执', '稍后查询发送状态')
    return result('uncertain', 'wechat_uncertain', '微信发送结果尚未确认', '查看目标微信私聊的出站消息')
  }

  return {
    request(input, { active, binding, ownerIds, displayName, queueSize }) {
      if (damaged) return result('uncertain', 'wechat_ledger', '微信跨端回执文件无法读取', '先核对本机发送记录')
      const { operationId, accountId, conversationId, url, image, voice, checkOnly } = input ?? {}
      if (![operationId, accountId, conversationId].every(value => typeof value === 'string') ||
          !operationIdPattern.test(operationId) || !wxid.test(accountId) || !wxid.test(conversationId)) {
        return result('not_sent', 'wechat_route', '微信私聊的稳定账号或会话 ID 无效', '检查微信主人绑定')
      }
      if (binding?.accountId !== accountId || binding.conversationId !== conversationId ||
          binding.senderId !== conversationId || !ownerIds.includes(conversationId)) {
        return result('not_sent', 'wechat_owner', '目的地未绑定为主人微信私聊', '检查微信主人绑定')
      }
      const route = createHash('sha256').update(JSON.stringify([accountId, conversationId])).digest('hex')
      const saved = operations.get(operationId)
      if (saved) return saved.route === route ? receipt(saved) : result('uncertain', 'wechat_scope', '发送记录属于另一会话', '核对原发送记录')
      if (checkOnly === true) return result('not_sent', 'wechat_missing', '微信未登记这次发送', '核对原请求后再试')
      if (!active || queueSize >= 49) {
        return result('not_sent', 'wechat_busy', '微信未处于可发送状态', '查看微信桥正式模式和待发队列')
      }
      const note = typeof input.note === 'string' ? input.note.trim() : ''
      const kind = image != null ? 'image' : voice != null ? 'voice' : ''
      let media
      if (kind) {
        if ((image != null && voice != null) || url || note || input.origin === true) {
          return result('not_sent', 'wechat_media', '一次微信媒体动作只接收一张图片或一条语音', '将文字和媒体分开发送')
        }
        const file = kind === 'image' ? mediaFile(image, imageRoot, imageName) : mediaFile(voice, voiceRoot, voiceName)
        if (!file) return result('not_sent', 'wechat_media_file', '微信找不到这次动作的受限媒体文件', '重新从大肥鱼图库取图或生成语音')
        media = { kind, file }
      }
      const originReport = input.origin === true && url === '' && note.length > 0
      if (!media && ((!originReport && !videoLink.test(url)) || note.length > (originReport ? 600 : 100) ||
          /[\r\n\u0000-\u001f]|https?:\/\//i.test(note))) {
        return result('not_sent', 'wechat_link', '作品链接或配文格式无效', '用一条抖音作品链接重试')
      }
      const at = now()
      record({ id: operationId, route, at, status: 'pending', ...(kind && { kind }) })
      queue({ id: operationId, chat: displayName, chatId: conversationId, accountId,
        text: [note, url].filter(Boolean).join(' '), images: [], at, surfcore: true, crossLink: true, ...(media && { media }) })
      return receipt(operations.get(operationId))
    },
    ack(id, confirmed, notSent = false, code) {
      const row = operations.get(id)
      if (row?.status === 'pending') record({ ...row, status: confirmed ? 'confirmed' : notSent ? 'not_sent' : 'uncertain',
        ...(row.kind && notSent && mediaFailures.has(code) && { code }) })
    },
  }
}
