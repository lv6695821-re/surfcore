import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { discoverDshBaseUrl, isLoopbackBaseUrl } from '../../src/dsh-port.js'
import { fetchCommentSection } from '../../plugins/surfcore/tools/lib/fish-guard.mjs'
import { detectImageExt } from '../../src/sticker-web.js'
import { fishPaths } from '../../src/fish-paths.js'

const dyOrigin = 'https://www.douyin.com'
const douyinId = /^\d{10,30}$/
const biliId = /^BV[0-9A-Za-z]{10}$/
const operationIdPattern = /^[a-f0-9]{64}$/i
const wxid = /^wxid_[a-z0-9_-]+$/i
const { configFile: fishConfigFile, douyinAgent: douyinPlugin, douyinSocial, stickerRoot, voiceOutbox } = fishPaths()
const readTimeoutMs = 45_000
let scheduledLocalWatch

function failure(code, error, hint, status) {
  return { ok: false, code, error, hint, ...(status && { status }) }
}

function stop(code, error, hint) {
  throw Object.assign(new Error(error), { code, hint })
}

function clean(text, length) {
  return typeof text === 'string' ? text.replace(/[\u0000-\u0020\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/ +/g, ' ').trim().slice(0, length) : ''
}

function dyVideo(id, title) {
  return { id, title: clean(title, 140), url: `${dyOrigin}/video/${id}` }
}

function httpsURL(value) {
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port) return parsed
  } catch { /* invalid */ }
  return null
}

function videoId(url) {
  return url?.origin === dyOrigin ? /^\/video\/(\d{10,30})\/?$/.exec(url.pathname)?.[1] : undefined
}

function timedSignal(signal, timeout) {
  const deadline = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

async function resolveDouyinLink(value, fetchImpl, signal) {
  let url = httpsURL(value)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const id = videoId(url)
    if (id) return dyVideo(id)
    if (url?.origin !== 'https://v.douyin.com' || !/^\/[0-9A-Za-z]+\/?$/.test(url.pathname)) break
    const response = await fetchImpl(url.href, {
      method: 'GET', redirect: 'manual', signal: timedSignal(signal, 5000),
    })
    const next = response.headers.get('location')
    await response.body?.cancel()
    if (![301, 302, 303, 307, 308].includes(response.status) || !next) break
    url = httpsURL(new URL(next, url).href)
  }
  stop('douyin_link', '无法核对抖音作品链接', '请发可访问的抖音作品链接')
}

const importAt = (folder, file) => import(pathToFileURL(path.join(folder, file)).href)

async function withDouyin(fn) {
  const watch = scheduledLocalWatch
  if (watch?.state().worker?.owned) {
    // User actions take precedence over a round that SurfCore itself started.
    await watch.stop({ explicit: true })
  }
  const { BrowserController } = await importAt(douyinPlugin, 'core.mjs')
  const controller = new BrowserController({ source: 'dsh' })
  try {
    return await fn(controller)
  } finally {
    await controller.close().catch(() => {})
  }
}

function checkDouyinPage(state) {
  if (state?.loginRequired || state?.verificationRequired) {
    stop('douyin_login', '抖音专用浏览器要求登录或验证', '在专用浏览器完成平台提示后重试')
  }
  if (state?.privateChatVisible) stop('douyin_chat_busy', '抖音私信面板正在使用', '等这一轮收发结束后重试')
}

async function searchDouyin(args, browser, signal) {
  const query = clean(args.query, 100)
  if (!query) stop('douyin_query', '缺少抖音搜索词', '告诉大肥鱼想找什么')
  const state = await browser(controller => controller.execute('douyin_search', { query }, { signal }))
  checkDouyinPage(state)
  const videos = new Map()
  for (const item of state?.searchResults ?? []) {
    if (douyinId.test(item?.id) && item.id !== args.excludeId && !videos.has(item.id)) videos.set(item.id, dyVideo(item.id, item.title))
    if (videos.size === 3) break
  }
  return { ok: true, videos: [...videos.values()] }
}

export async function observeDouyinWork(args, { browser, fetchImpl, signal }) {
  const work = await resolveDouyinLink(args.url, fetchImpl, signal)
  return browser(async controller => {
    const opened = await controller.execute('douyin_open_video', { url: work.url }, { signal })
    checkDouyinPage(opened)
    if (opened?.video?.id !== work.id) return failure('douyin_wrong_video', '打开的作品与收到的链接不一致', '检查作品是否可访问')
    const observation = await controller.execute('douyin_observe', { seconds: 3, frames: 3 }, { signal })
    const frames = (observation?.frames ?? []).filter(frame => frame.videoId === work.id
      && /^image\/(?:jpeg|png|webp)$/.test(frame.mimeType) && typeof frame.data === 'string'
      && frame.data.length <= 2_700_000).slice(0, 3).map(frame => ({ mime: frame.mimeType, data: frame.data }))
    return frames.length ? { ok: true, frames, videoId: work.id }
      : failure('douyin_no_frames', '没有取得该作品的实际画面', '检查作品是否可访问')
  })
}

async function platformStatus(args, { fetchImpl, signal, locateDsh = discoverDshBaseUrl,
  readDouyinStatus = async () => (await importAt(douyinSocial, 'web-channel.mjs')).replyStatus(), qqConnected }) {
  const wanted = ['wechat', 'douyin', 'qq'].filter(platform => args.platforms?.includes(platform));
  const results = await Promise.all(wanted.map(async platform => {
    try {
      if (platform === 'douyin') {
        const result = await readDouyinStatus();
        if (result.browser?.login === 'login-required' || result.worker?.running === false) return [platform, 'offline'];
        return [platform, result.browser?.login === 'logged-in' && result.worker?.running ? 'online' : 'unknown'];
      }
      if (platform === 'qq' && typeof qqConnected === 'function') return [platform, qqConnected() ? 'online' : 'offline'];
      const dsh = platform === 'wechat' ? await locateDsh() : null;
      if (platform === 'wechat' && (!dsh || !isLoopbackBaseUrl(dsh))) return [platform, 'unknown'];
      const endpoint = platform === 'wechat' ? new URL('/dsh-wechat-bridge/state', dsh) : 'http://127.0.0.1:3199/health';
      const response = await fetchImpl(endpoint, { redirect: 'error', signal: timedSignal(signal, 10_000) });
      if (!response.ok) return [platform, 'unknown'];
      const body = await response.json();
      const online = platform === 'wechat' ? body.桥接?.运行中 : body.qq;
      return [platform, online === true ? 'online' : online === false ? 'offline' : 'unknown'];
    } catch { return [platform, 'unknown']; }
  }));
  return { ok: true, platforms: Object.fromEntries(results) };
}

function publicNoteLinks() {
  const urls = new Set();
  const privateArea = '[data-e2e="im-dialog"], [data-e2e="comment-list"]';
  for (const link of document.querySelectorAll('a[href]')) {
    if (link.closest(privateArea)) continue;
    const url = new URL(link.href, location.href);
    const match = /^\/note\/(\d{10,30})\/?$/.exec(url.pathname);
    if (url.origin === location.origin && match && link.getBoundingClientRect().width >= 10) urls.add(match[1]);
    if (urls.size >= 3) break;
  }
  for (const card of document.querySelectorAll('[id^="waterfall_item_"] .search-result-card')) {
    if (urls.size >= 3) break;
    if (card.closest(privateArea) || card.getBoundingClientRect().width < 10 || !/(?:^|\s)(?:图文|共?\s*\d+\s*张)(?:\s|$)/u.test(card.innerText)) continue;
    const id = /^waterfall_item_(\d{10,30})$/.exec(card.closest('[id^="waterfall_item_"]')?.id || '')?.[1];
    if (id) urls.add(id);
  }
  return [...urls];
}

function noteImageUrls(workId) {
  const canonical = document.querySelector('link[rel="canonical"]')?.href;
  const notePath = `/note/${workId}`;
  if (![location.pathname, canonical && new URL(canonical).pathname].includes(notePath)) return [];
  if (/扫码登录|拖动滑块|请完成下方验证/.test(document.querySelector('[role="dialog"]')?.innerText || '')) return [];
  const images = [];
  const gallery = '[data-e2e="note-detail"] .dySwiperSlide img, [data-e2e="note-detail"] [data-e2e="image-list"] img';
  for (const img of document.querySelectorAll(gallery)) {
    if (img.naturalWidth >= 200 && img.naturalHeight >= 150 && getComputedStyle(img).filter === 'none' && /^https:\/\//i.test(img.currentSrc)) {
      images.push({ url: img.currentSrc, area: img.naturalWidth * img.naturalHeight });
    }
  }
  return [...new Set(images.sort((a, b) => b.area - a.area).map(item => item.url))].slice(0, 3);
}

async function searchDouyinSticker(args, { browser, signal, fetchImpl }) {
  const query = clean(args.query, 100);
  if (!query) stop('douyin_query', '缺少抖音表情搜索词', '告诉大肥鱼想找什么表情');
  return browser(async controller => {
    let state;
    try { state = await controller.execute('douyin_search', { query }, { signal }); }
    catch (cause) {
      signal.throwIfAborted();
      const upstreamError = await controller.withPage(page => page.evaluate(() => /^50[234]\s/i.test(document.title)), { signal }).catch(() => false);
      if (upstreamError) return failure('douyin_search_upstream', '抖音搜索页返回网关错误', '等搜索页恢复后重新发起');
      throw cause;
    }
    checkDouyinPage(state);
    return controller.withPage(async page => {
      const ids = await page.evaluate(publicNoteLinks);
      for (const id of ids) {
        signal.throwIfAborted();
        if (!douyinId.test(id) || id === args.excludeId) continue;
        try {
          await page.goto(`${dyOrigin}/note/${id}`, { waitUntil: 'domcontentloaded', timeout: 12_000 });
          let urls = [];
          for (let attempt = 0; attempt < 14 && !urls.length; attempt++) {
            signal.throwIfAborted();
            urls = await page.evaluate(noteImageUrls, id);
            if (!urls.length) await delay(500, undefined, { signal });
          }
          for (const value of urls) {
            const url = httpsURL(value);
            if (!url || !/(?:^|\.)(?:douyinpic\.com|douyincdn\.com|byteimg\.com)$/i.test(url.hostname)) continue;
            const response = await fetchImpl(url.href, { redirect: 'error', signal: timedSignal(signal, 5000), headers: { referer: dyOrigin + '/' } });
            const max = 8 * 1024 * 1024;
            if (!response.ok || !/^image\//i.test(response.headers.get('content-type') || '') || !response.body || Number(response.headers.get('content-length')) > max) {
              await response.body?.cancel();
              continue;
            }
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            try {
              for (;;) {
                const { value: chunk, done } = await reader.read();
                if (done) break;
                size += chunk.length;
                if (size > max) break;
                chunks.push(chunk);
              }
            } finally { await reader.cancel(); }
            if (size > max) continue;
            const bytes = Buffer.concat(chunks);
            if (detectImageExt(bytes)) return { ok: true, workId: id, bytes };
          }
        } catch { signal.throwIfAborted(); }
      }
      return failure('douyin_no_sticker_image', '抖音搜索未返回可核对的图文原图', '换个表情关键词，或直接发要收藏的图片');
    }, { signal });
  });
}

async function readDouyinComments(args, browser, fetchImpl, signal, importReaders = async () => {
  const [core, dom, box] = await Promise.all([
    importAt(douyinPlugin, 'core.mjs'), importAt(douyinPlugin, 'comment-browser.mjs'),
    importAt(douyinPlugin, 'comment-box.mjs'),
  ])
  return { readPageState: core.readPageState, readCommentDom: dom.readCommentDom,
    readCommentBox: box.readCommentBox, entrySelector: box.COMMENT_ENTRY_SELECTOR }
}) {
  const expected = await resolveDouyinLink(args.url, fetchImpl, signal)
  const dom = await importReaders()
  return browser(async controller => {
    const opened = await controller.execute('douyin_open_video', { url: expected.url }, { signal })
    checkDouyinPage(opened)
    if (opened?.video?.id !== expected.id) stop('douyin_wrong_video', '未打开指定的抖音作品', '检查作品是否公开可访问')
    const comments = await controller.withPage(async page => {
      const verify = async () => {
        signal.throwIfAborted()
        const state = await page.evaluate(dom.readPageState)
        checkDouyinPage(state)
        if (videoId(httpsURL(state?.url)) !== expected.id || (state?.video?.id && state.video.id !== expected.id)) {
          stop('douyin_wrong_video', '抖音作品已切换', '等当前浏览操作结束后重试')
        }
      }
      await verify()
      const panel = await page.evaluate(dom.readCommentBox)
      if (!panel?.panelOpen) {
        const entry = page.locator(dom.entrySelector).filter({ visible: true })
        if (await entry.count() === 1) {
          await verify()
          await entry.click({ timeout: 2500 })
        } else {
          const inline = page.locator('[data-e2e="comment-list"] [data-e2e="comment-item"]')
          if (!await inline.count()) stop('douyin_comment_panel', '无法唯一识别评论入口', '打开该作品的评论区后重试')
          await verify()
          await inline.first().scrollIntoViewIfNeeded({ timeout: 3500 })
        }
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await verify()
        const snapshot = await page.evaluate(dom.readCommentDom, expected.id)
        let rows = (snapshot?.rows ?? []).filter(row => row.videoId === expected.id && !row.pending && !row.failed && clean(row.text, 250))
        if (!rows.length) rows = await page.evaluate(expectedId => {
          if (location.origin !== 'https://www.douyin.com' || location.pathname.replace(/\/$/, '') !== '/video/' + expectedId) return []
          const items = document.querySelectorAll('[data-e2e="comment-list"] [data-e2e="comment-item"]')
          return [...items].flatMap(row => {
            const bounds = row.getBoundingClientRect()
            const owner = row.closest('[data-aweme-id],[data-video-id]')
            const ownerId = owner?.getAttribute('data-aweme-id') || owner?.getAttribute('data-video-id')
            const body = row.querySelector('[data-e2e="comment-content"],.comment-item-content,.FduGc_lz')
            if (!body || row.closest('[data-e2e="im-dialog"]') || (ownerId && ownerId !== expectedId)
                || bounds.height < 1 || bounds.bottom <= 0 || bounds.top >= innerHeight
                || getComputedStyle(body).visibility !== 'visible' || getComputedStyle(body).display === 'none'
                || row.querySelector('[data-e2e="comment-pending"],[data-e2e="comment-failed"],[aria-busy="true"]')) return []
            const text = body.innerText?.trim()
            return text ? [{ text }] : []
          }).slice(0, 8)
        }, expected.id)
        if (rows.length) {
          await verify()
          return rows.slice(0, 8).map(row => ({ text: clean(row.text, 250) }))
        }
        await delay(400, undefined, { signal })
      }
      stop('douyin_no_comments', '当前没有读到可核对的抖音评论', '稍后打开这条作品的评论区重试')
    }, { signal })
    return { ok: true, video: dyVideo(expected.id, opened.video.title), comments }
  })
}

async function readBiliComments(args, fetchImpl, signal) {
  const url = httpsURL(args.url)
  const rawId = String(args.url ?? '').trim()
  const id = biliId.test(rawId) ? rawId : url?.origin === 'https://www.bilibili.com' && /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname)?.[1]
  if (!id) stop('bili_link', '缺少可核对的 B 站作品链接', '请发 B 站作品链接或 BV 号')
  const referer = `https://www.bilibili.com/video/${id}/`
  const request = (target, options) => fetchImpl(target, { ...options, signal })
  const response = await request(`https://api.bilibili.com/x/web-interface/view?bvid=${id}`, {
    headers: { referer, 'user-agent': 'Mozilla/5.0' }, redirect: 'error',
  })
  const meta = await response.json()
  const aid = String(meta?.data?.aid ?? '')
  if (!response.ok || meta.code !== 0 || meta.data?.bvid !== id || !/^\d+$/.test(aid)) {
    stop('bili_video', 'B 站未返回这条作品的信息', '检查作品是否公开可访问')
  }
  const { topLevel } = await fetchCommentSection({ oid: aid, bvid: id, pages: 1, sort: 2, fetchImpl: request })
  const comments = topLevel.map(row => ({ text: clean(row.message, 250) })).filter(row => row.text).slice(0, 8)
  return { ok: true, video: { id, title: clean(meta.data.title, 140), url: referer }, comments }
}

async function requestJson(fetchImpl, url, body, { signal, token, timeout = 8000 } = {}) {
  const response = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token && { 'x-surfcore-fish-token': token }) },
    body: JSON.stringify(body), redirect: 'error', signal: timedSignal(signal, timeout),
  })
  return response.json()
}

function readJson(filename, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')) ?? fallback }
  catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

const didNotSend = (platform, error, hint) => failure(`${platform}_not_sent`, error, hint, 'not_sent')
const uncertain = (platform) => failure(`${platform}_uncertain`, '平台送达结果待核对', '查看目标私聊里的出站消息', 'uncertain')

async function allowDispatch(callback) {
  if (callback && await callback() === false) stop('action_changed', '这条发送请求已失效', '从原私聊重新发起')
}

async function sendWechat(args, { fetchImpl, signal, locateDsh = discoverDshBaseUrl, readConfig = () => readJson(fishConfigFile) }) {
  if (!wxid.test(args.accountId) || !wxid.test(args.conversationId)) {
    return didNotSend('wechat', '微信目的地缺少稳定账号或会话 ID', '核对微信主人绑定')
  }
  const token = readConfig().channels?.wechat?.token
  const base = await locateDsh()
  if (!isLoopbackBaseUrl(base) || typeof token !== 'string' || token.length < 32) {
    return didNotSend('wechat', '微信桥缺少本机地址或凭据', '检查 DSH 与 SurfCore 回复配置')
  }
  const endpoint = new URL('/dsh-wechat-bridge/cross-link', base)
  const input = { operationId: args.operationId, accountId: args.accountId, conversationId: args.conversationId }
  const verify = () => requestJson(fetchImpl, endpoint, { ...input, checkOnly: true }, { signal, token })
  if (args.checkOnly === true) return verify().catch(() => uncertain('wechat'))
  await allowDispatch(args.beforeDispatch)
  let result
  try {
    result = await requestJson(fetchImpl, endpoint, {
      ...input, ...(args.image ? { image: args.image } : args.voice ? { voice: args.voice } : {
        url: args.url, note: args.note, origin: args.origin === true,
      }),
    }, { signal, token })
  } catch {
    result = await verify().catch(() => uncertain('wechat'))
    if (result.code === 'wechat_missing') return uncertain('wechat')
  }
  for (let attempt = 0; result?.status === 'pending' && attempt < 40; attempt += 1) {
    await delay(1500, undefined, { signal })
    result = await verify().catch(() => result)
  }
  if (result?.status === 'confirmed' && result.ok === true) return { ok: true, status: 'confirmed', receipt: args.operationId }
  if (result?.status === 'not_sent' && typeof result.code === 'string') return result
  return uncertain('wechat')
}

async function sendQQ(args, { fetchImpl, signal }) {
  const id = /^u:(\d{5,14})$/.exec(args.target ?? '')?.[1]
  if (!id || args.conversationId !== id) return didNotSend('qq', 'QQ 目的地不是已核对的个人会话', '检查 QQ 主人私聊绑定')
  if (args.checkOnly === true) return uncertain('qq')
  await allowDispatch(args.beforeDispatch)
  try {
    const text = [args.note, args.url].filter(Boolean).join(' ')
    const result = await requestJson(fetchImpl, 'http://127.0.0.1:3199/send', {
      platform: 'qq', target: `u:${id}`, text,
    }, { signal, timeout: 65_000 })
    const receipt = result.detail?.data?.message_id
    if (result.ok === true && receipt != null) return { ok: true, status: 'confirmed', receipt: String(receipt) }
  } catch { /* A response can be lost after dispatch. */ }
  return uncertain('qq')
}

async function sendDouyin(args, { signal, loadDm = () => importAt(douyinSocial, 'web-dm.mjs') }) {
  const name = clean(args.target, 100)
  const { accountId, conversationId, senderId } = args
  if (!name || !/^0:1:\d{5,30}:\d{5,30}$/.test(conversationId) || !/^\d{5,30}$/.test(accountId) || !/^\d{5,30}$/.test(senderId)) {
    return didNotSend('douyin', '当前抖音目的地还缺稳定账号或私聊标识', '核对抖音主人绑定')
  }
  if (args.checkOnly === true) return uncertain('douyin')
  const bridge = await loadDm()
  let dispatched = false
  try {
    const body = args.image || [args.note, args.url].filter(Boolean).join(' ')
    const transport = args.image ? bridge.sendImage : bridge.sendMessage
    const sent = await transport(name, body, {
      exact: true, conversationKind: 'private', requiredIdentity: { accountId, conversationId, senderId },
      verify: () => !signal.aborted,
      ...(args.image ? { beforePrepare: async () => {
        signal.throwIfAborted()
        await allowDispatch(args.beforeDispatch)
      } } : {}),
      beforeDispatch: async () => {
        signal.throwIfAborted()
        await allowDispatch(args.beforeDispatch)
        dispatched = true
      },
    })
    if (sent?.ok === true && dispatched) return { ok: true, status: 'confirmed', receipt: args.operationId }
    if (sent?.superseded === true) dispatched = false
  } catch { /* The bridge callback marks the point beyond which delivery can be uncertain. */ }
  return dispatched ? uncertain('douyin') : didNotSend('douyin', '抖音临发前复核未通过', '确认私聊身份和回复模式后重试')
}

async function sendDouyinCard(args, { signal,
  loadDm = () => importAt(douyinSocial, 'web-dm.mjs'),
  createInteractor = async () => {
    const { Interactor } = await importAt(douyinPlugin, 'interact-service.mjs')
    return new Interactor({ source: 'dsh' })
  },
}) {
  const name = clean(args.target, 100)
  const { accountId, conversationId, senderId } = args
  if (!name || !/^0:1:\d{5,30}:\d{5,30}$/.test(conversationId)
      || !/^\d{5,30}$/.test(accountId) || !/^\d{5,30}$/.test(senderId)) {
    return didNotSend('douyin', '当前抖音目的地还缺稳定账号或私聊标识', '核对抖音主人绑定')
  }
  if (args.checkOnly === true) return uncertain('douyin')
  const matches = (chat) => chat?.nativeIdentity?.identityVerified === true
    && ['accountId', 'conversationId', 'senderId'].every(key => chat.nativeIdentity[key] === args[key])
  const dm = await loadDm()
  const verifyTarget = async () => {
    signal.throwIfAborted()
    await allowDispatch(args.beforeDispatch)
    const chat = await dm.readConversation(name, { exact: true, conversationKind: 'private',
      requiredIdentity: { accountId, conversationId, senderId } })
    if (!matches(chat)) return null
    await allowDispatch(args.beforeDispatch)
    return chat
  }
  let mayHaveSent = false
  try {
    if (!await verifyTarget()) return didNotSend('douyin', '抖音私聊绑定已变化', '核对当前抖音账号')
    const interaction = await createInteractor()
    try {
      const result = await interaction.shareVideo({
        target: name, expectedUserId: senderId, videoUrl: args.url, dryRun: false, explicit: true,
      }, { signal, verify: async () => {
        mayHaveSent = Boolean(await verifyTarget())
        return mayHaveSent
      } })
      mayHaveSent = result?.confirmed === true || result?.deliveryUncertain === true
      if (result?.confirmed === true && result?.deliveryUncertain !== true && result.videoId === videoId(httpsURL(args.url))) {
        return { ok: true, status: 'confirmed', receipt: args.operationId }
      }
    } finally { await interaction.controller.close().catch(() => {}) }
  } catch {}
  return mayHaveSent ? uncertain('douyin') : didNotSend('douyin', '抖音没有确认作品卡发送', '检查分享白名单、额度和目标私聊')
}

function boundMediaFile(file, root, allowedName) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !allowedName.test(path.basename(file)) ||
      path.relative(path.resolve(root), path.dirname(path.resolve(file)))) return ''
  try {
    const resolved = fs.realpathSync(file)
    const stat = fs.statSync(resolved)
    return !path.relative(path.resolve(root), path.dirname(resolved)) && stat.isFile() && stat.size > 0 && stat.size <= 8 * 1024 * 1024
      ? resolved : ''
  } catch { return '' }
}

async function sendMedia(kind, args, options) {
  const platform = args.platform
  if (!operationIdPattern.test(args.operationId)) return didNotSend('fish', '缺少媒体发送操作标识', '从主人私聊重新发起')
  const image = kind === 'image'
  if (platform !== 'wechat' && !(platform === 'douyin' && image)) {
    return didNotSend('fish', '此入口未接入这类媒体发送', '由已绑定的平台原生发送入口重试')
  }
  const root = image ? path.join(stickerRoot, 'files') : voiceOutbox
  const safeFile = options.validateMediaFile ?? boundMediaFile
  const file = safeFile(args[kind], root, image ? /^[a-z0-9_-]+\.(?:png|gif|jpe?g|webp)$/i : /^[a-f0-9]{64}\.wav$/i)
  if (args.checkOnly !== true && !file) return didNotSend(platform, '媒体已不可用或路径不在共用库内', '重新选图或生成语音再试')
  const { accountId, conversationId, senderId, target, operationId, beforeDispatch, checkOnly } = args
  const dispatch = platform === 'wechat' ? sendWechat : sendDouyin
  return dispatch({ accountId, conversationId, senderId, target, operationId, beforeDispatch, checkOnly, [kind]: file }, options)
}

async function sendLink(args, options) {
  if (!operationIdPattern.test(args.operationId)) return didNotSend('fish', '缺少发送操作标识', '从主人私聊重新发起')
  const originReport = args.origin === true && !args.url
  const note = clean(args.note ?? args.text, originReport ? 600 : 100)
  if (/(?:https?:\/\/|file:\/\/|\\|[A-Za-z]:\/)/i.test(note)) return didNotSend('fish', '配文含非作品地址', '使用普通文本或单独指定作品链接')
  const checkOnly = args.checkOnly === true
  if (!checkOnly && !args.url && (!originReport || !note)) return didNotSend('fish', '跨平台发送需要指定抖音作品链接', '明确指定作品和目标平台')
  const url = checkOnly || originReport ? '' : (await resolveDouyinLink(args.url, options.fetchImpl, options.signal)).url
  const destinations = { wechat: sendWechat, qq: sendQQ, douyin: args.card === true && url ? sendDouyinCard : sendDouyin }
  if (!Object.hasOwn(destinations, args.platform)) return didNotSend('fish', '未提供受支持的聊天平台', '选择已绑定的主人私聊')
  const send = destinations[args.platform]
  return send({ ...args, url, note }, options)
}

async function commentDouyin(args, { browser, fetchImpl, signal }) {
  const video = await resolveDouyinLink(args.url, fetchImpl, signal)
  const text = clean(args.text, 200)
  if (!text || /https?:\/\/|[A-Za-z]:[\\/]|(?:^|\s)@/i.test(text)) {
    stop('douyin_comment_text', '评论内容格式无效', '请使用围绕作品的简短评论')
  }
  const { Interactor } = await importAt(douyinPlugin, 'interact-service.mjs')
  return browser(async controller => {
    if (args.dryRun === false) await allowDispatch(args.beforeDispatch)
    const interaction = new Interactor({ source: 'dsh', controller })
    const result = await interaction.comment({
      awemeId: video.id, text, dryRun: args.dryRun !== false, explicit: args.dryRun === false,
    }, { signal })
    if (result?.confirmed === true && result.videoId === video.id) {
      return { ok: true, status: 'confirmed', receipt: result.commentId, video }
    }
    if (args.dryRun !== false && result?.filled === true) return { ok: true, status: 'dry_run', video }
    return result?.deliveryUncertain === true ? uncertain('douyin') :
      didNotSend('douyin', '抖音没有确认发布评论', '检查评论开关、额度及作品状态')
  })
}

function tail(file, size = 128 * 1024) {
  let handle
  try { handle = fs.openSync(file, 'r') }
  catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
  try {
    const length = fs.fstatSync(handle).size
    const offset = Math.max(0, length - size)
    const buffer = Buffer.alloc(length - offset)
    const actual = fs.readSync(handle, buffer, 0, buffer.length, offset)
    const recent = buffer.subarray(0, actual).toString('utf8')
    return offset ? recent.slice(recent.indexOf('\n') + 1) : recent
  } finally { fs.closeSync(handle) }
}

const timestamp = value => typeof value === 'number' ? value : Date.parse(value)

export function normalizeWatchTopics(output) {
  if (typeof output !== 'string') return output
  let decision
  try { decision = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { return output }
  if (!decision || typeof decision !== 'object' || typeof decision.action !== 'string'
      || typeof decision.reason !== 'string' || typeof decision.reflection !== 'string') return output
  const topics = Array.isArray(decision.topics) ? decision.topics : []
  return JSON.stringify({ ...decision, topics: topics
    .filter(item => typeof item?.topic === 'string' && item.topic.trim() && item.topic.length <= 80
      && ['like', 'dislike', 'neutral'].includes(item.signal))
    .slice(0, 5).map(({ topic, signal }) => ({ topic, signal })) })
}

function readDouyinExperiences(diary, ledger) {
  const records = []
  const sections = tail(diary).split(/^## /m).slice(1)
  for (const section of sections) {
    const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d) · 抖音\r?\n\s*- 看过：([^\r\n]+)\s*$/u.exec(section)
    if (!match) continue
    const [, date, time, line] = match
    const [title, id, , progress, action] = line.split(' ｜ ')
    if (!douyinId.test(id) || (action !== '停' && progress !== '看完')) continue
    const at = timestamp(`${date}T${time}:00+08:00`)
    records.push({ platform: 'douyin', sourceId: `watch:${id}:${at}`, at,
      text: `我在抖音浏览了《${clean(title, 140)}》`, url: dyVideo(id).url })
  }
  for (const row of (readJson(ledger).operations ?? []).slice(-60)) {
    if (row.status !== 'confirmed' || !douyinId.test(row.videoId) || !/^\d+$/.test(row.commentId ?? '')) continue
    const text = clean(row.text, 160)
    if (text) records.push({ platform: 'douyin', sourceId: `comment:${row.commentId}`, at: timestamp(row.completedAt),
      text: `我在抖音发过一条公开评论，正文是「${text}」`, url: dyVideo(row.videoId).url })
  }
  return records
}

function readBiliExperiences(biliStateDir) {
  const file = path.join(biliStateDir, 'watch-history.jsonl')
  const records = []
  for (const line of tail(file).split('\n').slice(-90)) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!biliId.test(row?.bvid) || !['full', 'frames'].includes(row.mode) || row.unknownDate) continue
    const at = timestamp(row.at)
    records.push({ platform: 'bili', sourceId: `watch:${row.bvid}:${at}`, at,
      text: `我在 B 站看了《${clean(row.title, 140)}》`, url: `https://www.bilibili.com/video/${row.bvid}/` })
  }
  return records
}

async function readExperiences(args, options) {
  if (!path.isAbsolute(args.memoryDir ?? '')) stop('fish_experiences_dir', '角色记忆路径缺失', '检查 SurfCore 当前角色')
  const biliStateDir = args.biliStateDir ?? path.resolve(args.memoryDir, '..', 'bili')
  if (!path.isAbsolute(biliStateDir)) stop('fish_bili_dir', '角色的 B 站状态路径无效', '检查 SurfCore 当前角色')
  const { diaryFile } = await importAt(douyinPlugin, 'diary-writer.mjs')
  const { resolveRuntimePaths } = await importAt(douyinPlugin, 'runtime-paths.mjs')
  const stateDir = options.douyinStateDir || resolveRuntimePaths().stateDir
  const experiences = [
    ...readDouyinExperiences(options.douyinDiary || diaryFile(), path.join(stateDir, 'comments-ledger.json')),
    ...readBiliExperiences(biliStateDir),
  ].filter(row => Number.isFinite(row.at)).sort((a, b) => b.at - a.at).slice(0, 20)
  return { ok: true, experiences }
}

async function watchStatus(options) {
  const [{ resolveRuntimePaths }, limits] = await Promise.all([
    importAt(douyinPlugin, 'runtime-paths.mjs'), importAt(douyinPlugin, 'video-limits.mjs'),
  ])
  const stateDir = options.douyinStateDir || resolveRuntimePaths().stateDir
  const lock = readJson(path.join(stateDir, 'watch-loop.lock'))
  const saved = readJson(path.join(stateDir, 'watch-state.json'))
  const comments = readJson(path.join(stateDir, 'comments-policy.json'))
  const now = options.now?.() ?? Date.now()
  const operational = Number.isSafeInteger(lock.pid) && lock.pid > 0 && typeof lock.runId === 'string'
    && Number.isFinite(lock.heartbeatAt) && now - lock.heartbeatAt < 60_000
  let running = false
  if (operational) {
    try { process.kill(lock.pid, 0); running = true }
    catch (error) { running = error.code === 'EPERM' }
  }
  const policy = limits.validateVideoPolicy(readJson(path.join(stateDir, 'video-policy.json'), limits.DEFAULT_VIDEO_POLICY))
  const window = limits.allowedWindow(policy, now)
  return { ok: true, running, allowed: Boolean(window), commentsEnabled: comments.enabled === true,
    status: running ? 'running' : saved.status === 'running' || saved.status === 'stopping' ? 'stopped' : saved.status || 'stopped',
    timeZone: policy.timeZone, windows: policy.windows, sessionMinutes: policy.sessionMinutes,
    lastError: saved.lastError ? '自主浏览上一轮报告错误，请检查抖音浏览状态' : '' }
}

async function runLocalScheduledWatch(options) {
  if (typeof options.scheduleDecision !== 'function') {
    return failure('douyin_watch_model', '自主浏览缺少 SurfCore 的模型入口', '检查 SurfCore 回复服务')
  }
  const [{ BrowserController }, { AutonomousWatch }] = await Promise.all([
    importAt(douyinPlugin, 'core.mjs'), importAt(douyinPlugin, 'autonomous-watch.mjs'),
  ])
  const controller = new BrowserController({ source: 'dsh' })
  let watch
  try {
    const persona = controller.getPersonaMemory()
    persona.initialize({ importLegacy: false })
    watch = new AutonomousWatch({ controller, videoLimits: controller.limits(), personaMemory: persona,
      commentService: await controller.getComments(), reportService: await controller.getReport(),
      shareService: { context: () => ({ enabled: false, paused: false, dailyRemaining: 0, recipients: [] }) },
      source: 'dsh', decisionProvider: async input => {
        const result = await options.scheduleDecision(input)
        return { ...result, text: normalizeWatchTopics(result.text) }
      } })
    const started = watch.start({ startSession: true, authorizedBy: { via: 'surfcore-watch-schedule' } }, { explicit: true })
    scheduledLocalWatch = watch
    const workerId = started.worker?.runId
    const limit = Math.min((started.remainingSeconds || 600) * 1000, 600_000)
    const timer = setTimeout(() => {
      const running = watch.state().worker
      if (running?.owned && running.runId === workerId) void watch.stop({ explicit: true }).catch(() => {})
    }, limit)
    timer.unref()
    void watch.completion?.finally(async () => {
      clearTimeout(timer)
      if (scheduledLocalWatch === watch) scheduledLocalWatch = undefined
      await controller.close()
    }).catch(() => {})
    return watchStatus(options)
  } catch (error) {
    await watch?.close().catch(() => {})
    await controller.close().catch(() => {})
    if (error.status === 409) return failure('douyin_busy', '另一个抖音浏览轮次已占用', '等当前一轮结束')
    return failure('douyin_watch_start', '无法启动抖音定时浏览', '核对已登录的浏览器、时段和模型')
  }
}

async function startScheduledWatch(options) {
  const { fetchImpl, signal, locateDsh = discoverDshBaseUrl, readConfig = () => readJson(fishConfigFile) } = options
  const configured = readConfig()
  if (configured.enabled !== true || configured.actions?.douyinWatch?.enabled !== true) {
    return failure('douyin_watch_disabled', '定时自主浏览尚未启用', '检查 SurfCore 浏览计划开关')
  }
  const state = await watchStatus(options)
  if (state.running) return state
  if (!state.allowed) return failure('douyin_watch_window', '当前时段不允许运行自主浏览', '查看抖音已有的观看时间设置')
  if (typeof options.scheduleDecision === 'function') return runLocalScheduledWatch(options)
  const base = await locateDsh()
  if (!isLoopbackBaseUrl(base)) return failure('douyin_dsh_offline', '未找到本机 DSH 浏览服务', '检查一键启动状态')
  const api = new URL('/api/douyin-browser/state', base)
  const response = await fetchImpl(api, { redirect: 'error', signal })
  if (!response.ok) return failure('douyin_settings_auth', '无法核对抖音本机设置凭据', '检查 DSH 抖音插件状态')
  const { token } = await response.json()
  if (!/^[a-f0-9]{64}$/.test(token ?? '')) {
    return failure('douyin_settings_auth', '无法核对抖音本机设置凭据', '检查 DSH 抖音插件状态')
  }
  const start = await fetchImpl(new URL('/api/douyin-browser/watch/start-scheduled', base), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-douyin-settings-token': token },
    body: '{}', redirect: 'error', signal,
  })
  const result = await start.json()
  if (!start.ok || result.error) return failure('douyin_watch_start', '抖音未确认开始新一轮自主浏览', '检查登录、观看时段和每日额度')
  const after = await watchStatus(options)
  return after.running ? after : failure('douyin_watch_receipt', '抖音未确认自主浏览轮次', '查看抖音自主浏览状态')
}

export async function runPlatformAction(action, args = {}, options = {}) {
  const sending = ['sendLink', 'sendImage', 'sendVoice'].includes(action)
  const signal = timedSignal(options.signal, sending ? 90_000 : action === 'searchDouyinSticker' ? 65_000 : readTimeoutMs)
  const fetchImpl = options.fetchImpl ?? fetch
  const browser = options.withDouyin ?? withDouyin
  const context = { ...options, signal, fetchImpl, browser }
  try {
    signal.throwIfAborted()
    switch (action) {
      case 'searchDouyin': return await searchDouyin(args, browser, signal)
      case 'observeDouyinWork': return await observeDouyinWork(args, context)
      case 'platformStatus': return await platformStatus(args, context)
      case 'searchDouyinSticker': return await searchDouyinSticker(args, context)
      case 'readDouyinComments': return await readDouyinComments(args, browser, fetchImpl, signal, options.importReaders)
      case 'readBiliComments': return await readBiliComments(args, fetchImpl, signal)
      case 'sendLink': return await sendLink(args, context)
      case 'sendImage': return await sendMedia('image', args, context)
      case 'sendVoice': return await sendMedia('voice', args, context)
      case 'commentDouyin': return await commentDouyin(args, context)
      case 'readExperiences': return await readExperiences(args, context)
      case 'watchStatus': return await watchStatus(context)
      case 'startScheduledWatch': return await startScheduledWatch(context)
      default: return failure('fish_action', '这个平台动作还没有接入', '查看一键启动里的平台状态')
    }
  } catch (error) {
    if (error.hint) return failure(error.code, error.message, error.hint, sending && error.code === 'action_changed' ? 'not_sent' : undefined)
    if (sending) return uncertain(args.platform || 'fish')
    if (error.status === 409) return failure('douyin_busy', '抖音浏览入口正在处理其他任务', '等当前一轮结束后重试')
    return failure('fish_platform', '平台暂时未返回可核对的结果', '检查平台在线状态后重试')
  }
}
