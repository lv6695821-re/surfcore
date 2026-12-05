import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BrowserController } from './core.mjs?v=9';
import { messageFingerprint } from './chat-message.mjs';
import { MessageIdentityTracker } from './message-tracker.mjs';
export { MessageIdentityTracker } from './message-tracker.mjs';

const HOME = 'https://www.douyin.com/?recommend=1&from_nav=1';
const hash = value => createHash('sha256').update(value).digest('hex');
// 2026-11-28 实测：群会话列表标题是「示例群聊」，聊天区标题是「示例群聊(7)」（带成员数）。
// 身份核对对群聊要忽略零宽/空白和结尾的成员数，私聊仍按原样逐字比对。
const normalizeConversationName = value => String(value ?? '').replace(/[\s\u2000-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/[(（]\d{1,4}[)）]$/, '');
const sameConversationName = (actual, expected, isGroup) => isGroup ? normalizeConversationName(actual) === normalizeConversationName(expected) : actual === expected;
const stop = signal => signal?.throwIfAborted();
// 2026-10-31：读「我的关注」名单。原来的实现依赖抖音的哈希类名（.OlxToPIh / .Zce7SWd3），
// 改版后名单还会开在新标签页，导致 followed 全是 null、设置页的许可好友勾选框全灰。
// 现在按行读、按按钮文字判关系：类名再变也不影响；新标签页由 verifyFollowing 负责接管。
const readFollowingRows = () => {
  const root = document.querySelector('[data-e2e="user-fans-container"]') || document.body;
  const order = ['相互关注', '已关注', '关注', '回关'];
  const pick = row => {
    const button = [...row.querySelectorAll('button')].find(item => (item.textContent || '').trim());
    if (!button) return null;
    const text = (button.textContent || '').trim();
    const label = order.find(item => text.startsWith(item));
    if (!label) return null;
    const names = [...row.querySelectorAll('a')].map(anchor => (anchor.textContent || '').trim()).filter(Boolean);
    if (!names.length) return null;
    return { displayName: names[0], mutual: label === '相互关注', followed: label !== '关注' && label !== '回关' };
  };
  const out = [];
  for (const row of root.querySelectorAll('.OlxToPIh, li')) {
    const item = pick(row);
    if (item) out.push(item);
  }
  if (!out.length) {
    // 类名全换了也能用：从按钮往上找能读出名字的那一层当行。
    for (const button of root.querySelectorAll('button')) {
      const text = (button.textContent || '').trim();
      if (!order.some(item => text.startsWith(item))) continue;
      let node = button.parentElement;
      for (let depth = 0; depth < 5 && node && node !== root; depth += 1) {
        const item = pick(node);
        if (item) { out.push(item); break; }
        node = node.parentElement;
      }
    }
  }
  const seen = new Set();
  return out.filter(item => (seen.has(item.displayName) ? false : (seen.add(item.displayName), true)));
};
const readableDraft = value => value.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').trim();
const localDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));

export function analyzeConversationDay(snapshot, { now = Date.now, confirmedHistory = [], greetingAsReply = false } = {}) {
  const current = typeof now === 'function' ? now() : now, today = localDay(current), yesterday = localDay(current - 86_400_000);
  const recipientId = snapshot?.conversation?.id || snapshot?.contact?.id;
  if (typeof recipientId === 'string' && recipientId.trim() && confirmedHistory.some(item => item?.confirmed === true && item.recipientId === recipientId && typeof item.messageId === 'string' && item.messageId.trim() && item.date === today && Number.isFinite(Date.parse(item.at)) && localDay(Date.parse(item.at)) === today && Date.parse(item.at) <= current)) return { status: 'already-sent', reason: '共同账本已确认今天向这位好友发过消息。' };
  const evidence = snapshot?.dayEvidence;
  // 2026-10-30 主人定：不再要求「会话最新端已核实 / chronology」这类读不出来的凭据——它让
  // 测试用小猫永远停在 date-unknown。现在只要有会话、没登录/验证、有消息数组就能判。
  if (snapshot?.blocked || snapshot?.loginRequired || snapshot?.verificationRequired || !recipientId || !Array.isArray(snapshot.messages) || (evidence && !Number.isFinite(Date.parse(evidence.observedAt)))) return { status: 'date-unknown', reason: '会话没有读到，或登录/验证状态不明。' };
  const messages = snapshot.messages;
  if (messages.some(item => !['incoming', 'outgoing'].includes(item.sender || item.direction) || item.pending || item.failed)) return { status: 'date-unknown', reason: '会话含方向不明或未确认的消息，未自动问候。' };
  const dayOf = item => {
    const kind = item.dateEvidence?.kind;
    if (kind === 'today') return today;
    if (kind === 'yesterday') return yesterday;
    if (kind === 'before-yesterday') return localDay(current - 2 * 86_400_000);
    const raw = String(item.dateEvidence?.raw ?? item.sentAt ?? item.timestamp ?? '').trim();
    const monthDay = /^(\d{1,2})[-/月](\d{1,2})日?(?:$|[ T\s])/.exec(raw);
    if (monthDay && kind === 'month-day') {
      const year = Number(today.slice(0, 4));
      const guess = `${year}-${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}`;
      return guess <= today ? guess : `${year - 1}-${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}`;
    }
    const date = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?(?:$|[ T\s])/.exec(raw);
    if (!date) return null;
    const padded = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`;
    if (!Number.isFinite(Date.parse(padded + 'T00:00:00+08:00')) || localDay(Date.parse(padded + 'T00:00:00+08:00')) !== padded) return null;
    if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(raw)) return Number.isFinite(Date.parse(raw)) ? localDay(Date.parse(raw)) : null;
    return padded;
  };
  // 2026-10-30 主人定的规则只有一条：今天没发过消息，就直接问候。
  // 证据就看会话里的时间分隔条（刚刚 / 09:01 / 昨天 14:45），不再纠缠「最新端是否已核实」。
  const lastOutgoing = messages.findLastIndex(item => (item.sender || item.direction) === 'outgoing');
  if (lastOutgoing >= 0 && dayOf(messages[lastOutgoing]) === today) return { status: 'already-sent', reason: '当前会话已读到今天真实发出的消息。' };
  if (!messages.length) return { status: 'eligible', reason: '会话里还没有消息，今天没发过。' };
  const lastDay = dayOf(messages[messages.length - 1]);
  if (!lastDay) return { status: 'date-unknown', reason: '最后一条消息的时间标签认不出来，不自动问候。' };
  if (lastDay < today) return { status: 'eligible', reason: `最后一条消息是 ${lastDay}，今天还没发过。` };
  return { status: 'eligible', reason: '对方今天留了话，今天还没发过——问候充当回应。' };
}

// 只采集会话身份和未读标识，不读取预览或其他会话正文。
export function readContactDom() {
  const clean = value => (value ?? '').replace(/\s+/g, ' ').trim();
  const resource = value => { try { return new URL(value, location.href).pathname.replace(/~[^/]*/g, '').replace(/\/[0-9]+x[0-9]+\//g, '/'); } catch { return ''; } };
  // 2026-10-24：实测会话列表会把 uid（纯数字）渲染进标题节点，真实昵称可能在 title 或另一个节点里。
  const looksNumeric = value => /^\d{6,}$/.test(value || '');
  const nameOf = row => {
    const known = clean(row.querySelector('.conversationConversationItemtitle,[data-e2e="conversation-name"]')?.textContent);
    if (known && !looksNumeric(known)) return known;
    const titled = clean(row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title') || '');
    if (titled && !looksNumeric(titled) && titled !== known) return titled;
    return known;
  };
  const dialog = document.querySelector('[data-e2e="im-dialog"]');
  return [...(dialog?.querySelectorAll('[data-e2e="conversation-item"]') ?? [])].map((row, index) => {
    const displayName = nameOf(row);
    return {
      index,
      displayName,
      nameIsNumeric: looksNumeric(displayName),
      nativeId: row.getAttribute('data-conversation-id') || row.getAttribute('data-conversation-short-id') || null,
      avatar: resource(row.querySelector('.commonIMAvataravatarContainer img,img')?.getAttribute('src')),
      unread: Boolean(row.querySelector('[class*="unread"],[class*="Unread"],[data-e2e="unread-count"]')),
      // 2026-11-28 实测：群行没有 .commonIMAvataravatarContainer，头像 img 用 commonConversationIconnoDrag；
      // 私聊行是 .commonIMAvataravatarContainer > .semi-avatar。两条线索任一命中即判为群。
      isGroup: Boolean(row.querySelector('[class*="GroupAvatar"],[data-e2e="group-avatar"]')) || (!row.querySelector('.commonIMAvataravatarContainer') && Boolean(row.querySelector('img'))),
    };
  });
}

export function readChatBlockers() {
  const visible = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const labels = [...document.querySelectorAll('body *')].filter(e => !e.childElementCount && visible(e) && !e.closest('[data-e2e="im-dialog"],[data-e2e="conversation-item"]'));
  return {
    loginRequired: labels.some(e => /扫码登录|验证码登录|登录后即可|手机扫码登录/.test(e.textContent)),
    verificationRequired: labels.some(e => /请完成下方验证|请完成验证|安全验证|拖动滑块/.test(e.textContent)),
  };
}

export function readConversationDom() {
  const clean = value => (value ?? '').trim();
  const resource = value => { try { return new URL(value, location.href).pathname.replace(/~[^/]*/g, '').replace(/\/[0-9]+x[0-9]+\//g, '/'); } catch { return ''; } };
  const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight && s.visibility !== 'hidden' && s.display !== 'none'; };
  // 2026-10-30 主人定：抖音会话里的时间分隔条本身就是最硬的证据——「刚刚」「09:01」是今天，
  // 「昨天 14:45」是昨天。原来的正则只认「今天」和完整年月日，「刚刚」「昨天」全落进 unknown，
  // 判定就永远卡在 date-unknown（测试用小猫就是这条）。
  const datedKind = value => {
    const raw = clean(value);
    if (!raw) return 'unknown';
    if (/^(?:刚刚|今天)(?:\s|$)/.test(raw)) return 'today';
    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(raw)) return 'today';
    if (/^昨天/.test(raw)) return 'yesterday';
    if (/^前天/.test(raw)) return 'before-yesterday';
    if (/^\d{1,2}[-/月]\d{1,2}日?(?:\s|$)/.test(raw)) return 'month-day';
    if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/.test(raw)) return 'absolute';
    return 'unknown';
  };
  const dialog = document.querySelector('[data-e2e="im-dialog"]');
  const headers = [...(dialog?.querySelectorAll('.StackLayoutStackChatHeaderuser,[data-e2e="chat-header"]') ?? [])].filter(visible);
  const header = headers.length === 1 ? headers[0] : null;
  const root = header?.closest('.StackLayoutpagespageRoot,[data-e2e="chat-page"]');
  const displayName = clean(header?.querySelector('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]')?.textContent);
  const avatar = resource(header?.querySelector('img')?.getAttribute('src'));
  let timestamp = null;
  const messages = [];
  const tops = [];
  const nodes = root?.querySelectorAll('.MessageBoxTimetimeLayout,time,[data-e2e="msg-item-content"]') ?? [];
  const list = root?.querySelector('.messageMessageListlist');
  let newestFirst = false, chronologySource = list ? 'message-list-order-unverified' : 'dom-order';
  if (list) {
    const style = getComputedStyle(list);
    let verticallyFlipped = false;
    try { verticallyFlipped = style.transform !== 'none' && new DOMMatrix(style.transform).d < 0; } catch {}
    newestFirst = verticallyFlipped || style.flexDirection === 'column-reverse';
    if (newestFirst) chronologySource = verticallyFlipped ? 'message-list-vertical-transform' : 'message-list-column-reverse';
  }
  for (const node of nodes) {
    if (!node.matches('[data-e2e="msg-item-content"]')) { timestamp = node.getAttribute('datetime') || clean(node.textContent) || timestamp; continue; }
    const box = node.closest('.messageMessageBoxmessageBox,[data-e2e="message-row"]') || node;
    // 2026-11-28 主人定：群聊消息行会渲染发送者昵称（.MessageBoxMessageTitleavatarName），私聊没有这个节点。
    // 这里只多读一个字段，私聊仍为 null，不改消息指纹语义（chat-message.mjs 的 messageFingerprint 不动）。
    const senderNode = node.querySelector('.MessageBoxMessageTitleavatarName')
      ?? node.closest('.messageMessageBoxcontentBox,.MessageBoxMessagecontentBox,[data-e2e="message-content-box"]')?.querySelector('.MessageBoxMessageTitleavatarName')
      ?? box.querySelector('.MessageBoxMessageTitleavatarName');
    const senderName = senderNode ? (clean(senderNode.innerText || senderNode.textContent) || null) : null;
    const rectNow = node.getBoundingClientRect();
    const dialogRect = document.querySelector('[data-e2e="im-dialog"]')?.getBoundingClientRect();
    // 私信 DOM：我方消息的行带 isFromMe 类（MessageItemTextisFromMe / MessageBoxContentisFromMe），
    // 分享卡片偶尔两种类都不带，补一条几何兜底：气泡右缘明显越过面板中线、又不占满宽度 ⇒ 我方。
    const fromMe = Boolean(node.closest('.MessageBoxContentisFromMe,.messageMessageBoxisFromMe,[class*="isFromMe"],[data-direction="outgoing"]'))
      || Boolean(dialogRect && rectNow.right > dialogRect.x + dialogRect.width / 2 + 40 && rectNow.width < dialogRect.width * 0.72);
    const direction = fromMe ? 'outgoing' : box.matches('.messageMessageBoxmessageBox,[data-e2e="message-row"]') ? 'incoming' : 'unknown';
    tops.push(rectNow.top);
    const textNode = node.querySelector('.MessageItemTextcontainer,[data-e2e="message-text"]');
    const emoji = node.querySelector('.MessageItemEmojiemojiBox');
    const share = node.querySelector('.MessageItemShareAwemecontainer');
    const kind = textNode ? 'text' : emoji ? 'emoji' : share ? 'video' : 'unsupported';
    const text = textNode ? clean(textNode.innerText || textNode.textContent) : '';
    let media = null;
    if (emoji) {
      const images = [...emoji.querySelectorAll('img')].map(image => ({ src: image.currentSrc || image.getAttribute('src') || '', label: clean(image.getAttribute('alt') || image.getAttribute('aria-label') || image.getAttribute('title')) || null }));
      const label = clean(emoji.getAttribute('aria-label') || emoji.getAttribute('title')) || images.map(image => image.label).filter(Boolean).join(' ') || null;
      media = { type: 'emoji', label, images, requiresVisual: true, understandingScope: 'single-message-image' };
    }
    if (share) {
      let url = null, videoId = null;
      for (const link of share.querySelectorAll('a[href]')) {
        try { const candidate = new URL(link.getAttribute('href'), location.href); const match = /^\/video\/(\d+)\/?$/.exec(candidate.pathname);
          if (candidate.protocol === 'https:' && /^(?:www\.)?douyin\.com$/.test(candidate.hostname) && match) { videoId = match[1]; url = `https://www.douyin.com/video/${videoId}`; break; }
        } catch {}
      }
      const title = clean(share.querySelector('.MessageItemShareAwemetitle,.MessageItemShareAwemedesc,[data-e2e="shared-video-title"]')?.textContent) || null;
      const author = clean(share.querySelector('.MessageItemShareAwemeauthorName,[data-e2e="shared-video-author"]')?.textContent) || null;
      const cover = share.querySelector('.MessageItemShareAwemeawemeContainer,img:not(.MessageItemShareAwemephotosTag):not(.MessageItemShareAwemeauthorAvatar)');
      media = { type: 'shared-work', videoId, url, title, author, isPhotoGallery: Boolean(share.querySelector('.MessageItemShareAwemephotosTag')),
        images: cover ? [{ src: cover.currentSrc || cover.getAttribute('src') || '', label: clean(cover.getAttribute('alt')) || null }] : [],
        requiresVisual: true, understandingScope: 'card-cover-and-dom-metadata', publicUrlSource: url ? 'dom-link' : null, canResolveByOpeningCard: true };
    }
    const indexNode = node.closest('[data-index]');
    const rawOrder = indexNode?.getAttribute('data-index');
    const order = rawOrder !== null && rawOrder !== undefined && /^\d+$/.test(rawOrder) ? Number(rawOrder) : null;
    const nativeId = box.getAttribute('data-message-id') || box.getAttribute('data-msg-id') || node.getAttribute('data-message-id') || null;
    const ownTimestamp = box.getAttribute('data-sent-at') || box.getAttribute('data-timestamp') || node.getAttribute('data-sent-at');
    const ownTimeNode = box.querySelector('.MessageBoxTimetimeLayout,time');
    const ownTime = ownTimeNode?.getAttribute('datetime') || clean(ownTimeNode?.textContent);
    // 2026-10-30：倒序列表里也退回分组时间标签——「昨天 14:45」「刚刚」就写在分隔条上。
    // 原来这里对 newestFirst 直接给 null，日期证据就永远是 unknown，判定永远过不去。
    const dated = ownTimestamp || ownTime || timestamp || null;
    messages.push({ nativeId, direction, sender: direction, senderName, text, kind, media, timestamp: ownTimestamp || timestamp, order, domIndex: order, domPosition: messages.length, orderMode: list ? 'relative' : 'absolute',
      dateEvidence: { raw: dated || timestamp || '', kind: datedKind(dated), source: ownTimestamp ? 'message-attribute' : ownTime ? 'message-time' : !newestFirst ? 'group-label' : 'unverified-group-label' },
      failed: Boolean(box.querySelector('[class*="sendFail"],[class*="SendFail"],[data-e2e="message-failed"]')),
      pending: Boolean(box.querySelector('[class*="sending"],[class*="Sending"],[data-e2e="message-pending"]')),
      // 2026-11-28 实测：同一个人连续发言时抖音会隐藏头像与昵称（.messageMessageBoxstackLayoutHideAvatar），
      // 这类行没有 .MessageBoxMessageTitleavatarName。群聊读取时据此「向上继承」最近一个发送者。
      hiddenSender: Boolean(box.querySelector('.messageMessageBoxstackLayoutHideAvatar')) });
  }
  const emptyTodayVerified = messages.length === 0 && [...(root?.querySelectorAll('[data-e2e="empty-conversation"],[class*="empty" i]') ?? [])].some(element => visible(element) && /^今天(?:还)?(?:暂无|没有|尚无)消息[。！!\s]*$/.test(clean(element.textContent)));
  const latestEndVerified = emptyTodayVerified || newestFirst && messages.some(message => message.domIndex === 0);
  if (list) messages.forEach(message => { message.latestEndVerified = latestEndVerified; });
  // 私信 DOM：DOM 里消息是「新→旧」排列（第 0 条在最下、y 最大），
  // 而原来的 newestFirst 只认列表容器的 transform/column-reverse；私信列表没有那种容器，
  // 顺序判断反了 → 「最后一条是我方」永远不成立，消息其实已送达却记成 delivery-uncertain。
  // 现在直接用行坐标定序：最后一条比第一条更靠上 ⇒ DOM 是新→旧。
  if (tops.length > 1 && tops[tops.length - 1] < tops[0] - 4) { newestFirst = true; chronologySource = 'dom-geometry'; }
  if (newestFirst) {
    messages.reverse();
    let previousTime = null;
    messages.forEach((message, index) => { message.order = index; message.timestamp ??= previousTime; previousTime = message.timestamp; });
  }
  const loading = [...(root?.querySelectorAll('[class*="loading"],[class*="Loading"],[aria-busy="true"]') ?? [])].some(visible);
  const historyStartVerified = [...(root?.querySelectorAll('[data-e2e="history-start"],[class*="no-more-tip"],[class*="noMoreTip"]') ?? [])].some(element => visible(element) && /没有更多消息|暂无更多消息|已显示全部消息/.test(clean(element.textContent)));
  return { displayName, avatar, messages, loading, latestEndVerified, emptyTodayVerified, historyStartVerified, observedAt: new Date().toISOString(), chronology: list && !newestFirst && !emptyTodayVerified ? 'unknown' : 'oldest-first', chronologySource, sourceDomOrder: newestFirst ? 'newest-first' : list ? 'unknown' : 'oldest-first' };
}

export function readChatIdentityDom() {
  const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight && s.visibility !== 'hidden' && s.display !== 'none'; };
  const headers = [...document.querySelectorAll('[data-e2e="im-dialog"] .StackLayoutStackChatHeaderuser,[data-e2e="im-dialog"] [data-e2e="chat-header"]')].filter(visible);
  const header = headers.length === 1 ? headers[0] : null;
  const src = header?.querySelector('img')?.getAttribute('src');
  let avatar = ''; try { avatar = new URL(src, location.href).pathname.replace(/~[^/]*/g, '').replace(/\/[0-9]+x[0-9]+\//g, '/'); } catch {}
  return { displayName: header?.querySelector('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]')?.textContent.trim(), avatar };
}

// 会话列表去重：抖音同一批会话会被重复渲染成几十条同名行，且每行原生 id 都不一样。
// 按昵称归一化分组（去零宽字符/空白/大小写/标点差异），每组只保留一行；组内优先保留已在白名单里的那条。
export function dedupeContactRows(rawRows, preferredIds = new Set()) {
  const clean = value => String(value || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  const keyOf = value => clean(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') || clean(value);
  const convOf = row => `conv:${hash(row.nativeId ? `native:${row.nativeId}` : `${row.displayName}\0${row.avatar}`)}`;
  const groups = new Map();
  for (const raw of rawRows) {
    const displayName = clean(raw?.displayName);
    if (!displayName) continue;
    const row = { ...raw, displayName };
    const key = keyOf(displayName);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const kept = [];
  for (const list of groups.values()) kept.push(list.find(row => preferredIds.has(convOf(row))) ?? list[0]);
  return kept;
}

export class ChatBrowser {
  constructor({ source = 'api-chat', controller } = {}) {
    if (!['api-chat', 'dsh-chat'].includes(source)) throw new TypeError('私信入口须为 api-chat 或 dsh-chat。');
    this.controller = controller ?? new BrowserController({ source });
    // 共用观看那个 controller 时不要关它（关掉等于把整个抖音标签页关了）。
    this.sharedController = Boolean(controller);
    this.contacts = new Map();
    this.following = null;
    this.identities = new MessageIdentityTracker();
    this.mediaResources = new Map();
  }
  // 自主观看是否正在占用同一个标签页（锁文件 + 进程存活）。私信轮询不该在它跑的时候暂停视频。
  watchRoundActive() {
    try {
      const stateDir = this.controller?.limits?.()?.stateDir;
      if (!stateDir) return false;
      const owner = JSON.parse(fs.readFileSync(path.join(stateDir, 'watch-loop.lock'), 'utf8'));
      if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return false;
      try { process.kill(owner.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
    } catch { return false; }
  }
  async dialog(page, signal) {
    stop(signal);
    // 2026-10-24 主人报「看完视频就再也播不动」的根因：这里原来挂了一个永久的 play 拦截器，
    // 私信面板关掉以后视频仍然一播就被 pause，自主观看下一次就判「作品被暂停」。
    // 现在只在没有自主观看时暂停一次，不挂永久监听；关面板时由 restorePage 收拾干净。
    // 2026-10-25：这句暂停是给“手动开面板别让推荐流跑走”用的，但它在分享视频播放期间也可能命中，
    // 实测会把刚点开的分享视频按停（主人看到“播一下又停”）。私信只读 DOM，不需要暂停视频，干脆不做。
    const flags = await page.evaluate(readChatBlockers);
    if (flags.loginRequired || flags.verificationRequired) return { ...flags, blocked: true };
    if (!await page.locator('[data-e2e="im-dialog"]').isVisible().catch(() => false)) {
      let entry = page.locator('[data-e2e="im-entry"]');
      const entryVisible = () => entry.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true).catch(() => false);
      if (!await entryVisible()) {
        // 2026-12-01：在搜索页/作品页上「消息」入口有时不渲染，先回首页再找，别直接判没有入口。
        await page.goto(HOME, { waitUntil: 'domcontentloaded' }).catch(() => {});
        entry = page.locator('[data-e2e="im-entry"]');
        if (!await entryVisible()) throw new Error('没有找到抖音消息入口。');
      }
      // 2026-10-25：推荐流在放视频时，铺满的 <video> 会挡住「消息」入口的指针事件，
      // Playwright 的 click 点 10 秒也点不到，接着三个联系人全被 pause（实测 06:37:58）。
      // 先正常点一次，被挡就直派发 DOM click（React 的 onClick 照样接得住）。
      try { await entry.click({ timeout: 8_000 }); }
      catch { await entry.evaluate(element => { const target = element.querySelector('[data-e2e="something-button"]') || element; target.click(); }).catch(() => {}); }
      await page.locator('[data-e2e="im-dialog"]').waitFor({ state: 'visible', timeout: 15_000 }).catch(() => { throw new Error('私信面板没有打开（消息入口被视频挡住，DOM 点击也没生效）。'); });
    }
    stop(signal);
    return { ...flags, blocked: false };
  }
  // 读完/发完把私信面板关掉：面板盖着推荐流时，自主观看会把整轮判成「页面需要手动处理」。
  async restorePage(page) {
    if ((this._panelHold || 0) > 0) return;
    try {
      await page.evaluate(() => {
        if (typeof window.__deepseekChatPauseVideo === 'function') { document.removeEventListener('play', window.__deepseekChatPauseVideo, true); window.__deepseekChatPauseVideo = null; }
      }).catch(() => {});
      const close = page.locator('.StackLayoutStackTitleBarcloseImPage:visible');
      if (await close.count().catch(() => 0)) await close.last().click({ timeout: 2000 }).catch(() => {});
      await page.waitForFunction(() => {
        const visible = element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
        return ![...document.querySelectorAll('[data-e2e="im-dialog"]')].some(visible);
      }, undefined, { timeout: 3000 }).catch(() => {});
    } catch { /* 关不上不影响已经读到的结果 */ }
  }
  async verifyFollowing(page, signal) {
    // 本人的关注名单仅在首次发现联系人时核对；后续新增联系人不会进入服务的固定白名单。
    await page.goto(HOME, { waitUntil: 'domcontentloaded' });
    const my = page.locator('a').filter({ has: page.locator('span').filter({ hasText: /^我的$/ }) });
    await my.waitFor({ state: 'visible', timeout: 10_000 });
    const href = await my.getAttribute('href');
    const target = new URL(href, HOME);
    if (target.hostname !== 'www.douyin.com' || !target.pathname.startsWith('/user/')) throw new Error('本人的关注入口不符合当前网页约定。');
    await page.goto(target.href, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-e2e="user-info-follow"]').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(800);
    stop(signal);
    // 2026-10-31：改版后点「关注」有时把名单开在**新标签页**，原来只在当前页找，永远找不到。
    // 这里两条路都走：等 popup（新标签页），没有 popup 就读当前页；读不到再点一次，最多三次。
    let rows = [];
    for (let attempt = 0; attempt < 3 && !rows.length; attempt += 1) {
      stop(signal);
      const popupPromise = page.waitForEvent('popup', { timeout: 4000 }).catch(() => null);
      await page.locator('[data-e2e="user-info-follow"]').click({ timeout: 5000 }).catch(() => {});
      const popup = await popupPromise;
      const view = popup || page;
      if (popup) {
        await popup.waitForLoadState('domcontentloaded').catch(() => {});
        await popup.waitForTimeout(1200);
      }
      await view.locator('[data-e2e="user-fans-container"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
      rows = await view.evaluate(readFollowingRows).catch(() => []);
      if (!rows.length) rows = await page.evaluate(readFollowingRows).catch(() => []);
      if (popup) await popup.close().catch(() => {});
    }
    if (!rows.length) throw new Error('本人的关注列表未就绪，未确认联系人关系。');
    this.following = rows;
    await page.goto(HOME, { waitUntil: 'domcontentloaded' });
    await this.dialog(page, signal);
  }
  // 2026-10-25 主人定：轮询先看右上角「消息」入口上的红数字，0 就不开面板。
  // 只读，不点开私信页；拿不准（入口没渲染/数字不是数字）就返回 count:null，让调用方照旧全读，宁慢勿漏。
  unreadCount() {
    return this.controller.withPage(async page => page.evaluate(() => {
      const entry = document.querySelector('[data-e2e="im-entry"]');
      if (!entry) return { ok: false, count: null, raw: null };
      const badge = entry.querySelector('.semi-badge-count');
      const raw = (badge?.textContent || '').trim();
      if (!raw) return { ok: true, count: 0, raw: '' };
      const match = /^(\d{1,4})\+?$/.exec(raw);
      return { ok: true, count: match ? Number(match[1]) : null, raw };
    }), {});
  }
  // 2026-10-25 主人报「反复关掉又再拉开」：一次轮询里要读/发好几步，每一步 readConversation 都会
  // 在 finally 里 restorePage 关一次面板。holdPanel() 期间不关门，最后由调用方 closePanel() 收一次。
  holdPanel() { this._panelHold = (this._panelHold || 0) + 1; }
  releasePanel() { this._panelHold = Math.max(0, (this._panelHold || 0) - 1); }
  // 只看角标、一个会话都不读的时候，别把面板留在页面上（挡住推荐流会让自主观看判 needs_user）。
  closePanel() {
    return this.controller.withPage(async (page) => { await this.restorePage(page); return { ok: true }; }, {});
  }
  async contactList(page, signal) {
    const flags = await this.dialog(page, signal);
    if (flags.blocked) return { ...flags, contacts: [] };
    await page.locator('[data-e2e="im-dialog"] [data-e2e="conversation-item"]').first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});
    if (this.following?.length === 2) await page.waitForFunction(() => document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="conversation-item"]').length >= 2, undefined, { timeout: 5000 }).catch(() => {});
    const rawRows = await page.evaluate(readContactDom);
    // 2026-10-25：同一批会话被 DOM 重复渲染时会出现几十条同名行（设置页那次 17 个「测试用小猫」）。
    // 旧写法只看原生 id，可同一人每次渲染的 id 都不一样，去重等于没做；现在先按昵称归一化分组，
    // 组内优先保留「已在白名单里」的那条，这样勾选状态不会因为换了条 id 而错位。
    const rows = dedupeContactRows(rawRows, this.preferredContactIds ?? new Set());
    const identities = rows.map(row => `conv:${hash(row.nativeId ? `native:${row.nativeId}` : `${row.displayName}\0${row.avatar}`)}`);
    if (new Set(identities).size !== identities.length || rows.some(row => !row.displayName || (!row.nativeId && !row.avatar))) throw new Error('联系人身份不完整或存在歧义，已停止读取会话。');
    const contacts = [];
    const marks = [];
    this.contacts.clear();
    for (const [index, row] of rows.entries()) {
      const id = identities[index];
      const matching = this.following?.filter(item => item.displayName === row.displayName && item.mutual) ?? [];
      const uniqueName = rows.filter(item => item.displayName === row.displayName).length === 1;
      const followed = matching.length === 1 && uniqueName ? true : null;
      const contact = { id, displayName: row.displayName, name: row.displayName, unread: row.unread, followed, isGroup: row.isGroup ? true : followed ? false : null,
        relationshipEvidence: followed ? { source: 'self-follow-list', label: '相互关注', matchedBy: 'unique-display-name', accountIdCrossChecked: false } : null };
      this.contacts.set(id, { ...contact, avatar: row.avatar });
      contacts.push(contact);
      marks.push({ index, id });
    }
    // 2026-10-30 主人报「读私信又卡住」：原写法逐行 nth(index).evaluate()，每行一次往返；locator 解析
    // 不到时默认等 30 秒，一行失败会把整串拖成几分钟，读一次会话能卡到时间超时。改成一次 evaluate
    // 按 DOM 顺序批量打标记，行为和结果都不变（标记只是给 select() 找行的锚点），失败照旧不影响读取。
    try {
      await page.evaluate(list => {
        const nodes = [...document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="conversation-item"]')];
        for (const item of list) nodes[item.index]?.setAttribute('data-deepseek-chat-id', item.id);
      }, marks);
    } catch { /* 标记失败不影响读取 */ }
    return { ...flags, contacts };
  }
  listContacts({ signal, verifyFollowing = this.following === null, preferredIds = [] } = {}) {
    this.preferredContactIds = new Set(Array.isArray(preferredIds) ? preferredIds : []);
    return this.controller.withPage(async page => {
      const initial = await this.dialog(page, signal);
      if (initial.blocked) return { ...initial, contacts: [] };
      if (verifyFollowing) await this.verifyFollowing(page, signal);
      return this.contactList(page, signal);
    }, { signal });
  }
  // 群聊白名单：只有登记在这里的群 ID 才允许 select({allowGroups:true})。默认空集 = 一个群都不读。
  setGroupAllowlist(ids = []) {
    this.groupAllowlist = new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.trim()) : []);
    return this.groupAllowlist;
  }
  // 只读会话列表里的群，不打开、不读正文；id 与 listContacts 同源（conv:sha256）。
  listGroups({ signal, verifyFollowing = false, preferredIds = [] } = {}) {
    this.preferredContactIds = new Set(Array.isArray(preferredIds) ? preferredIds : []);
    return this.controller.withPage(async page => {
      const initial = await this.dialog(page, signal);
      if (initial.blocked) return { ...initial, groups: [] };
      if (verifyFollowing) await this.verifyFollowing(page, signal);
      const listed = await this.contactList(page, signal);
      if (listed.blocked) return { ...listed, groups: [] };
      const groups = [...this.contacts.values()]
        .filter(item => item.isGroup === true)
        .map(item => ({ id: item.id, displayName: item.displayName, isGroup: true }));
      return { ...listed, groups };
    }, { signal });
  }
  // 2026-11-28：私信入口保持原样（第 4 个参数缺省时群聊一律拒绝）；
  // 只有显式传 { allowGroups:true } 且 id 在 setGroupAllowlist() 登记的群白名单里，才允许打开群会话。
  async select(page, recipientId, signal, options = {}) {
    if (typeof recipientId !== 'string' || !/^conv:[a-f0-9]{64}$/.test(recipientId)) throw new TypeError('需要已发现的精确联系人 ID。');
    const flags = await this.contactList(page, signal);
    if (flags.blocked) return { flags };
    const contact = this.contacts.get(recipientId);
    if (!contact) throw new Error('指定联系人已变化，已停止操作。');
    if (contact.isGroup === true && !(options.allowGroups === true && this.groupAllowlist?.has(recipientId) === true)) throw new Error('指定会话属于群聊，未在群聊白名单内，已停止操作。');
    const row = page.locator(`[data-e2e="conversation-item"][data-deepseek-chat-id="${recipientId}"]`);
    if (await row.count() !== 1) throw new Error('指定会话不是唯一匹配，已停止操作。');
    const current = await page.evaluate(readChatIdentityDom);
    if (!sameConversationName(current.displayName, contact.displayName, contact.isGroup === true)) {
      // 2026-11-28：面板里已经开着一个会话时，会话列表虽然还在 DOM 里（rect 也正常），但被聊天页盖住，
      // 直接点行完全无效——必须先点左上角返回键回到列表，再点行。真实元素在 im-dialog 里，旧选择器
      // [data-stack-layer="chat"] 一个都匹配不到，等于从没点过返回（这就是启动 10 秒超时的真正原因）。
      const back = page.locator('[data-e2e="im-dialog"] .StackLayoutStackTitleBarbackBtn, [data-stack-layer="chat"] .StackLayoutStackTitleBarbackBtn');
      if (await back.count().catch(() => 0) >= 1) {
        const bb = await back.first().boundingBox().catch(() => null);
        if (bb) await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2, { delay: 60 }).catch(() => {});
        else await back.first().click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(900);
        await this.contactList(page, signal);
      }
      // 2026-11-28 主人报「抖音私信叫了不回」，第二条根因：会话行用 Playwright click 与 DOM click 都点不亮，
      // 实测只有按真实坐标 page.mouse.click 才能切会话（DOM click 对 React 行完全无效，点完标题不变→等 10s 超时→启动失败）。
      // 现在：坐标点击优先，DOM+指针事件兜底，每次点完只等 4 秒，最多 3 轮。
      const want = { displayName: contact.isGroup === true ? normalizeConversationName(contact.displayName) : contact.displayName, isGroup: contact.isGroup === true };
      const headerMatches = () => page.waitForFunction(expected => {
        const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth; };
        const headers = [...document.querySelectorAll('[data-e2e="im-dialog"] .StackLayoutStackChatHeaderuser,[data-e2e="im-dialog"] [data-e2e="chat-header"]')].filter(visible);
        if (headers.length !== 1) return false;
        const header = headers[0];
        const name = header.querySelector('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]')?.textContent.trim();
        const normalize = value => String(value ?? '').replace(/[\s\u2000-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/[(（]\d{1,4}[)）]$/, '');
        return expected.isGroup ? normalize(name) === expected.displayName : name === expected.displayName;
      }, want, { timeout: 4000 }).then(() => true).catch(() => false);
      let switched = await headerMatches();
      for (let attempt = 0; attempt < 3 && !switched; attempt += 1) {
        const box = await row.boundingBox().catch(() => null);
        if (box && box.width > 4) await page.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40)).catch(() => {});
        await page.waitForTimeout(350);
        switched = await headerMatches();
        if (switched) break;
        await row.evaluate(element => {
          const rect = element.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + Math.min(rect.height / 2, 40);
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
        }).catch(() => {});
        await page.waitForTimeout(400);
        switched = await headerMatches();
      }
      await page.waitForTimeout(300);
    }
    const identity = await page.evaluate(readChatIdentityDom);
    // 2026-10-24：头像链接带签名、每次可能不同，不能拿它当身份。身份以 data-deepseek-chat-id 为准，
    // 这里只核对标题（昵称）；头像不一致只记下来，不再中止。群聊按归一化标题比对。
    if (!sameConversationName(identity.displayName, contact.displayName, contact.isGroup === true)) throw new Error('会话标题回读与联系人不一致，已停止操作。');
    stop(signal);
    return { contact, flags };
  }
  async stableConversation(page, contact, signal) {
    let previous;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      stop(signal);
      const current = await page.evaluate(readConversationDom);
      // 群头像链接可能随成员变化刷新，群聊只核对（归一化后的）标题；私聊仍按原约定核对标题和头像。
      if (!sameConversationName(current.displayName, contact.displayName, contact.isGroup === true) || (!contact.isGroup && current.avatar !== contact.avatar)) throw new Error('读取前会话身份发生变化。');
      const signature = JSON.stringify(current.messages);
      if (!current.loading && previous === signature) return current;
      previous = current.loading ? undefined : signature;
      await page.waitForTimeout(150);
    }
    throw new Error('指定会话的消息列表仍在加载或变化，未确认正文快照。');
  }
  publicMessages(recipientId, rawRows) {
    const rows = rawRows.map(row => {
      if (!row.media) return row;
      const { images = [], ...media } = row.media;
      const resources = images.filter(image => image.src).map(image => {
        const ref = `media:${hash(image.src.startsWith('data:') ? image.src : (() => { try { return new URL(image.src).pathname; } catch { return image.src; } })())}`;
        this.mediaResources.set(ref, { src: image.src, label: image.label ?? null, recipientId });
        return { resourceRef: ref, label: image.label ?? null };
      });
      return { ...row, media: { ...media, imageCount: resources.length, resources } };
    });
    const identified = this.identities.identify(recipientId, rows);
    return identified.map(row => row.media?.type === 'shared-work' ? { ...row, media: { ...row.media,
      safeOpenSelector: `[data-deepseek-message-id="${row.id}"] .MessageItemShareAwemecontainer` } } : row);
  }
  async markMessages(page, messages) {
    await page.evaluate(mapping => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight && s.visibility !== 'hidden' && s.display !== 'none'; };
      const header = [...document.querySelectorAll('[data-e2e="im-dialog"] .StackLayoutStackChatHeaderuser,[data-e2e="im-dialog"] [data-e2e="chat-header"]')].filter(visible);
      const root = header.length === 1 ? header[0].closest('.StackLayoutpagespageRoot,[data-e2e="chat-page"]') : null;
      const nodes = [...(root?.querySelectorAll('[data-e2e="msg-item-content"]') ?? [])];
      if (nodes.length !== mapping.length || new Set(mapping.map(item => item.domPosition)).size !== nodes.length) throw new Error('消息窗口已经改变。');
      for (const item of mapping) {
        if (!Number.isSafeInteger(item.domPosition) || item.domPosition < 0 || item.domPosition >= nodes.length) throw new Error('消息 DOM 位置不可核对。');
        nodes[item.domPosition].setAttribute('data-deepseek-message-id', item.id);
      }
    }, messages.map((message, index) => ({ id: message.id, domPosition: message.domPosition ?? index })));
  }
  readConversation(recipientId, { allowed = false, signal } = {}) {
    if (allowed !== true) return Promise.reject(new Error('读取正文需要这个指定联系人的明确授权。'));
    return this.controller.withPage(async page => {
      try {
        const { contact, flags } = await this.select(page, recipientId, signal);
        if (flags.blocked) return { ...flags, conversation: null, contact: null, messages: [] };
        const raw = await this.stableConversation(page, contact, signal);
        if (raw.displayName !== contact.displayName || raw.avatar !== contact.avatar) throw new Error('读取前会话身份发生变化。');
        const { avatar, ...publicContact } = contact;
        const messages = this.publicMessages(recipientId, raw.messages);
        await this.markMessages(page, messages);
        return { ...flags, conversation: { id: contact.id, displayName: contact.displayName }, contact: publicContact,
          messages, dayEvidence: { observedAt: raw.observedAt, latestEndVerified: raw.latestEndVerified, chronology: raw.chronology, historyStartVerified: raw.historyStartVerified, emptyTodayVerified: raw.emptyTodayVerified } };
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  // 群聊只读入口：打开白名单里的群，回读群名与最近 limit 条消息（含 senderName）。
  // 任何一步发现身份不符就抛错，不返回"大概"的消息。
  openGroup(groupId, { signal } = {}) {
    if (typeof groupId !== 'string' || !/^conv:[a-f0-9]{64}$/.test(groupId)) return Promise.reject(new TypeError('需要已发现的精确群 ID。'));
    return this.controller.withPage(async page => {
      try {
        const { contact, flags } = await this.select(page, groupId, signal, { allowGroups: true });
        return { ok: true, blocked: Boolean(flags?.blocked), group: { id: contact.id, displayName: contact.displayName, isGroup: true } };
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  readGroup(groupId, { limit = 15, signal } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return Promise.reject(new RangeError('读取群消息条数须在 1 到 100 之间。'));
    return this.controller.withPage(async page => {
      try {
        const { contact, flags } = await this.select(page, groupId, signal, { allowGroups: true });
        if (flags?.blocked) return { ...flags, messages: [], group: null };
        const raw = await this.stableConversation(page, contact, signal);
        // 群聊列表标题不带成员数、聊天区标题带（「示例群聊」vs「示例群聊(7)」），归一化后比对。
        if (!sameConversationName(raw.displayName, contact.displayName, true)) throw new Error('读取前群名称发生变化。');
        // 抖音对「同一人连续发言」不重复渲染昵称：这类行 senderName 为 null 且 hiddenSender=true，
        // 这里只在紧邻上一条也是 incoming 时向上继承最近昵称，绝不跨过我方消息乱认人。
        let lastSender = null, lastDirection = null;
        const decorated = raw.messages.map((message, index) => {
          let senderName = message.senderName ?? null;
          let senderNameSource = senderName ? 'dom' : null;
          if (!senderName && message.hiddenSender && message.direction === 'incoming' && lastDirection === 'incoming' && lastSender) {
            senderName = lastSender;
            senderNameSource = 'inherited';
          }
          if (message.direction === 'outgoing') lastSender = null;
          else if (senderName) lastSender = senderName;
          lastDirection = message.direction;
          return {
            direction: message.direction,
            senderName,
            senderNameSource,
            text: message.text ?? '',
            kind: message.kind ?? 'text',
            order: message.order ?? message.domPosition ?? index,
            timestamp: message.timestamp ?? null,
            failed: Boolean(message.failed),
            pending: Boolean(message.pending),
          };
        });
        const messages = decorated.slice(-limit);
        return { ok: true, blocked: false, group: { id: contact.id, displayName: contact.displayName, headerName: raw.displayName ?? null, isGroup: true }, messages, observedAt: raw.observedAt };
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  // 群聊发送：用聊天区 contenteditable + Enter；发送后必须回读到一致的 outgoing 原文，否则抛错由调用方停用该群。
  sendInConversation(groupId, text, { signal } = {}) {
    if (typeof text !== 'string' || !text.trim() || [...text].length > 500) return Promise.reject(new TypeError('群回复须为 1 到 500 字的非空文字。'));
    const expected = text.trim();
    return this.controller.withPage(async page => {
      let editor;
      try {
        const { contact, flags } = await this.select(page, groupId, signal, { allowGroups: true });
        if (flags?.blocked) return { sent: false, text: expected, reason: '群会话未打开（登录或验证）。' };
        editor = page.locator('.messageMessageInputcontent [contenteditable="true"],[data-e2e="msg-input"] [contenteditable="true"],[data-e2e="group-msg-input"] [contenteditable="true"]');
        if (await editor.count() !== 1) throw new Error('没有唯一的群聊文字输入框。');
        await editor.click({ timeout: 5000 });
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.type(expected, { delay: 15 });
        await page.keyboard.press('Enter');
        for (let attempt = 0; attempt < 24; attempt += 1) {
          stop(signal);
          const current = await page.evaluate(readConversationDom);
          const last = current.messages.at(-1);
          if (last && last.direction === 'outgoing' && (last.text || '').trim() === expected) {
            return { sent: true, confirmed: true, text: expected, group: { id: contact.id, displayName: contact.displayName, isGroup: true } };
          }
          await page.waitForTimeout(250);
        }
        throw new Error('群消息发送后没有回读到一致的 outgoing 原文。');
      } catch (error) {
        // 没发出去时把本次写入的草稿清掉，别留一条半成品挡住下一次。
        try {
          if (editor) {
            await editor.evaluate(element => { element.textContent = ''; element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); });
          }
        } catch { /* 草稿没清掉也不影响抛错 */ }
        throw error;
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  captureMessage(recipientId, messageId, { allowed = false, signal } = {}) {
    if (allowed !== true) return Promise.reject(new Error('查看画面需要这个指定联系人的明确授权。'));
    if (typeof messageId !== 'string' || !/^msg:[a-f0-9]{64}$/.test(messageId)) return Promise.reject(new TypeError('需要已读取的精确消息 ID。'));
    return this.controller.withPage(async page => {
      try {
      const { contact, flags } = await this.select(page, recipientId, signal);
      if (flags.blocked) return { ...flags, frames: [], imageStatus: '登录或验证画面未采集。' };
      const raw = await this.stableConversation(page, contact, signal);
      const messages = this.publicMessages(recipientId, raw.messages);
      const message = messages.find(item => item.id === messageId);
      if (!message?.media || message.unsupported) throw new Error('该消息没有已识别的表情或分享作品画面。');
      await this.markMessages(page, messages);
      const frame = page.locator(`[data-e2e="im-dialog"] [data-deepseek-message-id="${messageId}"]`).locator('.MessageItemEmojiemojiBox,.MessageItemShareAwemecontainer');
      if (await frame.count() !== 1) throw new Error('没有唯一的指定消息画面。');
      const current = await page.evaluate(readChatIdentityDom);
      const protectedScreen = await page.evaluate(readChatBlockers);
      if (protectedScreen.loginRequired || protectedScreen.verificationRequired) return { ...protectedScreen, frames: [], imageStatus: '登录或验证画面未采集。' };
      if (current.displayName !== contact.displayName || current.avatar !== contact.avatar) throw new Error('截取画面前会话身份发生变化。');
      stop(signal);
      const rectangle=await frame.boundingBox();
      const viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
      if(!rectangle) throw new Error('指定消息画面目前不可见，未采集。');
      const clip={x:Math.max(0,rectangle.x),y:Math.max(0,rectangle.y),width:Math.min(viewport.width,rectangle.x+rectangle.width)-Math.max(0,rectangle.x),height:Math.min(viewport.height,rectangle.y+rectangle.height)-Math.max(0,rectangle.y)};
      if(clip.width<2||clip.height<2) throw new Error('指定消息不在当前视口内，未采集其他区域。');
      const unobstructed=await frame.evaluate(element=>{const r=element.getBoundingClientRect(),x=Math.max(1,Math.min(innerWidth-1,r.x+r.width/2)),y=Math.max(1,Math.min(innerHeight-1,r.y+r.height/2));return element.contains(document.elementFromPoint(x,y));});
      if(!unobstructed) throw new Error('指定消息被其他界面遮挡，未采集。');
      // 倒转的虚拟列表不能依赖 locator 的自动滚动稳定等待；只截取当前消息的可见矩形。
      const data = await page.screenshot({ type:'jpeg',quality:70,clip,timeout:5000 });
      const afterRectangle=await frame.boundingBox();
      if(!afterRectangle||['x','y','width','height'].some(key=>Math.abs(afterRectangle[key]-rectangle[key])>1)) throw new Error('截图期间指定消息位置改变，画面已丢弃。');
      const afterIdentity=await page.evaluate(readChatIdentityDom);
      const afterProtection=await page.evaluate(readChatBlockers);
      if(afterProtection.loginRequired||afterProtection.verificationRequired) return {...afterProtection,frames:[],imageStatus:'截图期间出现登录或验证，本次画面已丢弃。'};
      if(afterIdentity.displayName!==contact.displayName || afterIdentity.avatar!==contact.avatar) throw new Error('截图期间会话身份发生变化，画面已丢弃。');
      const afterRaw=await this.stableConversation(page,contact,signal);
      const afterMessages=this.publicMessages(recipientId,afterRaw.messages);
      const afterMessage=afterMessages.find(item=>item.id===messageId);
      const mediaIdentity=value=>JSON.stringify([value?.sender,value?.kind,value?.text,value?.media?.type,value?.media?.resources,value?.media?.label,value?.media?.title,value?.media?.videoId]);
      if(!afterMessage || mediaIdentity(afterMessage)!==mediaIdentity(message)) throw new Error('截图期间指定消息发生变化，画面已丢弃。');
      return { ...flags, conversation: { id: recipientId, displayName: contact.displayName }, messageId,
        media: message.media, understandingScope: message.media.understandingScope,
        frames: [{ mimeType: 'image/jpeg', data: data.toString('base64') }], imageStatus: '已采集指定消息的实际画面，尚需支持图像的模型读取。' };
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  openSharedVideo(recipientId, messageId, { allowed = false, signal, expectedCard } = {}) {
    if (allowed !== true) return Promise.reject(new Error('打开分享作品需要这个指定联系人的明确授权。'));
    if (typeof messageId !== 'string' || !/^msg:[a-f0-9]{64}$/.test(messageId)) return Promise.reject(new TypeError('需要已读取的精确消息 ID。'));
    return this.controller.withPage(async page => {
      try {
      const { contact, flags } = await this.select(page, recipientId, signal);
      if (flags.blocked) return { ...flags, opened: false };
      const raw = await this.stableConversation(page, contact, signal);
      const messages = this.publicMessages(recipientId, raw.messages);
      const candidates = expectedCard ? messages.filter(item => item.direction === 'incoming'
        && item.media?.type === 'shared-work' && item.media.author === expectedCard.author
        && item.media.resources?.some(resource => resource.resourceRef === expectedCard.coverRef)) : [];
      if (expectedCard && candidates.length !== 1) throw new Error('作品卡的方向、作者或封面无法唯一核对。');
      const message = expectedCard ? candidates[0] : messages.find(item => item.id === messageId);
      if (message?.media?.type !== 'shared-work') throw new Error('该消息不是已识别的分享作品卡片。');
      if (message.media.url) return { ...flags, opened: false, videoId: message.media.videoId, url: message.media.url, source: 'dom-link' };
      await this.markMessages(page, messages);
      const card = page.locator(`[data-e2e="im-dialog"] ${message.media.safeOpenSelector}`);
      if (await card.count() !== 1) throw new Error('没有唯一的指定分享卡片。');
      const beforeUrl = new URL(page.url());
      const beforeId = /^\/video\/(\d+)\/?$/.exec(beforeUrl.pathname)?.[1] || beforeUrl.searchParams.get('modal_id') || null;
      const pop = page.waitForEvent('popup', { timeout: 2500 }).catch(() => null);
      stop(signal);
      const parentSource = this.controller.source?.startsWith('dsh') ? 'dsh' : 'api';
      const decision = this.controller.limits().beforeAction(parentSource, 'douyin_open_video');
      if (!decision.allowed) throw new Error(decision.reason || '当前时间不允许打开分享作品。');
      let popup, target = page;
      try {
        await card.click();
        popup = await pop;
        target = popup ?? page;
        if (popup) await popup.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        await target.waitForFunction(({ beforeId, newPopup }) => {
          const observed = new URL(location.href);
          const id = /^\/video\/(\d+)\/?$/.exec(observed.pathname)?.[1] || observed.searchParams.get('modal_id');
          return /^\d+$/.test(id || '') && (newPopup || id !== beforeId);
        }, { beforeId, newPopup: Boolean(popup) }, { timeout: 5000 }).catch(() => {});
        const observed = new URL(target.url());
        const id = /^\/video\/(\d+)\/?$/.exec(observed.pathname)?.[1] || observed.searchParams.get('modal_id');
        if (observed.protocol !== 'https:' || !/^(?:www\.)?douyin\.com$/.test(observed.hostname) || !/^\d+$/.test(id || '')) return { ...flags, opened: true, videoId: null, url: null, reason: '实际打开页面没有可核实的公开作品 ID。' };
        if (!popup && id === beforeId) return { ...flags, opened: true, videoId: null, url: null, reason: '点击后没有核实新的作品页面，未采用原详情页的作品 ID。' };
        return { ...flags, opened: true, videoId: id, url: `https://www.douyin.com/video/${id}`, source: 'actual-opened-page-url', isPhotoGallery: message.media.isPhotoGallery };
      } finally {
        if (!popup) { popup = await pop; if (popup) target = popup; }
        // 2026-10-25 主人实测：手动点卡片，详情/浮层里的视频是**自动播放**的。
        // 这里原来会把它按暂停，导致后面三次采样都是 t=4.03 同一帧。现在不再动播放状态。
        if (popup) await popup.close().catch(() => {});
      }
      } finally { await this.restorePage(page); }
    }, { signal });
  }
  sendMessage(recipientId, message, { allowed = false, expectedMessageIds, expectedMessageContent, signal: parentSignal, authorize, followUp = false } = {}) {
    if (allowed !== true) return Promise.reject(new Error('发送需要这个指定联系人的明确授权。'));
    if (typeof message !== 'string' || !message.trim() || [...message].length > 1000) return Promise.reject(new TypeError('发送内容须为 1 到 1000 字的非空文字。'));
    if (authorize !== undefined && (typeof authorize !== 'function' || typeof authorize.beginDispatch !== 'function')) return Promise.reject(new TypeError('主动问候需要本机许可检查和最终短输入控制。'));
    const interrupt = new AbortController(), signal = AbortSignal.any([interrupt.signal, ...(parentSignal ? [parentSignal] : [])]);
    const authorized = async phase => { stop(signal); if (authorize && await authorize({ phase, recipientId }) !== true) throw new Error('主动问候许可已撤回，未继续发送。'); stop(signal); };
    return this.controller.withPage(async page => {
      await authorized('prepare');
      const { contact, flags } = await this.select(page, recipientId, signal);
      if (flags.blocked) return { ...flags, confirmed: false, deliveryUncertain: false };
      const before = await page.evaluate(readConversationDom);
      const initialMessages = this.publicMessages(recipientId, before.messages);
      const expected = expectedMessageIds ?? initialMessages.map(item => item.id);
      const contentOf = messages => messages.map(item => ({ id: item.id, fingerprint: messageFingerprint(item) }));
      const expectedContent = expectedMessageContent ?? contentOf(initialMessages);
      // 2026-10-24 21:35：以前这里要求「整窗消息 id + 指纹」与调用方读到的完全一致。实测抖音消息行没有稳定原生 id，
      // 同一句「回我」重复十几条时窗口重叠无法唯一对齐，每次读都会重新分配 id → 永远「水位已变化」、一条都发不出去。
      // 现在只守住真正重要的三条：会话身份对、没有方向不明的消息、对方最后一条还是新消息（可选）。
      const tailOf = messages => messages.slice(-8);
      const tailSignature = messages => JSON.stringify(tailOf(messages).map(item => [item.direction, messageFingerprint(item)]));
      if (!Array.isArray(expected) || !Array.isArray(expectedContent) || initialMessages.some(item => item.direction === 'unknown')) return { confirmed: false, deliveryUncertain: false, reason: '私信会话状态不明，未填写或发送回复。' };
      const replyWithState = Array.isArray(expectedMessageIds) || Array.isArray(expectedMessageContent);
      if (replyWithState && !followUp && initialMessages.length && initialMessages.at(-1).direction !== 'incoming') return { confirmed: false, deliveryUncertain: false, reason: '对方最后一条不是新消息，未发送。' };
      const baselineTail = tailSignature(initialMessages);
      const outgoingBefore = initialMessages.filter(item => item.direction === 'outgoing').length;
      const outgoingSameBefore = initialMessages.filter(item => item.direction === 'outgoing' && readableDraft(item.text || '') === readableDraft(message)).length;
      let beforeBody = '';
      const receipt = { conversation: { id: contact.id, displayName: contact.displayName }, contact: { id: contact.id, name: contact.displayName } };
      const editor = page.locator('[data-e2e="im-dialog"] [data-e2e="msg-input"] [contenteditable="true"]');
      if (await editor.count() !== 1) throw new Error('没有唯一的私信文字输入框。');
      if (await editor.locator('img,video,audio,[data-slate-void="true"]').count()) throw new Error('当前会话已有图片或语音草稿，已停止发送以保留原内容。');
      const staleDraft = readableDraft(await editor.innerText());
      // 中止过一次的上一次回复会以草稿留在输入框里（截图里那条 [草稿] [自动回复]…）。
      // 直接改 textContent 清不掉 Slate 的内部状态，fill 会变成"再追加一份"，所以用真键盘全选删除再复核。
      if (staleDraft && !staleDraft.startsWith('[自动回复]')) throw new Error('当前会话已有别人的草稿，已停止发送以保留原内容。');
      if (staleDraft) {
        await editor.click({ timeout: 3000 }).catch(() => {});
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.waitForTimeout(150);
        const left = readableDraft(await editor.innerText());
        if (left) throw new Error(`旧草稿没能清掉（还剩 ${left.length} 字），未发送。`);
      }
      let clicked = false, monitoring = false, monitor, polling, releaseDispatch;
      const witnessId = `chat-${hash(`${recipientId}:${Date.now()}:${Math.random()}`)}`;
      try {
        // 2026-11-28：抖音会把它自己的草稿押回输入框，实测出现「旧草稿+新回复」拼成 78 字、
        // 与 48 字的回复对不上，于是发送前检查失败、对方永远收不到。改成：清空→写入→回读，不一致再来，最多 3 轮。
        const writeDraft = async () => {
          await editor.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(120);
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await page.waitForTimeout(200);
          if (readableDraft(await editor.innerText().catch(() => ''))) {
            await editor.evaluate((element) => { element.textContent = ''; element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); }).catch(() => {});
            await page.waitForTimeout(150);
          }
          await editor.evaluate((element) => element.focus()).catch(() => {});
          try { await page.keyboard.insertText(message); }
          catch { await editor.evaluate((element, value) => { element.textContent = value; element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })); }, message).catch(() => {}); }
          await page.waitForTimeout(200);
          return readableDraft(await editor.innerText().catch(() => ''));
        };
        let draftNow = '';
        for (let attempt = 0; attempt < 3; attempt += 1) {
          draftNow = await writeDraft();
          if (draftNow === readableDraft(message)) break;
          await page.waitForTimeout(250);
        }
        stop(signal);
        const ready = await page.evaluate(readConversationDom);
        // 2026-10-24 21:45：失败信息带上具体差在哪一步，免得又只能看到一句"不一致"。
        if (ready.displayName !== contact.displayName) throw new Error(`发送前会话标题不一致（读到「${ready.displayName || '空'}」，应为「${contact.displayName}」）。`);
        if (draftNow !== readableDraft(message)) throw new Error(`发送前输入文字回读不一致（读到 ${draftNow.length} 字，应为 ${readableDraft(message).length} 字：${JSON.stringify(draftNow.slice(0, 40))}）。`);
        const readyMessages = this.publicMessages(recipientId, ready.messages);
        // 只比对"有没有人插话"和方向；不再比对整窗 id（会随虚拟列表重排而变）。
        if (readyMessages.some(item => item.direction === 'unknown')) throw new Error('填写回复期间出现方向不明的消息，未点击发送。');
        if (replyWithState && tailSignature(readyMessages) !== baselineTail && readyMessages.length > initialMessages.length && readyMessages.at(-1)?.direction !== 'incoming') throw new Error('填写回复期间会话被切换，未点击发送。');
        const escaped = contact.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const targetPage = page.locator('.StackLayoutpagespageRoot,[data-e2e="chat-page"]').filter({ has: page.locator('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]').filter({ hasText: new RegExp(`^${escaped}$`) }) });
        const send = targetPage.locator('.e2e-send-msg-btn,[data-e2e="send-msg-btn"]');
        if (await send.count() !== 1) throw new Error('没有唯一的指定会话发送按钮。');
        await send.evaluate((button, token) => {
          const entries = window.__deepseekChatInputs ??= Object.create(null), entry = { dispatched: false };
          const witness = event => { if (event.isTrusted && (event.target === button || button.contains(event.target))) entry.dispatched = true; };
          document.addEventListener('click', witness, true);
          entry.cleanup = () => document.removeEventListener('click', witness, true); entries[token] = entry;
        }, witnessId);
        const inputDispatched = () => page.evaluate(token => window.__deepseekChatInputs?.[token]?.dispatched === true, witnessId);
        const checkPendingInput = async () => {
          if (clicked && await inputDispatched()) return;
          await authorized('monitor');
          if (await editor.count() !== 1 || await send.count() !== 1 || readableDraft(await editor.innerText()) !== readableDraft(message)) throw new Error('等待期间发送按钮或草稿发生变化，未发送。');
          const current = await page.evaluate(readConversationDom), blockers = await page.evaluate(readChatBlockers);
          if (blockers.loginRequired || blockers.verificationRequired || current.displayName !== contact.displayName || current.avatar !== contact.avatar) throw new Error('等待期间会话身份或页面许可发生变化，未发送。');
          const messages = this.publicMessages(recipientId, current.messages);
          if (messages.some(item => item.direction === 'unknown')) throw new Error('等待期间出现方向不明的消息，未发送。');
          stop(signal);
        };
        monitoring = true;
        monitor = setInterval(() => { if (polling || !monitoring) return; polling = checkPendingInput().catch(async error => { if (monitoring && !await inputDispatched().catch(() => false)) interrupt.abort(error); }).finally(() => { polling = null; }); }, 40);
        await checkPendingInput();
        await send.click({ trial: true, timeout: 3000 });
        stop(signal); await checkPendingInput(); await authorized('before-click');
        if (await inputDispatched()) throw new Error('等待期间已发生发送输入，未再点击一次。');
        if (authorize) { releaseDispatch = await authorize.beginDispatch(); if (typeof releaseDispatch !== 'function') throw new Error('最终输入控制没有返回可释放的许可。'); }
        // 2026-11-28 借鉴 dsh-douyin-life-plus：抖音的发送按钮对程序点击完全无响应（按钮可见、未禁用、点击不报错），
        // 而把焦点放回输入框按 Enter 一定能发出去。改成「Enter 优先、按钮兜底」；同时先停掉 40ms 的等待监视，
        // 它会在草稿被清空后抛「草稿发生变化」，把已经发出去的消息记成不确定。
        monitoring = false; clearInterval(monitor); stop(signal);
        beforeBody = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, '')).catch(() => '');
        clicked = true;
        await editor.evaluate(element => element.focus()).catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
        await page.waitForTimeout(900);
        if (readableDraft(await editor.innerText().catch(() => ''))) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await send.click({ timeout: 1500, noWaitAfter: true }).catch(() => {});
            await page.waitForTimeout(500);
            if (await inputDispatched()) break;
            if (!readableDraft(await editor.innerText().catch(() => ''))) break;
          }
        }
        releaseDispatch?.(); releaseDispatch = null;
        let cleared = !readableDraft(await editor.innerText().catch(() => ''));
        let dispatchNote = '';
        if (!cleared) {
          // 按钮与 Enter 都可能没被网页接住，但也不能就此判死——实测出现过「网页其实收下了、这里却抛错」。
          await page.waitForTimeout(1200);
          cleared = !readableDraft(await editor.innerText().catch(() => ''));
          if (!cleared) dispatchNote = '没有核对到发送输入，草稿仍在输入框';
        }
        monitoring = false; clearInterval(monitor); stop(signal);
        // 2026-11-28 借鉴 dsh-douyin-life-plus 的验收：发送前记下「这句话我方出现过几次」与整页正文，
        // 发送后只要出现次数变多、或整页正文里新出现这句，就算发出去了。原来要求「最后一条是我方且正文完全一致」，
        // 一旦列表顺序判断出错就永远不成立（对方收到了却记成 delivery-uncertain）。
        const expectedText = readableDraft(message);
        for (let attempt = 0; attempt < 24; attempt += 1) {
          const after = await page.evaluate(readConversationDom);
          if (after.displayName !== contact.displayName || after.avatar !== contact.avatar) return { ...receipt, confirmed: false, deliveryUncertain: true, reason: '发送后会话发生变化，未再次发送。' };
          const messages = this.identities.identify(recipientId, after.messages);
          const hits = messages.filter(item => item.direction === 'outgoing' && readableDraft(item.text || '') === expectedText);
          if (hits.some(item => item.failed)) return { ...receipt, confirmed: false, deliveryUncertain: true, reason: '网页显示发送失败，未自动重试。' };
          if (hits.length > outgoingSameBefore) return { ...receipt, confirmed: true, messageId: hits.at(-1)?.id ?? null, deliveryUncertain: false };
          stop(signal);
          await page.waitForTimeout(400);
        }
        if (expectedText) {
          const body = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, '')).catch(() => '');
          if (body.includes(expectedText) && !beforeBody.includes(expectedText)) return { ...receipt, confirmed: true, messageId: 'body-text', deliveryUncertain: false };
        }
        return { ...receipt, confirmed: false, deliveryUncertain: true, reason: `未取得新发出消息的界面回读${dispatchNote ? '（' + dispatchNote + '）' : ''}，未自动重试。` };
      } catch (error) {
        // 2026-11-28：不再只在「没点击」时清理——点击失败或结果未确认时，输入框里往往还留着整段回复，
        // 下次发送就会把它和新内容拼成一条发出去（已真实发生过）。这里无条件尝试清理，内部仍只清与本次内容完全一致的文字。
        await editor.evaluate((element,own)=>{
          // 只清除本次写入的完整回复；用户已改动的草稿保留。
          const readable=value=>value.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,'').trim();
          if(readable(element.innerText)===readable(own)) {
            element.textContent='';
            element.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'deleteContentBackward'}));
          }
        },message).catch(()=>{});
        // 2026-10-24：原来把真实原因吞成一句「检查未通过」，日志里查不出到底卡在哪一步。
        const detail = String(error?.message || error || '').replace(/\s+/g, ' ').slice(0, 120);
        return { ...receipt, confirmed: false, deliveryUncertain: clicked, reason: clicked ? `发送动作已尝试但结果不确定（${detail || '原因不详'}），未自动重试。` : `发送前检查未通过（${detail || '原因不详'}），未点击发送。` };
      } finally {
        monitoring = false; clearInterval(monitor); releaseDispatch?.();
        await page.evaluate(token => { const entry = window.__deepseekChatInputs?.[token]; entry?.cleanup(); if (window.__deepseekChatInputs) delete window.__deepseekChatInputs[token]; }, witnessId).catch(() => {});
        await this.restorePage(page);
      }
    }, { signal });
  }
  async close() { if (!this.sharedController) await this.controller.close(); }
}
