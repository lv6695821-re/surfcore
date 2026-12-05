// web-channel.mjs —— 抖音网页版私信/群聊常驻通道
// 读：轮询会话列表 → 有变化的会话点进去读最近消息，取「我最后一条之后对方说的话」
// 回：由当前通道配置选择生成器，网页桥负责回读和发送。
// 为什么不用 douyin-im 协议：发消息被服务端闸门拦（status=3 check=10509），网页版可发。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { browserStatus, sendMessage, readConversation, listConversations, voiceText, imageText, videoText } from './web-dm.mjs';
import { createFishClient } from './surfcore-fish-client.mjs';
import { chatAdmission, readDouyinSettings, socialDir, stopFile } from '../runtime.mjs';

const STATE = path.join(socialDir, 'web-watermarks.json');
const LOG = path.join(socialDir, 'web-channel.log');
const LOCK = path.join(socialDir, 'web-channel.lock');
const DOUYIN_CMD = fileURLToPath(new URL('../douyin-cmd.mjs', import.meta.url));

const titleKey = (value) => String(value ?? '').replace(/[\s\u2000-\u200f\u2060-\u206f\ufeff]/g, '').replace(/[(（]\d{1,4}[)）]$/, '');
const fishClients = { private: createFishClient('douyin-private'), group: createFishClient('douyin-group') };

export async function replyStatus({ stateFile = STATE, lockFile = LOCK, inspectBrowser = browserStatus } = {}) {
  const persisted = state(stateFile).replyStatus ?? {};
  let pid = 0;
  let running = false;
  try {
    const reported = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (Number.isSafeInteger(reported) && reported > 0) {
      pid = reported;
      try { process.kill(pid, 0); running = true; }
      catch (error) { running = error.code === 'EPERM'; }
    }
  } catch {}
  return {
    private: { ...persisted.private, mode: fishClients.private.mode() },
    group: { ...persisted.group, mode: fishClients.group.mode() },
    ownerMemory: persisted.ownerMemory ?? { available: false, reason: '等待抖音私聊回读核验当前登录账号和会话' },
    worker: { running, pid },
    browser: await inspectBrowser(),
  };
}

function log(...parts) {
  const line = new Date().toISOString() + ' ' + parts.join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
}

const admission = () => chatAdmission(readDouyinSettings());
function state(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...value, convs: Object.assign(Object.create(null), value.convs) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取抖音自动回复水位');
    return { convs: Object.create(null) };
  }
}

function saveState(s, file) {
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(s, null, 1), { mode: 0o600 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 4) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

function allowedChannel(name, s, c) {
  const matched = [
    ...(c.friends || []).filter((x) => x.name === name).map((x) => ({ ...x, kind: 'private' })),
    ...(c.groups || []).filter((x) => x.name === name).map((x) => ({ ...x, kind: 'group' })),
  ];
  if (matched.length !== 1) return null;
  const channel = matched[0];
  const whitelist = channel.kind === 'group' ? s.groupWhitelist : s.friendWhitelist;
  return s.channels?.[channel.kind] !== false && whitelist?.includes(String(channel.id)) ? channel : null;
}

function messageFingerprint(message) {
  return message.id || createHash('sha256').update(JSON.stringify([
    message.fromMe, String(message.senderName ?? '').trim(), message.kind,
    String(message.text ?? '').replace(/\s+/g, ' ').trim(), String(message.href ?? '').split(/[?#]/, 1)[0],
    message.sharedWork?.videoId || '', message.sharedWork?.url || '', message.sharedWork?.title || '',
  ])).digest('hex');
}

function visibleMessage(message) {
  return Boolean(message.text || message.href || ['voice', 'image', 'video', 'shared-work'].includes(message.kind));
}

function tailMessages(messages) {
  // messages 已按 top 升序（旧→新）
  const clean = messages.filter(visibleMessage);
  let lastOut = -1;
  clean.forEach((m, i) => { if (m.fromMe) lastOut = i; });
  return clean.slice(lastOut + 1).filter((m) => !m.fromMe);
}

export function sameInboundTail(original, current) {
  const expected = original.map(messageFingerprint);
  const actual = tailMessages(current).map(messageFingerprint);
  if (!expected.length || !actual.length) return false;
  // Older bubbles can remount or disappear while opening the same conversation.
  // Only revalidate the latest incoming message and reject an added duplicate.
  const trigger = expected.at(-1);
  return actual.at(-1) === trigger
    && actual.filter(id => id === trigger).length <= expected.filter(id => id === trigger).length;
}

function pendingInbound(tail, st) {
  const done = new Set(st.done || []);
  const native = new Set(st.doneIds || []);
  if (!st.legacyWatermarkMigrated) {
    const remaining = new Map();
    for (const text of st.done || []) remaining.set(text, (remaining.get(text) || 0) + 1);
    for (const message of tail) {
      if (!message.id) continue;
      const legacyKey = message.text?.slice(0, 120) || ('非文字@' + message.top);
      const count = remaining.get(legacyKey) || 0;
      if (count > 0) {
        native.add(message.id);
        remaining.set(legacyKey, count - 1);
      }
    }
    st.doneIds = [...native].slice(-80);
    st.legacyWatermarkMigrated = true;
  }
  return tail.filter((message) => {
    if (message.id) return !native.has(message.id);
    return !done.has(message.text?.slice(0, 120) || ('非文字@' + message.top));
  });
}

export function scopeMessagesAfterReply(messages) {
  const anchor = messages.findLast(message => message.fromMe && (message.text || message.sharedWork?.videoId));
  if (!anchor) return messages;
  const anchorKey = messageFingerprint({ ...anchor, id: anchor.id?.startsWith('dom:') ? '' : anchor.id });
  const start = messages.lastIndexOf(anchor);
  const occurrences = new Map();
  return messages.map((message, index) => {
    if (index <= start || !message.id?.startsWith('dom:')) return message;
    const fingerprint = messageFingerprint({ ...message, id: '' });
    const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
    occurrences.set(fingerprint, occurrence);
    return { ...message, id: 'after-reply:' + createHash('sha256').update(JSON.stringify([anchorKey, fingerprint, occurrence])).digest('hex') };
  });
}

function consume(st, messages) {
  st.done = [...(st.done || []), ...messages.filter((m) => !m.id).map((m) => m.text?.slice(0, 120) || ('非文字@' + m.top))].slice(-40);
  st.doneIds = [...(st.doneIds || []), ...messages.map((m) => m.id).filter(Boolean)].slice(-80);
  delete st.request;
}

function idForRequest(st, fresh) {
  const ids = fresh.map(messageFingerprint);
  if (fresh.every((message) => message.id)) return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const signature = JSON.stringify(ids);
  if (st.request?.signature !== signature) st.request = { signature, messageId: randomUUID() };
  return st.request.messageId;
}

function outboundCount(messages, text) {
  return messages.filter((message) => message.fromMe && message.text === text).length;
}

async function runDouyinAction(action, args, verify) {
  if (action === 'share') {
    const { Interactor } = await import('../../douyin-agent/interact-service.mjs');
    const service = new Interactor({ source: 'dsh' });
    try { return { ok: true, result: await service.shareVideo(args, { verify }) }; }
    finally { await service.controller.close().catch(() => {}); }
  }
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [DOUYIN_CMD, JSON.stringify({ action, args })], {
      encoding: 'utf8', timeout: 180_000, windowsHide: true, maxBuffer: 10_000_000,
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } catch {
    return { ok: false, error: '抖音作品搜索超时或未返回可用候选' };
  }
}

export async function tick({
  stateFile = STATE, readConfig = admission, readChannels = admission, clients = fishClients,
  list = listConversations, read = readConversation, send = sendMessage, ask = () => ({}),
  observeVoice = voiceText, observeImage = imageText, observeVideo = videoText,
  shareRequested,
  runDouyin = runDouyinAction,
  record = log, publish = () => {}, managed = false,
} = {}) {
  const s = state(stateFile);
  s.replyStatus ??= {};
  const persist = () => saveState(s, stateFile);
  const admit = (name) => allowedChannel(name, readConfig().social || {}, readChannels());
  const convs = await list();
  const out = [];
  for (const conv of convs) {
    const name = conv.name;
    const channel = name && admit(name);
    if (!channel) continue;
    if (channel.kind === 'group' && channel.webConversationId && (
      conv.isGroup !== true || conv.conversationId !== channel.webConversationId
    )) continue;
    const st = s.convs[name] ??= {};
    const client = clients[channel.kind];
    const mode = client.mode();
    if (managed && mode === 'legacy') continue;
    const status = (error = '') => {
      s.replyStatus[channel.kind] = { mode, lastError: error, lastAttemptAt: new Date().toISOString() };
    };
    const noteReplyError = (error) => {
      const reason = String(error?.message ?? error).slice(0, 160);
      status(reason);
      record('SURFCORE_REPLY_ERROR', name, reason);
    };
    const recordReceipt = async (pending) => {
      if (!pending.input) return;
      try { await client.receipt(pending.input, pending.reply, { mode: pending.mode }); }
      catch (error) { noteReplyError(error); }
    };
    const key = channel.kind + ':' + channel.id;
    const transportOptions = { exact: mode === 'active' || managed, conversationId: conv.conversationId, conversationKind: channel.kind,
      ...(channel.kind === 'private' ? { expectedPeerId: String(channel.id), ...(channel.binding && { requiredIdentity: channel.binding }) } : {}) };
    const needsPrivateRead = channel.kind === 'private' && (st.privateFingerprintVersion !== 1 || !st.nativeIdentityChecked);
    const verifiedGroup = channel.kind === 'group' && Boolean(channel.webConversationId);
    const needsGroupRead = verifiedGroup && st.groupFingerprintVersion !== 1;
    if (!needsPrivateRead && !needsGroupRead && !st.pending && !s.replyStatus[channel.kind]?.lastError && st.preview === conv.preview && st.at && Date.now() - st.at < 30 * 60e3) continue;
    let r;
    try { r = await read(name, transportOptions); }
    catch (error) {
      noteReplyError(error);
      persist();
      continue;
    }
    const confirmedTitle = titleKey(r.header) === titleKey(name);
    if (mode !== 'legacy' && !confirmedTitle) {
      noteReplyError(new Error('抖音会话标题回读不一致'));
      persist();
      continue;
    }
    if (channel.kind === 'private') {
      st.nativeIdentityChecked = true;
      const verified = client.matchesOwner?.(r.nativeIdentity) === true;
      if (!s.replyStatus.ownerMemory?.available || verified) {
        s.replyStatus.ownerMemory = { available: verified, reason: verified ? '' : r.identityReason || '当前账号和私聊尚未绑定为主人' };
      }
      if (managed && !verified) {
        persist();
        continue;
      }
    }
    if (s.replyStatus[channel.kind]?.lastError && !st.pending?.shareComment) status();
    // Virtual list indices count from the bottom and are reused after a reply.
    // Scope those synthetic IDs to the last actual outbox bubble.
    const scoped = messages => channel.kind === 'private' || verifiedGroup ? scopeMessagesAfterReply(messages) : messages;
    const tail = tailMessages(scoped(r.messages));
    if (managed && st.bindingKey !== key) {
      st.bindingKey = key;
      delete st.pending;
      consume(st, tail);
      persist();
      continue;
    }
    const signature = JSON.stringify(tail.map(messageFingerprint));
    if (st.pending) {
      const pending = st.pending;
      if (pending.key !== key || pending.conversationId !== (conv.conversationId || '')) {
        record('DELIVERY_SCOPE_CHANGED', name);
        continue;
      }
      const delivered = outboundCount(r.messages, pending.reply) > pending.before
        && r.messages.some((message, index) => index > pending.lastInboundIndex && message.fromMe && message.text === pending.reply);
      if (delivered) {
        delete st.pending;
        st.sentAt = [...(st.sentAt || []), Date.now()].slice(-30);
        if (pending.shareComment) status();
        persist();
        await recordReceipt(pending);
        record('DELIVERY_CONFIRMED_BY_READBACK', name);
      } else if (signature !== pending.signature) {
        delete st.pending;
        if (pending.shareComment) status('作品卡已发送。会话已继续，上一条配文回执未知');
        persist();
        record('DELIVERY_UNCERTAIN_TAIL_CHANGED', name);
      } else {
        // 网页回读不能证明消息一定未发，等新消息或人工处理。
        record('DELIVERY_STILL_UNCERTAIN', name);
      }
      continue;
    }
    if (verifiedGroup) st.groupFingerprintVersion = 1;
    if (verifiedGroup && st.verifiedGroupId !== channel.webConversationId) {
      consume(st, tail);
      st.verifiedGroupId = channel.webConversationId;
      st.preview = conv.preview;
      st.at = Date.now();
      persist();
      record('GROUP_BASELINE', name);
      continue;
    }
    st.preview = conv.preview;
    st.at = Date.now();
    if (channel.kind === 'private') st.privateFingerprintVersion = 1;
    const fresh = pendingInbound(tail, st);
    if (!fresh.length) continue;
    const isGroup = channel.kind === 'group';
    const currentConfig = readConfig();
    const nickname = String(currentConfig.identity?.selfNickname || '').trim();
    const addressed = !isGroup || fresh.some((message) => message.atMe === true ||
      (nickname && (message.text?.includes('@' + nickname) || message.text?.includes('@ ' + nickname))));
    if (isGroup && currentConfig.social?.trigger !== 'auto' && !addressed) {
      consume(st, fresh);
      continue;
    }
    let voiceTxt = '';
    if (fresh.some((m) => m.kind === 'voice' && !m.text)) {
      try {
        const voice = fresh.findLast(message => message.kind === 'voice' && !message.text);
        const observation = await observeVoice(name, transportOptions, [voice]);
        if (observation?.ok && observation.text) voiceTxt = observation.text;
        else record('VOICE_EMPTY', name, String(observation?.error || '未取得语音转写').slice(0, 120));
      }
      catch (e) { record('VOICE_FAIL', name, e.message); }
    }
    const imageObservations = new Map();
    for (const message of fresh.filter(m => m.kind === 'image').slice(-2)) {
      try {
        const observation = await observeImage(name, transportOptions, [message]);
        if (observation?.ok && (observation.text || observation.frames?.length)) imageObservations.set(message, observation);
        else record('IMG_EMPTY', name, String(observation?.error || '未取得图片观察').slice(0, 120));
      } catch (error) { record('IMG_FAIL', name, error.message); }
    }
    let vidTxt = '';
    let vidFrames = [];
    const videoMessage = fresh.findLast(m => m.kind === 'video' || m.kind === 'shared-work' || m.href);
    if (videoMessage) {
      try {
        const observation = await observeVideo(name, transportOptions, [videoMessage]);
        if (observation?.ok) {
          vidTxt = observation.text || '';
          vidFrames = Array.isArray(observation.frames) ? observation.frames.slice(0, 4) : [];
          if (videoMessage.kind === 'shared-work' && /^\d{10,30}$/u.test(observation.videoId || '')) {
            const rawCard = r.messages.findLast(message => !message.fromMe && message.kind === 'shared-work'
              && message.sharedWork?.url === videoMessage.sharedWork?.url
              && message.src === videoMessage.src && message.text === videoMessage.text);
            if (rawCard) {
              st.observedWork = { key, at: Date.now(), videoId: observation.videoId,
                message: messageFingerprint(rawCard) };
            }
          }
        } else record('VID_EMPTY', name, String(observation?.error || '未取得作品画面').slice(0, 120));
      }
      catch (e) { record('VID_FAIL', name, e.message); }
    }
    const raw = fresh.map((m) => {
      if (m.kind === 'shared-work') {
        const card = m.sharedWork || {};
        const visible = [card.title && '标题：' + card.title, card.author && '作者：' + card.author].filter(Boolean).join('，');
        const evidence = m === videoMessage && (vidTxt || vidFrames.length)
          ? vidTxt ? '；作品画面观察：' + vidTxt : '；已附核验过的作品画面'
          : '；作品画面尚未核实，不能据标题推断内容';
        return `（收到抖音作品卡${visible ? '，卡片显示' + visible : ''}${evidence}）`;
      }
      if (m.kind === 'image') {
        const observation = imageObservations.get(m);
        const image = observation?.text ? '（图片）' + observation.text
          : observation?.frames?.length ? '（对方发来一张图片，已附原图）' : '（对方发来一张图，没看清）';
        return m.text ? m.text + '\n' + image : image;
      }
      if (m.text) return m.text;
      if (m.kind === 'voice') return voiceTxt ? '（语音）' + voiceTxt : '（对方发来一条语音，没听清）';
      if (m.kind === 'video' || m.href) return m === videoMessage && vidTxt ? '（视频）' + vidTxt : '（对方发来一段视频，没看清）';
      return '（对方发来一条消息）';
    }).join('\n').slice(0, 2000);
    // 会话那边没有抖音的上下文，得每次把场景和说话方式交代清楚，否则它可能用英文/书面语回。
    const guide = isGroup
      ? '（抖音网页版群聊里刚有人说话。这不是每句都要接的活：跟你有关、被点名、或你觉得有聊头就自然接一句；插不上话或者没意思就只输出 [SKIP]。要回就用中文口语 1~2 句，不要调用任何工具、不要开浏览器、不要执行操作，只输出要发到群里的那句话或 [SKIP]）'
      : '（抖音网页版私信里对方发来的聊天消息。直接像平时发微信那样用中文口语回，1~2 句就够；不要调用任何工具、不要开浏览器、不要执行操作，只输出要发给对方的那句话）';
    const text = guide + '\n' + raw;
    record('INBOUND', name, 'lines=' + fresh.length, JSON.stringify(raw.slice(0, 80)));
    // 登记到跨平台网关：QQ / 微信那边也能知道抖音收到什么
    publish({ platform: 'douyin', chat: name, text: raw });
    let reply = '';
    let receiptInput;
    let sharedVideoId = '';
    const senderName = isGroup ? (fresh.at(-1).senderName || '群成员') : name;
    const input = {
      accountId: r.nativeIdentity?.accountId || 'name:douyin-web',
      conversationId: r.nativeIdentity?.conversationId || 'name:' + (conv.conversationId || key),
      conversationKind: channel.kind,
      messageId: fresh.at(-1).nativeMessageId || idForRequest(st, fresh),
      senderId: r.nativeIdentity?.senderId || 'name:' + senderName,
      senderName,
      addressed,
      identityVerified: r.nativeIdentity?.identityVerified === true,
      text: raw,
      triggerText: fresh.at(-1).kind === 'text' ? fresh.at(-1).text : '',
      earlierTriggers: fresh.slice(0, -1).filter(message => message.kind === 'text').slice(-4).map(message => message.text),
      recent: r.messages.slice(-15).map((message) => ({
        senderName: message.fromMe ? '大肥鱼' : message.senderName || (isGroup ? '群成员' : name),
        text: String(message.text || '').slice(0, 1500),
        isSelf: message.fromMe === true,
        kind: message.kind,
        videoId: message.sharedWork?.videoId || (message.kind === 'shared-work' && !message.fromMe
          && st.observedWork?.key === key && Date.now() - st.observedWork.at <= 30 * 60_000
          && st.observedWork.message === messageFingerprint(message) ? st.observedWork.videoId : undefined),
      })),
      media: [
        { kind: 'audio', text: voiceTxt },
        ...Array.from(imageObservations.values(), ({ text, frames }) => ({ kind: 'image', text, ...(frames?.length && { frames }) })),
        { kind: 'video', text: vidTxt, ...(vidFrames.length ? { frames: vidFrames } : {}) },
      ].filter((item) => item.text || item.frames?.length),
    };
    if (channel.kind === 'private' && st.lastShare?.key === key
        && st.lastShare.conversationId === (conv.conversationId || '')) {
      input.previousShare = st.lastShare;
    }
    persist();
    if (mode === 'shadow' || mode === 'active') {
      try {
        const draft = await client.draft(input, { mode });
        if (draft.action !== 'reply' && draft.action !== 'silent' && draft.action !== 'share_request') throw new Error('SurfCore 未返回可用的回复决定');
        if (draft.action === 'share_request' && (channel.kind !== 'private' || mode !== 'active')) {
          throw new Error('当前模式或会话类型不允许主动分享作品');
        }
        if (mode === 'active') {
          reply = draft.action === 'reply' ? String(draft.text || '').trim() : '';
        }
        if (draft.action === 'reply') {
          const { accountId, conversationId, conversationKind, messageId, senderId, identityVerified } = input;
          receiptInput = { accountId, conversationId, conversationKind, messageId, senderId, identityVerified };
        }
        status();
        record('SURFCORE_DRAFT', name, mode, draft.action, JSON.stringify(String(draft.text || '').slice(0, 80)));
        if (draft.action === 'share_request' && mode === 'active') {
          if (!input.triggerText) throw new Error('作品分享要求当前入站消息为文本');
          const stillAllowed = admit(name);
          if (!stillAllowed || stillAllowed.id !== channel.id || stillAllowed.kind !== 'private' || client.mode() !== 'active') {
            delete st.at;
            persist();
            record('SHARE_REQUEST_STALE', name, '当前私聊白名单或模式已变化');
            continue;
          }
          if (st.sharePending || st.shareDone?.includes(input.messageId)) {
            consume(st, fresh);
            persist();
            record('SHARE_RESULT_UNCERTAIN', name, '同一触发消息已有未确认分享记录，不再次点击');
            continue;
          }
          const request = { target: name, conversationId: conv.conversationId || '', sourceMessageId: input.messageId,
            query: String(draft.query || '').slice(0, 100), explicit: true };
          let shared;
          try {
          if (shareRequested) shared = await shareRequested(request, { input, tail, mode, client });
          else {
            const candidatesReply = await runDouyin('candidates', { query: request.query, excludeIds: st.sharedWorkIds ?? [] });
            const candidates = candidatesReply?.ok === true ? candidatesReply.result?.candidates : null;
            record('SHARE_CANDIDATES', name, Array.isArray(candidates) ? candidates.length : 0);
            if (!Array.isArray(candidates) || !candidates.length) shared = { error: candidatesReply?.error || '没有找到可核验的作品候选' };
            else {
              const currentList = await list();
              const currentConversation = currentList.filter(item => item.name === name && item.isGroup !== true);
              const verified = admit(name);
              const currentRead = currentConversation.length === 1 && currentConversation[0].conversationId === request.conversationId
                ? await read(name, transportOptions).catch(() => null) : null;
              const currentTailMatches = currentRead && sameInboundTail(tail, scoped(currentRead.messages));
              if (!verified || verified.id !== channel.id || verified.kind !== 'private' || currentConversation.length !== 1
                  || !currentRead || titleKey(currentRead.header) !== titleKey(name)
                  || client.mode() !== 'active' || !currentTailMatches) {
                const reason = !verified || verified.id !== channel.id || verified.kind !== 'private' ? 'private-whitelist-changed'
                  : currentConversation.length !== 1 ? 'conversation-not-unique'
                    : !currentRead ? 'conversation-read-failed'
                      : titleKey(currentRead.header) !== titleKey(name) ? 'conversation-title-changed'
                        : client.mode() !== 'active' ? 'reply-mode-changed' : 'trigger-message-changed';
                shared = { error: `候选浏览期间复核失败（${reason}），没有发送` };
              } else {
                const selected = await client.selectShare(input, candidates, { mode: 'active' });
                if (selected.action !== 'selected' || !candidates.some(item => item.videoId === selected.videoId)) {
                  shared = { error: 'SurfCore 没有从本轮候选中返回有效作品' };
                } else {
                  st.sharePending = { target: name, sourceMessageId: input.messageId, videoId: selected.videoId, at: new Date().toISOString() };
                  persist();
                  const latestList = await list();
                  const latestConversation = latestList.filter(item => item.name === name && item.isGroup !== true && (item.conversationId || '') === request.conversationId);
                  const latestRead = latestConversation.length === 1 ? await read(name, transportOptions).catch(() => null) : null;
                  if (!latestRead || titleKey(latestRead.header) !== titleKey(name)
                      || !sameInboundTail(tail, scoped(latestRead.messages)) || client.mode() !== 'active') {
                    delete st.sharePending;
                    persist();
                    shared = { error: '点击分享前私聊或触发消息已变化' };
                  } else {
                    const sent = await runDouyin('share', { target: name, expectedUserId: String(channel.id), awemeId: selected.videoId, explicit: true, dryRun: false }, async () => {
                      const current = await read(name, transportOptions).catch(() => null);
                      const allowed = admit(name);
                      return allowed?.kind === 'private' && allowed.id === channel.id && client.mode() === 'active'
                        && current && titleKey(current.header) === titleKey(name) && sameInboundTail(tail, scoped(current.messages));
                    });
                    const outcome = sent?.result;
                    if (outcome?.confirmed === true && outcome.deliveryUncertain === false) {
                      shared = { confirmed: true, videoId: selected.videoId, comment: selected.comment };
                    } else if (outcome?.deliveryUncertain === true) {
                      shared = { error: '已点击分享但回执不确定，保留挂起记录且不会重试' };
                    } else {
                      delete st.sharePending;
                      shared = { error: sent?.error || outcome?.reason || '现有分享策略拒绝或未确认分享' };
                    }
                    persist();
                  }
                }
              }
            }
          }
          } catch (error) {
            shared = { error: String(error?.message ?? error) };
          }
          if (shared?.confirmed === true) {
            sharedVideoId = shared.videoId;
            st.shareDone = [...(st.shareDone || []), input.messageId].slice(-80);
            delete st.sharePending;
            consume(st, fresh);
            st.sharedWorkIds = [...new Set([...(st.sharedWorkIds ?? []), sharedVideoId])].slice(-30);
            st.lastShare = { key, conversationId: request.conversationId, videoId: sharedVideoId,
              triggerText: input.triggerText, query: request.query };
            status();
            record('SHARE_CONFIRMED', name, String(sharedVideoId || ''));
            persist();
            reply = String(shared.comment || '').trim() || '给你挑了这条，看看合不合你口味。';
          } else {
            const reason = String(shared?.error || shared?.reason || '作品分享没有得到确定回执').slice(0, 160);
            record('SHARE_NOT_CONFIRMED', name, reason);
            reply = st.sharePending ? '抖音这次没给我确定的发送回执，先等等看。'
              : /额度/.test(reason) ? '今天的抖音分享额度用完了。'
                : /候选|没.*找到/.test(reason) ? '我刚搜了，没找到能确认的合适作品。'
                  : '我试了一下，抖音这次没能把作品卡发出去。';
          }
        }
      } catch (error) {
        noteReplyError(error);
        if (mode === 'active') {
          delete st.at;
          persist();
          continue;
        }
      }
    }
    if (mode !== 'active') {
      try {
        const ans = await ask(key, text, name);
        if (!ans || ans.ok !== true) { record('SESSION_FAIL', name, JSON.stringify(ans).slice(0, 200)); continue; }
        reply = String(ans.reply || '').trim();
        record('SESSION_REPLY', name, 'session=' + (ans.sessionId || ''), JSON.stringify(reply.slice(0, 80)));
      } catch (error) { record('SESSION_ERR', name, error.message); continue; }
    }
    // 会话里回 [SKIP] 表示「不该接这句」，不要把它当正文发出去。
    if (!reply || /^\[\s*(skip|跳过|不回)\s*\]$/i.test(reply)) {
      record('SKIP_NO_SEND', name, JSON.stringify(reply.slice(0, 30)));
      consume(st, fresh);
      continue;
    }
    // 限流：别把群当成弹幕机（同会话 15 秒一条，群里每小时最多 8 条）。
    const now = Date.now();
    const recent = (st.sentAt || []).filter((t) => now - t < 3600_000);
    // The confirmed card and its companion text are one reply.
    if (!sharedVideoId && recent.length && now - recent[recent.length - 1] < 15_000) {
      record('SKIP_RATE', name, 'last=' + Math.round((now - recent[recent.length - 1]) / 1000) + 's');
      consume(st, fresh);
      continue;
    }
    if (isGroup && recent.length >= 8) {
      record('SKIP_QUOTA', name, 'hour=' + recent.length);
      consume(st, fresh);
      continue;
    }
    const stillAllowed = admit(name);
    if (!stillAllowed || stillAllowed.id !== channel.id || stillAllowed.kind !== channel.kind || client.mode() !== mode) {
      delete st.at;
      persist();
      continue;
    }
    const pending = {
      key, conversationId: conv.conversationId || '', reply, mode, signature,
      before: outboundCount(r.messages, reply), input: receiptInput,
      lastInboundIndex: r.messages.findLastIndex((message) => !message.fromMe),
      ...(sharedVideoId ? { shareComment: true } : {}),
    };
    let verification = '';
    const verify = (current) => {
      const allowed = admit(name);
      if (!allowed || allowed.id !== channel.id || allowed.kind !== channel.kind || client.mode() !== mode) {
        verification = 'policy-changed';
        return false;
      }
      if (sharedVideoId) {
        const cardIndex = current.findLastIndex(visibleMessage);
        const card = current[cardIndex];
        const cardId = card?.sharedWork?.videoId;
        const valid = card?.fromMe === true && card.kind === 'shared-work' && (!cardId || cardId === sharedVideoId)
          && sameInboundTail(tail, scoped(current.slice(0, cardIndex)));
        if (!valid) verification = 'shared-card-or-trigger-changed';
        return valid;
      }
      const valid = sameInboundTail(tail, scoped(current));
      if (!valid) {
        const actual = tailMessages(current);
        verification = `inbound-count=${tail.length}/${actual.length} same-last=${messageFingerprint(tail.at(-1)) === (actual.length ? messageFingerprint(actual.at(-1)) : '')}`;
      }
      return valid;
    };
    const beforeDispatch = async (ready) => {
      if (mode === 'active' && receiptInput && client.canDispatch) {
        const readyToSend = await client.canDispatch(receiptInput, { mode });
        if (readyToSend.allowed !== true) {
          consume(st, fresh);
          persist();
          return false;
        }
      }
      pending.before = outboundCount(ready, reply);
      pending.lastInboundIndex = ready.findLastIndex((message) => !message.fromMe);
      if (sharedVideoId) {
        pending.signature = JSON.stringify(tailMessages(scoped(ready)).map(messageFingerprint));
        st.lastShare.comment = reply;
      }
      st.pending = pending;
      consume(st, fresh);
      persist();
      return true;
    };
    try {
      const sent = await send(name, reply, { ...transportOptions, verify, beforeDispatch,
        ...(r.nativeIdentity ? { requiredIdentity: r.nativeIdentity } : {}) });
      if (sent.superseded) {
        delete st.at;
        if (sharedVideoId) status('作品卡已发送。会话回读未通过，配文已取消');
        persist();
        record('SKIP_STALE', name, sent.reason || 'inbound-changed', verification);
        continue;
      }
      record(sent.ok ? 'SENT' : 'SEND_UNVERIFIED', name, JSON.stringify(reply.slice(0, 60)));
      if (sent.ok) {
        delete st.pending;
        if (sharedVideoId) status();
        st.sentAt = [...recent, Date.now()].slice(-30);
        persist();
        await recordReceipt(pending);
      } else if (sharedVideoId) {
        status('作品卡已发送。配文回执待确认，轮询会继续核对');
        persist();
      }
    } catch (error) {
      if (!st.pending) delete st.at;
      status(String(error?.message || error).slice(0, 160));
      record('SEND_FAIL', name, error.message);
    }
    out.push({ name, text: text.slice(0, 60), reply: reply.slice(0, 60) });
  }
  persist();
  return out;
}

export function acquireLock(lock = LOCK) {
  // 回收旧 PID 与登记新 PID 必须是一件事，避免两个启动器相互覆盖。
  const guard = lock + '.startup';
  let guardFd;
  try {
    guardFd = fs.openSync(guard, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') log('LOCK_FAIL', error.message);
    return null;
  }
  try {
    const pid = fs.existsSync(lock) && Number(fs.readFileSync(lock, 'utf8').trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return null;
      } catch (error) {
        if (error.code !== 'ESRCH') return null;
      }
    }
    const temporary = lock + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, String(process.pid), { mode: 0o600 });
    fs.renameSync(temporary, lock);
    const release = () => {
      try {
        if (Number(fs.readFileSync(lock, 'utf8').trim()) === process.pid) fs.unlinkSync(lock);
      } catch {}
    };
    process.once('exit', release);
    return release;
  } catch (error) {
    log('LOCK_FAIL', error.message);
    return null;
  } finally {
    fs.closeSync(guardFd);
    fs.unlinkSync(guard);
  }
}

async function main() {
  fs.mkdirSync(socialDir, { recursive: true });
  const release = acquireLock();
  if (!release) return;
  const every = Number(process.env.POLL_MS || 25_000);
  log('START poll=' + every + 'ms');
  try {
    while (!fs.existsSync(stopFile)) {
      try { await tick({ managed: true, record: label => log(label) }); }
      catch (error) { log('TICK_FAIL', error.name); }
      for (let elapsed = 0; elapsed < every && !fs.existsSync(stopFile); elapsed += 1000) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, every - elapsed)));
      }
    }
  } finally { release(); }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  if (process.argv.includes('--status')) console.log(JSON.stringify(await replyStatus(), null, 2));
  else if (process.argv.includes('--once')) {
    if (acquireLock()) tick().then((r) => { console.log(JSON.stringify(r, null, 1)); }).catch((e) => { console.log('ERR ' + e.message); process.exitCode = 1; });
    else process.exitCode = 1;
  }
  else main();
}
