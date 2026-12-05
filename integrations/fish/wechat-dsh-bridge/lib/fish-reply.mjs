import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'

const stableAccount = /^wxid_[a-z0-9_-]+$/i
const cleanReply = (value) => String(value ?? '').replace(/^\s*\[自动回复\]\s*/, '').trim()

export function ownerAction(text) {
  if (/^（发来(?:一张图片|一个表情包|一段视频|一条语音)）$/u.test(text.trim())) return false
  return /(?:帮我|替我|给我|去|把|转发|发送|分享|打开|搜|刷|看看|发)(?:[^。！？\n]{0,35})(?:图|表情|照片|视频|链接|文件|语音|消息|私信|抖音|B站|微信|QQ)|(?:图片|照片|视频|文件|表情|链接|消息)(?:[^。！？\n]{0,16})(?:发给|传给|转给|分享到|转发)/i.test(text)
}

export function wechatReplyInput(incoming, { group, chat, sender, text, media, authenticated }) {
  const { accountId, chatId, senderId, messageId } = incoming
  const stableChat = group ? /^\d+@chatroom$/i : stableAccount
  const stableRoute = authenticated && stableAccount.test(accountId) && stableChat.test(chatId)
  const identityVerified = Boolean(stableRoute && stableAccount.test(senderId) && (group || chatId === senderId))
  return {
    identityVerified,
    accountId: stableRoute ? accountId : 'name:wechat',
    conversationId: stableRoute ? chatId : `name:${chat}`,
    conversationKind: group ? 'group' : 'private',
    messageId,
    triggerText: typeof incoming.messageText === 'string' ? incoming.messageText : text,
    senderId: identityVerified ? senderId : `name:${sender || '微信联系人'}`,
    senderName: sender || '微信联系人',
    text,
    addressed: !group || incoming.atMe === true,
    recent: Array.isArray(incoming.recent) ? incoming.recent.slice(-14) : [],
    media,
  }
}

export function createWechatRelay({ fish, ledger, queue, log }) {
  const claimed = new Set()
  const pending = new Map()
  const tails = new Map()
  const status = { lastAction: null, lastError: null }
  if (ledger) {
    try {
      for (const line of readFileSync(ledger, 'utf8').split('\n')) {
        if (/^[0-9a-f]{64}$/.test(line)) claimed.add(line)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  function failed(error) {
    status.lastError = error.message || String(error)
    status.lastAction = 'error'
    log(`SurfCore 微信回复失败：${status.lastError}`)
  }

  return {
    status: () => {
      const upstream = fish.status()
      return { ...upstream, ...status, lastError: status.lastError || upstream.lastError, pending: pending.size }
    },
    async canDispatch(id) {
      const turn = pending.get(id)
      if (!turn) return false
      try {
        const decision = await fish.canDispatch(turn.input, { mode: turn.mode })
        if (decision.allowed === true) return true
        await this.ack(id, false, undefined, undefined, true)
      } catch (error) {
        pending.delete(id)
        failed(error)
      }
      return false
    },
    async submit(input, { mode, chat, chatId, accountId, dryRun, enabled, voice, lastOutgoing, preflight }) {
      const scope = JSON.stringify([input.accountId, input.conversationKind, input.conversationId])
      const key = createHash('sha256').update(JSON.stringify([scope, input.messageId])).digest('hex')
      if (mode === 'shadow') {
        void fish.draft(input, { mode }).then(({ action, text }) => {
          status.lastAction = 'shadow'
          status.lastError = null
          log(`SurfCore 微信影子回复（${chat}）${action === 'reply' ? `：${text}` : '：静默'}`)
        }).catch(failed)
        return
      }
      if (claimed.has(key)) return
      // 先认领源消息，桥超时或重启时同一条自动回复不会重发。
      if (ledger) {
        mkdirSync(dirname(ledger), { recursive: true })
        appendFileSync(ledger, `${key}\n`, { flush: true })
      }
      claimed.add(key)
      const tail = (tails.get(scope) || Promise.resolve()).then(async () => {
        let result = preflight ?? await fish.draft(input, { mode })
        if (!result.background && !result.fixed && result.action === 'reply' && lastOutgoing.includes(cleanReply(result.text))) {
          result = await fish.draft({ ...input, variant: 'rewrite', avoid: cleanReply(result.text) }, { mode })
        }
        status.lastError = null
        const text = result.action === 'reply'
          ? cleanReply(result.text)
          : ''
        if (!text || (!result.background && !result.fixed && lastOutgoing.includes(text))) {
          status.lastAction = 'silent'
          return
        }
        if (dryRun || !enabled()) {
          status.lastAction = 'dry-run'
          log(`SurfCore 微信试运行（${chat}）：${text}`)
          return
        }
        if (pending.size >= 50) throw new Error('微信发送队列已满')
        const at = Date.now()
        pending.set(key, { input, mode, text, at })
        const replySource = input.identityVerified && input.conversationKind === 'private' ? input.messageId : undefined
        queue({ id: key, text, chat, chatId, accountId, replySource, images: [], 语音: voice && text.length <= 80, at, surfcore: true })
        status.lastAction = 'queued'
      }).catch(failed).finally(() => {
        if (tails.get(scope) === tail) tails.delete(scope)
      })
      tails.set(scope, tail)
    },
    async ack(id, confirmed, detail, verifiedText, superseded = false) {
      const turn = pending.get(id)
      if (!turn) return
      pending.delete(id)
      if (superseded) {
        status.lastAction = 'superseded'
        status.lastError = null
        return
      }
      if (!confirmed) {
        status.lastAction = 'delivery-uncertain'
        status.lastError = detail || '微信发送结果待核对'
        return
      }
      status.lastAction = 'sent'
      status.lastError = null
      try {
        await fish.receipt(turn.input, verifiedText || turn.text, { mode: turn.mode })
      } catch (error) {
        failed(error)
      }
    },
    expire(now = Date.now()) {
      for (const [id, turn] of pending) {
        if (now - turn.at > 5 * 60 * 1000) void this.ack(id, false)
      }
    },
  }
}
