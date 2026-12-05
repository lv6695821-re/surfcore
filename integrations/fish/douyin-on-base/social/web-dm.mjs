// web-dm.mjs —— 抖音网页版私信/群聊收发（Playwright + 已登录的 Edge CDP）
// 背景：douyin-im 协议通道发送被服务端闸门拦（status=3 check=10509），网页版可正常发。
// 用法：
//   node web-dm.mjs read  "测试私聊"              读最近消息
//   node web-dm.mjs send  "测试私聊" "内容"       发送
//   node web-dm.mjs convs                     列会话
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from '../../douyin-agent/playwright-runtime.mjs';
import { ChatBrowser } from '../../douyin-agent/chat-browser.mjs';
import { douyinBrowserUrl, inspectDedicatedBrowser } from '../../douyin-agent/core.mjs';
import { createFishClient } from './surfcore-fish-client.mjs';
import { socialDir } from '../runtime.mjs';
import { detectImageExt } from '../../../../src/sticker-web.js';

// 同一时间只允许一个进程动私信面板：常驻轮询和网关/手动发送共用这个浏览器，
// 两边同时开关面板会互相踩（表现为「会话没打开」）。
const LOCK = path.join(socialDir, 'dm-op.lock');
const LOCK_STALE = 150000;
const CHAT_TAB = 'surfcore-fish-douyin-chat';
async function withLock(fn, waitMs = 120000) {
  fs.mkdirSync(socialDir, { recursive: true });
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(LOCK); break; } catch {
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_STALE) fs.rmdirSync(LOCK); } catch {}
      if (Date.now() - start > waitMs) throw new Error('抖音私信面板正被别的操作占着');
      await new Promise((r) => setTimeout(r, 700 + Math.random() * 700));
    }
  }
  try { return await fn(); } finally { try { fs.rmdirSync(LOCK); } catch {} }
}
const norm = (v) => String(v ?? '').replace(/[\s\u2000-\u200f\u2060-\u206f\ufeff]/g, '').replace(/[(（]\d{1,4}[)）]$/, '');
const CONVERSATION_LIST = '[data-e2e="im-dialog"] [data-e2e="conversation-item"]';
const CONVERSATION_BACK = '[data-e2e="im-dialog"] .StackLayoutStackTitleBarbackBtn, [data-stack-layer="chat"] .StackLayoutStackTitleBarbackBtn';

// Evaluated inside the authenticated browser. Douyin's virtual rows carry the
// private thread ID in React props even when the public DOM lacks ID attributes.
export function readNativePrivateEvidence({ name, expectedPeerId, discoverPeer = false, checkOpen = false, expectedIndex }) {
  const uid = value => typeof value === 'string' && /^[1-9]\d{4,24}$/.test(value) ? value : '';
  const isThread = value => typeof value === 'string' && /^0:1:[1-9]\d{4,24}:[1-9]\d{4,24}$/.test(value);
  const visible = element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
      && rect.left < innerWidth && rect.top < innerHeight && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const propsOf = function* (element, depth) {
    for (const key of Object.keys(element)) {
      if (!key.startsWith('__reactFiber$')) continue;
      for (let fiber = element[key], i = 0; fiber && i < depth; fiber = fiber.return, i += 1) {
        if (fiber.memoizedProps) yield fiber.memoizedProps;
      }
    }
  };
  const result = (identityReason, nativeIdentity = null) => ({ nativeIdentity, identityReason });
  const expected = uid(expectedPeerId);
  if ((!expected && !discoverPeer) || location.origin !== 'https://www.douyin.com') return result('not-configured');
  const accountIds = new Set();
  for (const anchor of document.querySelectorAll('a[href="/user/self"],a[href^="/user/self?"],a[href^="https://www.douyin.com/user/self"]')) {
    if (!visible(anchor) || new URL(anchor.href).pathname !== '/user/self') continue;
    for (const props of propsOf(anchor, 7)) {
      const account = uid(props.userInfo?.info?.uid);
      if (account) accountIds.add(account);
    }
  }
  if (accountIds.size !== 1) return result('browser-account-unverified');
  const [accountId] = accountIds;
  if (accountId === expected) return result('peer-is-browser-account');

  const dialog = document.querySelector('[data-e2e="im-dialog"]');
  const rows = [...(dialog?.querySelectorAll('[data-e2e="conversation-item"]') || [])];
  const matches = rows.filter(row => row.querySelector('.conversationConversationItemtitle,[data-e2e="conversation-name"]')?.textContent?.trim() === name);
  if (matches.length !== 1) return result('private-row-not-unique');
  const [row] = matches;
  if (expectedIndex !== undefined && rows[expectedIndex] !== row) return result('private-row-moved');
  if (row.querySelector('[class*="GroupAvatar"],[data-e2e="group-avatar"]')
      || !row.querySelector('.commonIMAvataravatarContainer') && row.querySelector('img')) return result('not-private');
  const nativeThreads = new Set();
  const domId = row.getAttribute('data-conversation-id');
  if (isThread(domId)) nativeThreads.add(domId);
  for (const props of propsOf(row, 8)) {
    if (isThread(props.virtualItem?.id)) nativeThreads.add(props.virtualItem.id);
  }
  if (nativeThreads.size !== 1) return result('browser-thread-unverified');
  const [conversationId] = nativeThreads;
  const [, , first, second] = conversationId.split(':');
  const peer = first === accountId ? second : second === accountId ? first : '';
  if (!peer || peer === accountId || (expected && expected !== peer)) {
    return result('browser-thread-peer-mismatch');
  }
  const nativeIdentity = { accountId, conversationId, senderId: peer, identityVerified: true };
  if (!checkOpen) return result('', nativeIdentity);

  const headers = [...dialog.querySelectorAll('.StackLayoutStackChatHeaderuser,[data-e2e="chat-header"]')].filter(visible);
  const header = headers.length === 1 ? headers[0] : null;
  const title = header?.querySelector('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]')?.textContent?.trim();
  const root = header?.closest('.StackLayoutpagespageRoot,[data-e2e="chat-page"],[data-stack-layer="chat"]');
  if (title !== name || !root) return result('open-conversation-unverified');
  // Visible bubbles must belong to the selected private conversation. Reject
  // any conflicting thread carried by the active header or message renderer.
  const bubbles = [...dialog.querySelectorAll('[data-e2e="msg-item-content"]')].filter(bubble => {
    const rect = bubble.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1 && getComputedStyle(bubble).visibility !== 'hidden';
  });
  if (bubbles.some(bubble => !root.contains(bubble))) return result('open-conversation-changed');
  const editors = [...dialog.querySelectorAll('[data-e2e="msg-input"] [contenteditable="true"]')].filter(visible);
  if (editors.length !== 1 || !root.contains(editors[0])) return result('open-conversation-editor-unverified');
  for (const source of [header, ...bubbles.slice(-3)]) {
    for (const props of propsOf(source, 8)) {
      const hints = [props.conversationId, props.conversation?.id, props.message?.conversationId, props.threadId];
      if (hints.some(thread => isThread(thread) && thread !== conversationId)) return result('open-conversation-changed');
    }
  }
  return result('', nativeIdentity);
}

const sameNativeIdentity = (a, b) => Boolean(a && b && ['accountId', 'conversationId', 'senderId'].every(field => a[field] === b[field]));

async function nativePrivateEvidence(page, name, options, checkOpen = false, expectedIndex) {
  const expectedPeerId = options.requiredIdentity?.senderId || options.expectedPeerId;
  if (options.conversationKind !== 'private' || !options.exact || (!expectedPeerId && !options.discoverPeer)) {
    return { nativeIdentity: null, identityReason: 'not-configured' };
  }
  return page.evaluate(readNativePrivateEvidence, { name, expectedPeerId, discoverPeer: options.discoverPeer === true, checkOpen, expectedIndex })
    .catch(() => ({ nativeIdentity: null, identityReason: 'browser-evidence-unavailable' }));
}

const PAGE_JS = {
  panelVisible: () => { const d = document.querySelector('[data-e2e="im-dialog"]'); const r = d && d.getBoundingClientRect(); return !!(r && r.width > 100 && r.height > 100); },
  convs: () => [...document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="conversation-item"]')].map((row, index) => {
    const lines = (row.innerText || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
    const box = row.getBoundingClientRect();
    const title = row.querySelector('.conversationConversationItemtitle,[data-e2e="conversation-name"]')?.textContent.trim();
    const hint = (row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title') || '').trim();
    const name = title && /^\d{6,}$/.test(title) && hint && !/^\d+$/.test(hint) ? hint : title || lines[0] || '';
    const isGroup = Boolean(row.querySelector('[class*="GroupAvatar"],[data-e2e="group-avatar"]'))
      || (!row.querySelector('.commonIMAvataravatarContainer') && Boolean(row.querySelector('img')));
    let conversationId = row.getAttribute('data-conversation-id') || row.getAttribute('data-conversation-short-id') || '';
    if (isGroup && !conversationId) {
      const ids = new Set();
      for (const key of Object.keys(row)) {
        if (!key.startsWith('__reactFiber$')) continue;
        for (let fiber = row[key], depth = 0; fiber && depth < 8; fiber = fiber.return, depth += 1) {
          const id = fiber.memoizedProps?.virtualItem?.id;
          if (typeof id === 'string' && /^[1-9]\d{9,24}$/.test(id)) ids.add(id);
        }
      }
      if (ids.size === 1) [conversationId] = ids;
    }
    return { name, conversationId, isGroup, index, preview: lines.slice(1).join(' | '), x: box.x + box.width / 2, y: box.y + box.height / 2, w: box.width, h: box.height };
  }),
  chatOpen: () => { const l = document.querySelector('[data-stack-layer="chat"]'); if (!l) return false; const r = l.getBoundingClientRect(); return r.width > 100; },
  header: () => {
    const visible = (element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0
        && box.left < innerWidth && box.top < innerHeight && style.visibility !== 'hidden';
    };
    const headers = [...document.querySelectorAll('[data-e2e="im-dialog"] .StackLayoutStackChatHeaderuser,[data-e2e="im-dialog"] [data-e2e="chat-header"]')].filter(visible);
    if (headers.length !== 1) return '';
    const title = headers[0].querySelector('.StackLayoutStackChatHeadertitle,[data-e2e="chat-title"]');
    return (title?.textContent || '').trim();
  },
  login: () => {
    const visible = element => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0
        && box.top < innerHeight && box.left < innerWidth && style.visibility !== 'hidden';
    };
    const blockers = [...document.querySelectorAll('[role="dialog"],[data-e2e*="login"],[class*="loginModal"],[class*="LoginModal"]')].filter(visible);
    if (blockers.some(element => /扫码登录|验证码登录|登录后即可|手机扫码登录|登录后才能/.test(element.innerText))) return 'login-required';
    if ([...document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="conversation-item"],[data-e2e="im-dialog"] [data-e2e="msg-input"]')].some(visible)) return 'logged-in';
    const personal = [...document.querySelectorAll('header a[href*="/user/self"],nav a[href*="/user/self"]')].filter(visible);
    return personal.some(element => /^(我|我的主页|个人主页)$/.test(element.textContent.trim())) ? 'logged-in' : 'unknown';
  },
  messages: () => {
    const nodes = [...document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="msg-item-content"]')];
    const owners = new Set();
    if (nodes.some(node => node.querySelector('.TextMessageTextmentionText'))) {
      for (const anchor of document.querySelectorAll('a[href="/user/self"],a[href^="/user/self?"],a[href^="https://www.douyin.com/user/self"]')) {
        if (new URL(anchor.href).pathname !== '/user/self') continue;
        for (const key of Object.keys(anchor)) {
          if (!key.startsWith('__reactFiber$')) continue;
          for (let fiber = anchor[key], depth = 0; fiber && depth < 7; fiber = fiber.return, depth += 1) {
            const id = fiber.memoizedProps?.userInfo?.info?.uid;
            if (typeof id === 'string' && /^[1-9]\d{4,24}$/.test(id)) owners.add(id);
          }
        }
      }
    }
    const selfId = owners.size === 1 ? [...owners][0] : '';
    const mentionsSelf = (node) => {
      if (!selfId || !node.querySelector('.TextMessageTextmentionText')) return false;
      for (const key of Object.keys(node)) {
        if (!key.startsWith('__reactFiber$')) continue;
        for (let fiber = node[key], depth = 0; fiber && depth < 9; fiber = fiber.return, depth += 1) {
          const mentioned = fiber.memoizedProps?.message?.mentionedUsers;
          if (Array.isArray(mentioned) && mentioned.includes(selfId)) return true;
        }
      }
      return false;
    };
    const rows = nodes.map((n) => {
      let row = n;
      for (let i = 0; i < 3 && row.parentElement; i += 1) row = row.parentElement;
      const r = row.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || getComputedStyle(n).visibility === 'hidden') return null;
      const sender = n.closest('.messageMessageBoxcontentBox,.MessageBoxMessagecontentBox,[data-e2e="message-content-box"]')?.querySelector('.MessageBoxMessageTitleavatarName')
        || row.querySelector('.MessageBoxMessageTitleavatarName');
      const identity = n.closest('[data-message-id],[data-msg-id]');
      const indexNode = n.closest('[data-index]');
      const rawOrder = indexNode?.getAttribute('data-index') || '';
      const timeNode = row.querySelector('.MessageBoxTimetimeLayout,time');
      const sentAt = row.getAttribute('data-sent-at') || row.getAttribute('data-timestamp') || timeNode?.getAttribute('datetime') || (timeNode?.textContent || '').trim();
      const timestamp = /^\d{13}$/.test(sentAt) ? Number(sentAt)
        : /^\d{10}$/.test(sentAt) ? Number(sentAt) * 1000
          : /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(sentAt) ? Date.parse(sentAt) : undefined;
      const nativeMessageId = identity?.getAttribute('data-message-id') || identity?.getAttribute('data-msg-id') || '';
      const fromMe = /isFromMe/.test(String(row.className)) || !!row.closest('[class*="isFromMe"]');
      const share = n.querySelector('.MessageItemShareAwemecontainer');
      // 抖音网页把上传的图片渲染成“文件名 + 文件大小”气泡，气泡里没有 img 元素。
      // 这类气泡仍是已发出的图片，不能按普通文本处理，否则发送后的回读会误报不确定。
      const fileName = ((n.innerText || '').match(/(?:^|\n)(fish_[a-f0-9]{16,64}\.(?:png|jpe?g|gif|webp))(?:\n|$)/i) || [])[1] || '';
      const imageFile = Boolean(fileName);
      let sharedWork = null;
      if (share) {
        const ids = new Set();
        for (const link of share.querySelectorAll('a[href]')) {
          try {
            const candidate = new URL(link.getAttribute('href'), location.href);
            const match = /^\/video\/([1-9]\d{9,29})\/?$/.exec(candidate.pathname);
            if (candidate.protocol === 'https:' && /^(?:www\.)?douyin\.com$/.test(candidate.hostname) && match) {
              ids.add(match[1]);
            }
          } catch {}
        }
        // The share card renderer carries the same work ID even when the card has no hyperlink.
        const rendererKey = Object.keys(share).find(key => key.startsWith('__reactFiber$'));
        let model;
        for (let fiber = share[rendererKey], depth = 0; fiber && depth < 8; fiber = fiber.return, depth += 1) {
          const parsed = fiber.memoizedProps?.message?.parsedContent;
          if (typeof parsed?.itemId !== 'string' || !/^[1-9]\d{9,29}$/.test(parsed.itemId)) continue;
          ids.add(parsed.itemId);
          model ??= parsed;
        }
        const videoId = ids.size === 1 ? [...ids][0] : '';
        const url = videoId ? `https://www.douyin.com/video/${videoId}` : '';
        const title = (share.querySelector('.MessageItemShareAwemetitle,.MessageItemShareAwemedesc,[data-e2e="shared-video-title"]')?.textContent || '').trim().slice(0, 160);
        const author = (share.querySelector('.MessageItemShareAwemeauthorName,[data-e2e="shared-video-author"]')?.textContent || '').trim().slice(0, 100);
        const cover = share.querySelector('.MessageItemShareAwemeawemeContainer,img:not(.MessageItemShareAwemephotosTag):not(.MessageItemShareAwemeauthorAvatar)');
        sharedWork = { videoId, url, title: title || (videoId && typeof model?.content_title === 'string' ? model.content_title.trim().slice(0, 160) : ''),
          author, cover: cover ? cover.currentSrc || cover.getAttribute('src') || '' : '',
          isPhotoGallery: Boolean(share.querySelector('.MessageItemShareAwemephotosTag')), identityConflict: ids.size > 1 };
      }
      return {
        text: (n.innerText || '').replace(/\u200b/g, '').trim(),
        nativeMessageId, timestamp: Number.isFinite(timestamp) ? timestamp : undefined,
        id: nativeMessageId || (rawOrder || sentAt
          ? 'dom:' + JSON.stringify([rawOrder, sentAt, (n.innerText || '').replace(/\u200b/g, '').trim(), (sender?.innerText || '').trim(), fromMe]) : ''),
        senderName: (sender?.innerText || '').trim(),
        atMe: Boolean(n.closest('[data-mention-me="true"],[data-is-mention-me="true"]') || n.querySelector('[data-mention-me="true"],[data-is-mention-me="true"]') || mentionsSelf(n)),
        fromMe,
        kind: share ? 'shared-work' : n.querySelector('audio') ? 'voice' : (n.querySelector('video') ? 'video' : (n.querySelector('img') || imageFile ? 'image' : 'text')),
        fileName,
        sharedWork,
        src: (() => { const v = n.querySelector('video,audio'); if (v) return v.currentSrc || v.src || ''; const i = share?.querySelector('.MessageItemShareAwemeawemeContainer,img:not(.MessageItemShareAwemephotosTag):not(.MessageItemShareAwemeauthorAvatar)') || n.querySelector('img'); return i ? (i.currentSrc || i.src || '') : ''; })(),
        href: (() => { const a = [...n.querySelectorAll('a[href]')].map((x) => x.href).find((h) => /\/video\/|v\.douyin\.com/.test(h)); return a || ''; })(),
        top: Math.round(r.top),
      };
    });
    return rows.filter(Boolean).sort((a, b) => a.top - b.top);
  },
  editorText: () => { const ed = document.querySelector('[data-e2e="msg-input"] [contenteditable="true"]'); return ed ? (ed.innerText || '').replace(/\u200b/g, '').trim() : null; },
};

export const readWebChatMessages = PAGE_JS.messages;

async function connect() {
  if (!await inspectDedicatedBrowser()) throw new Error('大肥鱼专用抖音浏览器不可用，请从 SurfCore 设置启动');
  const browser = await chromium.connectOverCDP(douyinBrowserUrl, { timeout: 20000 });
  try {
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('没有可用的抖音浏览器配置');
    let availablePage;
    for (const page of ctx.pages()) {
      if (new URL(page.url()).origin !== 'https://www.douyin.com') continue;
      const state = await page.locator('html').first().evaluate(() => ({
        label: window.name, panel: Boolean(document.querySelector('[data-e2e="im-dialog"]')),
        home: location.pathname === '/' && !new URL(location.href).searchParams.has('modal_id'),
      }), undefined, { timeout: 1000 }).catch(() => null);
      if (state?.label === CHAT_TAB) return { browser, page };
      if (!state?.label && (state?.panel || state?.home)) availablePage ??= page;
    }
    if (availablePage) {
      await availablePage.locator('html').first().evaluate(name => { window.name = name; }, CHAT_TAB, { timeout: 5000 });
      return { browser, page: availablePage };
    }
    const page = await ctx.newPage();
    try {
      await page.addInitScript(name => { window.name = name; }, CHAT_TAB);
      await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      return { browser, page };
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

export const openForLogin = () => withLock(async () => {
  const { browser, page } = await connect();
  try { await page.bringToFront(); }
  finally { await browser.close().catch(() => {}); }
});

export async function browserStatus() {
  let browser;
  try {
    // Attaching to the existing profile can take several seconds when multiple tabs are open.
    browser = await chromium.connectOverCDP(CDP, { timeout: 10_000 });
    const pages = browser.contexts().flatMap(context => context.pages()).filter(page => {
      try { return /(^|\.)douyin\.com$/.test(new URL(page.url()).hostname); }
      catch { return false; }
    });
    const states = await Promise.all(pages.map(async page => {
      try {
        const handle = await page.waitForFunction(() => document.readyState !== 'loading', undefined, { timeout: 1500 });
        await handle.dispose();
        return await page.evaluate(PAGE_JS.login);
      } catch {
        return 'unknown';
      }
    }));
    return { login: states.includes('logged-in') ? 'logged-in' : states.includes('login-required') ? 'login-required' : 'unknown' };
  } catch {
    return { login: 'unknown' };
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function ensurePanel(page) {
  if (await page.evaluate(PAGE_JS.panelVisible)) return true;
  await page.click('[data-e2e="im-entry"]', { timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 12; i += 1) {
    await page.waitForTimeout(400);
    if (await page.evaluate(PAGE_JS.panelVisible)) return true;
  }
  // 页面可能停在搜索页 / 登录墙 / 风控弹层上，消息入口是灰的 —— 回首页再试一次
  try {
    await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);
    if (await page.evaluate(PAGE_JS.panelVisible)) return true;
    await page.click('[data-e2e="im-entry"]', { timeout: 10000 }).catch(() => {});
    for (let i = 0; i < 15; i += 1) {
      await page.waitForTimeout(500);
      if (await page.evaluate(PAGE_JS.panelVisible)) return true;
    }
  } catch (e) {}
  return false;
}

async function backToList(page) {
  const back = page.locator(CONVERSATION_BACK).first();
  for (let i = 0; i < 3; i += 1) {
    if (!await page.evaluate(PAGE_JS.header)) return true;
    const box = await back.boundingBox({ timeout: 1200 }).catch(() => null);
    if (!box) return false;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay: 50 });
    await page.waitForTimeout(350);
    if (!await page.evaluate(PAGE_JS.header)) return true;
    await back.evaluate(element => element.click(), undefined, { timeout: 1200 }).catch(() => {});
    await page.waitForTimeout(350);
  }
  return !await page.evaluate(PAGE_JS.header);
}

export function selectConversation(items, name, { conversationId = '', conversationKind } = {}) {
  const compare = (value) => conversationKind === 'private' ? String(value ?? '').trim() : norm(value);
  const expected = compare(name);
  if (!expected) return null;
  const matches = items.filter((row) =>
    compare(row.name) === expected
    && (!conversationKind || row.isGroup === (conversationKind === 'group'))
    && (!conversationId || row.conversationId === conversationId));
  return matches.length === 1 && matches[0].w > 4 && matches[0].h > 4 ? matches[0] : null;
}

async function openConv(page, name, options = {}) {
  const { exact = false, conversationKind } = options;
  if (!(await ensurePanel(page))) throw new Error('消息面板打不开');
  if (exact) {
    const before = selectConversation(await page.evaluate(PAGE_JS.convs), name, options);
    const header = await page.evaluate(PAGE_JS.header);
    // Reuse the exact conversation already opened by the receive path.
    if (before && header && (conversationKind === 'private' ? header === before.name : norm(header) === norm(before.name))) {
      if (!options.expectedPeerId && !options.requiredIdentity && !options.discoverPeer) return before;
      const evidence = await nativePrivateEvidence(page, name, options, true, before.index);
      if (evidence.nativeIdentity && (!options.requiredIdentity || sameNativeIdentity(evidence.nativeIdentity, options.requiredIdentity))) {
        return { ...before, ...evidence };
      }
    }
  }
  if (!await backToList(page) && exact) throw new Error('抖音未能返回会话列表');
  let list = await page.evaluate(PAGE_JS.convs);
  for (let attempt = 0; exact && !selectConversation(list, name, options) && attempt < 4; attempt += 1) {
    await page.waitForTimeout(350);
    list = await page.evaluate(PAGE_JS.convs);
  }
  const matches = list.filter((c) => norm(c.name) === norm(name));
  const row = exact
    ? selectConversation(list, name, options)
    : matches[0] || list.find((c) => norm(c.name).includes(norm(name)));
  if (!row && exact) throw new Error('无法唯一核对抖音会话，已暂停这一轮');
  if (!row) throw new Error('会话列表里没有：' + name + '（现有：' + list.map((c) => c.name).join('、') + '）');
  if (exact) {
    const sameHeader = async () => {
      const title = await page.evaluate(PAGE_JS.header);
      return conversationKind === 'private' ? title === row.name : norm(title) === norm(row.name);
    };
    const finish = async (selected, before) => {
      if (!before.nativeIdentity) return { ...selected, ...before };
      const after = await nativePrivateEvidence(page, name, options, true);
      return sameNativeIdentity(before.nativeIdentity, after.nativeIdentity)
        ? { ...selected, ...after }
        : { ...selected, nativeIdentity: null, identityReason: after.identityReason || 'open-conversation-changed' };
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = selectConversation(await page.evaluate(PAGE_JS.convs), name, options);
      if (!current) throw new Error('抖音会话列表已变化，请重新读取');
      const item = page.locator(CONVERSATION_LIST).nth(current.index);
      const box = await item.boundingBox({ timeout: 1200 }).catch(() => null);
      if (box && box.width > 4 && box.height > 4) {
        const before = await nativePrivateEvidence(page, name, options, false, current.index);
        if (options.requiredIdentity && !sameNativeIdentity(before.nativeIdentity, options.requiredIdentity)) {
          return { ...current, nativeIdentity: null, identityReason: before.identityReason || 'browser-thread-peer-mismatch' };
        }
        await page.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40), { delay: 50 });
        for (let wait = 0; wait < 8; wait += 1) {
          await page.waitForTimeout(200);
          if (await sameHeader()) return finish(current, before);
        }
        if (!await backToList(page)) break;
        const fallback = selectConversation(await page.evaluate(PAGE_JS.convs), name, options);
        if (!fallback) throw new Error('抖音会话列表已变化，请重新读取');
        const fallbackEvidence = await nativePrivateEvidence(page, name, options, false, fallback.index);
        if (options.requiredIdentity && !sameNativeIdentity(fallbackEvidence.nativeIdentity, options.requiredIdentity)) {
          return { ...fallback, nativeIdentity: null, identityReason: fallbackEvidence.identityReason || 'browser-thread-peer-mismatch' };
        }
        await page.locator(CONVERSATION_LIST).nth(fallback.index).evaluate(element => {
          const box = element.getBoundingClientRect();
          const coords = { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + Math.min(box.height / 2, 40), button: 0 };
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new MouseEvent(type, coords));
        }, undefined, { timeout: 1200 }).catch(() => {});
        for (let wait = 0; wait < 8; wait += 1) {
          await page.waitForTimeout(200);
          if (await sameHeader()) return finish(fallback, fallbackEvidence);
        }
        if (!await backToList(page)) break;
      }
    }
    throw new Error('抖音会话标题回读不一致');
  }
  await page.mouse.click(row.x, row.y);
  await page.waitForTimeout(1800);
  if (!(await page.evaluate(PAGE_JS.chatOpen))) throw new Error('会话没打开：' + name);
  return row;
}

async function _sendImage(name, file, options = {}) {
  const { browser, page } = await connect();
  try {
    const selected = await openConv(page, name, options);
    if (options.requiredIdentity && !sameNativeIdentity(selected?.nativeIdentity, options.requiredIdentity)) {
      return { ok: false, superseded: true, reason: 'owner-identity-changed-before-image' };
    }
    const outImages = rows => rows.filter(row => row.fromMe && row.kind === 'image' && (row.src || row.fileName));
    const previous = await page.evaluate(PAGE_JS.messages);
    if (options.verify && !options.verify(previous)) return { ok: false, superseded: true, reason: 'image-request-expired' };
    const before = outImages(previous);
    const input = page.locator('[data-stack-layer="chat"] input.semi-upload-hidden-input').first();
    if ((await input.count()) === 0) throw new Error('这个会话没有图片上传入口');
    await options.beforePrepare?.();
    await input.setInputFiles(file, { timeout: 30000 });
    await page.waitForTimeout(1800);
    const confirmations = page.locator('.MsgInputSendFileModalbtnSure').filter({ visible: true });
    const sure = confirmations.first();
    if (options.requiredIdentity) {
      const checked = await nativePrivateEvidence(page, name, options, true);
      if (!sameNativeIdentity(checked.nativeIdentity, options.requiredIdentity) || (await confirmations.count()) !== 1) {
        return { ok: false, superseded: true, reason: 'owner-identity-changed-before-image-confirmation' };
      }
    }
    if (options.beforeDispatch) {
      const ready = await page.evaluate(PAGE_JS.messages);
      if ((await confirmations.count()) !== 1 || (options.verify && !options.verify(ready))) {
        return { ok: false, superseded: true, reason: 'image-confirmation-changed-before-dispatch' };
      }
      await options.beforeDispatch(ready);
      if (options.requiredIdentity) {
        const checked = await nativePrivateEvidence(page, name, options, true);
        if (!sameNativeIdentity(checked.nativeIdentity, options.requiredIdentity)) {
          return { ok: false, superseded: true, reason: 'owner-identity-changed-before-image-dispatch' };
        }
      }
      await sure.click({ timeout: 8000 });
    } else if ((await sure.count()) > 0) {
      await sure.click({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(800);
    } else {
      page.keyboard && (await page.keyboard.press('Enter').catch(() => {}));
    }
    let delivered = false;
    for (let i = 0; i < 25 && !delivered; i += 1) {
      await page.waitForTimeout(400);
      const now = outImages(await page.evaluate(PAGE_JS.messages));
      const existing = new Set(before.map(row => row.src || row.fileName).filter(Boolean));
      const after = now.at(-1);
      const matchingFile = after?.fileName === path.basename(file);
      const newSource = Boolean((after?.src || matchingFile)
        && !existing.has(after.src || after.fileName));
      if (options.beforeDispatch) {
        const knownId = Boolean(after?.id && before.some(row => row.id === after.id));
        delivered = Boolean((after?.src || matchingFile)
          && (newSource || (now.length > before.length && after.id && !knownId)));
      } else {
        delivered = now.length > before.length || newSource;
      }
    }
    if (!delivered) throw new Error('图片没发出去（没看到新的图片消息行）');
    if (options.requiredIdentity) {
      const checked = await nativePrivateEvidence(page, name, options, true);
      if (!sameNativeIdentity(checked.nativeIdentity, options.requiredIdentity)) throw new Error('图片发送后无法核对原私聊');
    }
    return { ok: true, before: before.length, header: await page.evaluate(PAGE_JS.header) };
  } finally { await browser.close().catch(() => {}); }
}

async function _listConversations() {
  const { browser, page } = await connect();
  try {
    await ensurePanel(page);
    await backToList(page);
    return await page.evaluate(PAGE_JS.convs);
  } finally { await browser.close().catch(() => {}); }
}

async function _readConversation(name, options) {
  const { browser, page } = await connect();
  try {
    const selected = await openConv(page, name, options);
    const header = await page.evaluate(PAGE_JS.header);
    const messages = await page.evaluate(PAGE_JS.messages);
    const identity = selected?.nativeIdentity
      ? await nativePrivateEvidence(page, name, options, true)
      : { nativeIdentity: null, identityReason: selected?.identityReason || 'not-configured' };
    if (identity.nativeIdentity && !sameNativeIdentity(identity.nativeIdentity, selected.nativeIdentity)) {
      return { header, messages, nativeIdentity: null, identityReason: 'open-conversation-changed' };
    }
    return { header, messages, ...identity };
  } finally { await browser.close().catch(() => {}); }
}

async function _sendMessage(name, text, options = {}) {
  const { browser, page } = await connect();
  try {
    const selected = await openConv(page, name, options);
    if (options.requiredIdentity && !sameNativeIdentity(selected?.nativeIdentity, options.requiredIdentity)) {
      return { ok: false, superseded: true, reason: 'owner-identity-changed-before-editor' };
    }
    const current = await page.evaluate(PAGE_JS.messages);
    if (options.verify && !options.verify(current)) return { ok: false, superseded: true, reason: 'inbound-changed-before-editor' };
    const before = current.filter((m) => m.fromMe && m.text.replace(/\s+/g, ' ').trim() === text.replace(/\s+/g, ' ').trim()).length;
    const editorReady = await page.evaluate(() => !!document.querySelector('[data-e2e="msg-input"] [contenteditable="true"]'));
    if (!editorReady) throw new Error('输入框没出来');
    await page.click('[data-e2e="msg-input"] [contenteditable="true"]', { timeout: 8000 }).catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    if (await page.evaluate(PAGE_JS.editorText)) {
      await page.evaluate(() => { const ed = document.querySelector('[data-e2e="msg-input"] [contenteditable="true"]'); if (ed) { ed.focus(); ed.textContent = ''; ed.dispatchEvent(new InputEvent('input', { bubbles: true })); } });
    }
    await page.keyboard.insertText(text).catch(async () => {
      await page.evaluate((value) => { const ed = document.querySelector('[data-e2e="msg-input"] [contenteditable="true"]'); ed.focus(); ed.textContent = value; ed.dispatchEvent(new InputEvent('input', { bubbles: true })); }, text);
    });
    await page.waitForTimeout(300);
    const draft = await page.evaluate(PAGE_JS.editorText);
    if (draft === null || draft === '') throw new Error('字没打进去');
    if (options.verify || options.beforeDispatch || options.requiredIdentity) {
      if (options.exact && norm(await page.evaluate(PAGE_JS.header)) !== norm(name)) return { ok: false, superseded: true, reason: 'header-changed' };
      const comparable = value => value.replace(/[\s\u200b]+/g, ' ').trim();
      if (comparable(draft) !== comparable(text)) return { ok: false, superseded: true, reason: 'editor-content-changed' };
      const ready = await page.evaluate(PAGE_JS.messages);
      const identity = options.requiredIdentity ? await nativePrivateEvidence(page, name, options, true) : null;
      const changedIdentity = options.requiredIdentity && !sameNativeIdentity(identity?.nativeIdentity, options.requiredIdentity);
      if (changedIdentity || options.verify && !options.verify(ready)) {
        if (!changedIdentity && await page.evaluate(PAGE_JS.editorText) === draft) {
          await page.keyboard.press('Control+A');
          await page.keyboard.press('Backspace');
        }
        return { ok: false, superseded: true, reason: changedIdentity ? 'owner-identity-changed-after-editor' : 'inbound-changed-after-editor' };
      }
      if (options.beforeDispatch && await options.beforeDispatch(ready) === false) {
        if (norm(await page.evaluate(PAGE_JS.header)) === norm(name) && await page.evaluate(PAGE_JS.editorText) === draft) {
          await page.keyboard.press('Control+A');
          await page.keyboard.press('Backspace');
        }
        return { ok: false, superseded: true, reason: 'unified-source-superseded' };
      }
      if (options.beforeDispatch && options.requiredIdentity) {
        const after = await nativePrivateEvidence(page, name, options, true);
        if (!sameNativeIdentity(after.nativeIdentity, options.requiredIdentity)
            || comparable(await page.evaluate(PAGE_JS.editorText) || '') !== comparable(text)) {
          return { ok: false, superseded: true, reason: 'owner-identity-or-draft-changed-before-dispatch' };
        }
      }
    }
    await page.keyboard.press('Enter');
    let delivered = false;
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(400);
      const after = (await page.evaluate(PAGE_JS.messages)).filter((m) => m.fromMe && m.text.replace(/\s+/g, ' ').trim() === text.replace(/\s+/g, ' ').trim()).length;
      if (after > before) { delivered = true; break; }
      const left = await page.evaluate(PAGE_JS.editorText);
      if (left === null || left === '') { await page.waitForTimeout(600); continue; }
    }
    return { ok: delivered, header: await page.evaluate(PAGE_JS.header), before, draft };
  } finally { await browser.close().catch(() => {}); }
}

export const listConversations = () => withLock(_listConversations);
export const readConversation = (name, options) => withLock(() => _readConversation(name, options));
async function _voiceText(name, options, targets = []) {
  const { browser, page } = await connect();
  try {
    const selected = await openConv(page, name, options);
    if (options.requiredIdentity && !sameNativeIdentity(selected.nativeIdentity, options.requiredIdentity)) {
      return { ok: false, error: '无法核对语音所属的原私聊' };
    }
    const [target] = targets;
    const matches = (await page.evaluate(PAGE_JS.messages)).filter(row => !row.fromMe && row.kind === 'voice'
      && (!target || row.src === target.src && (!target.id || target.id.startsWith('after-reply:') || row.id === target.id)));
    const source = target ? (matches.length === 1 ? matches[0].src : '') : matches.at(-1)?.src;
    if (!source) return { ok: false, error: '未找到触发消息里的语音' };
    const bytes = await fetchMedia(page, source, 8 * 1024 * 1024);
    if (!bytes) return { ok: false, error: '未取得抖音语音文件' };
    const { MediaAdapter } = await import('../../douyin-agent/media/index.mjs');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-douyin-voice-'));
    try {
      const file = path.join(directory, 'voice.m4a');
      fs.writeFileSync(file, bytes);
      return await new MediaAdapter().transcribeAudio({ source: file }, { signal: AbortSignal.timeout(45_000) });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  } finally { await browser.close().catch(() => {}); }
}

export async function describeSharedFrames(frames, { kind = 'video', channel = 'douyin-private', timeout = 25_000 } = {}) {
  if (!frames.length) return '';
  const result = await createFishClient(channel).describeMedia(kind, frames.slice(0, 3), {
    signal: AbortSignal.timeout(timeout),
  }).catch(() => null);
  return typeof result?.text === 'string' ? result.text.slice(0, 240) : '';
}

async function fetchMedia(page, value, limit) {
  let response;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
        || !/(^|\.)(douyin\.com|douyinpic\.com|douyincdn\.com|douyinvod\.com|byteimg\.com|bytecdn\.cn|bytevcloudcdn\.com)$/i.test(url.hostname)) return null;
    response = await page.request.get(url.href, { timeout: 15_000, maxRedirects: 0 });
    if (!response.ok() || Number(response.headers()['content-length']) > limit) return null;
    const bytes = await response.body();
    return bytes.length > 0 && bytes.length <= limit ? bytes : null;
  } catch {
    return null;
  } finally {
    await response?.dispose().catch(() => {});
  }
}

async function scrollChatToBottom(page) {
  try {
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-e2e="msg-item-content"]')];
      const last = rows[rows.length - 1];
      if (last) last.scrollIntoView({ block: 'end' });
    });
  } catch (e) {}
  await page.waitForTimeout(1200);
}

async function findTargetMedia(page, targets, kind) {
  return page.evaluate(({ targets, kind }) => {
    const sameSource = (left, right) => {
      try {
        const a = new URL(left);
        const b = new URL(right);
        return a.protocol === 'https:' && b.protocol === 'https:'
          ? a.pathname === b.pathname : a.href === b.href;
      } catch { return left === right; }
    };
    const nodes = [...document.querySelectorAll('[data-e2e="im-dialog"] [data-e2e="msg-item-content"]')];
    const rows = nodes.map((node) => {
      const identity = node.closest('[data-message-id],[data-msg-id]');
      const share = node.querySelector('.MessageItemShareAwemecontainer');
      const video = node.querySelector('video');
      const image = node.querySelector('img:not(.MessageItemShareAwemephotosTag):not(.MessageItemShareAwemeauthorAvatar)');
      const link = [...node.querySelectorAll('a[href]')].map(anchor => anchor.href).find(href => /\/video\/|v\.douyin\.com/.test(href)) || '';
      const title = (share?.querySelector('.MessageItemShareAwemetitle,.MessageItemShareAwemedesc,[data-e2e="shared-video-title"]')?.textContent || '').trim();
      return {
        node,
        id: identity?.getAttribute('data-message-id') || identity?.getAttribute('data-msg-id') || '',
        text: (node.innerText || '').replace(/\u200b/g, '').trim(),
        kind: share ? 'shared-work' : video ? 'video' : image ? 'image' : 'text',
        src: video ? video.currentSrc || video.src || '' : image ? image.currentSrc || image.src || '' : '',
        href: link,
        title,
        fromMe: Boolean(node.closest('[class*="isFromMe"]')),
      };
    }).filter(row => row.kind === kind || (kind === 'video' && row.kind === 'shared-work'));
    const matched = targets.flatMap(target => {
      const byId = target.id ? rows.filter(row => row.id === target.id) : [];
      if (byId.length) return byId;
      return rows.filter(row => row.kind === target.kind && row.text === String(target.text || '').trim()
        && (typeof target.fromMe !== 'boolean' || row.fromMe === target.fromMe)
        && (target.kind !== 'image' || !target.src || sameSource(row.src, target.src))
        && (!target.href || row.href === target.href)
        && (!target.sharedWork?.videoId || row.href.includes(target.sharedWork.videoId) || row.title === target.sharedWork.title)
        && (!target.sharedWork?.cover || sameSource(row.src, target.sharedWork.cover)));
    });
    const unique = [...new Set(matched.map(row => row.node))];
    if (unique.length !== 1) return { ok: false, error: unique.length ? '触发消息对应多条媒体，无法唯一核对' : '触发消息的媒体已不在当前视图中' };
    const row = rows.find(item => item.node === unique[0]);
    return { ok: true, id: row.id, kind: row.kind, text: row.text, src: row.src, href: row.href, title: row.title };
  }, { targets, kind });
}

async function observeSharedWork(page, name, card) {
  if (card.sharedWork.identityConflict) return { ok: false, error: '作品卡携带互相冲突的作品 ID' };
  let url = String(card?.sharedWork?.url || '');
  let match = /^https:\/\/www\.douyin\.com\/video\/(\d+)$/.exec(url);
  let detail = null;
  try {
    if (match && match[1] === String(card.sharedWork.videoId || '')) {
      detail = await page.context().newPage();
      await detail.goto(match[0], { waitUntil: 'domcontentloaded', timeout: 30000 });
    } else {
      const chat = new ChatBrowser({ source: 'api-chat' });
      try {
        await chat.controller.withPage(async chatPage => {
          const currentUrl = new URL(chatPage.url());
          if (currentUrl.pathname.startsWith('/video/') || currentUrl.searchParams.has('modal_id')) {
            await chatPage.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 12000 });
          }
        });
        const listed = await chat.listContacts({ verifyFollowing: false });
        const contacts = (listed.contacts || []).filter(contact => contact.displayName === name && contact.isGroup !== true);
        if (contacts.length !== 1) return { ok: false, error: '分享作品所在私聊没有唯一联系人记录' };
        const coverPath = value => {
          try { return new URL(value).pathname.replace(/~[^/]*/g, '').replace(/\/[0-9]+x[0-9]+\//g, '/'); }
          catch { return ''; }
        };
        const wantedCover = coverPath(card.src);
        if (!wantedCover) return { ok: false, error: '这张作品卡缺少可核对的封面' };
        let matches = [];
        for (let attempt = 0; attempt < 3 && !matches.length; attempt += 1) {
          const snapshot = await chat.readConversation(contacts[0].id, { allowed: true });
          matches = (snapshot.messages || []).flatMap(message => {
            if (message.direction !== 'incoming' || message.media?.type !== 'shared-work' || message.media.author !== card.sharedWork.author) return [];
            const cover = (message.media.resources || []).find(resource =>
              coverPath(chat.mediaResources.get(resource.resourceRef)?.src) === wantedCover);
            return cover ? [{ message, coverRef: cover.resourceRef }] : [];
          });
        }
        if (matches.length !== 1) return { ok: false, error: '现有抖音私信解析器无法唯一对应收到的作品卡' };
        const opened = await chat.openSharedVideo(contacts[0].id, matches[0].message.id, {
          allowed: true, expectedCard: { author: card.sharedWork.author, coverRef: matches[0].coverRef },
        });
        let videoId = opened?.videoId || '';
        if (!/^\d{10,30}$/.test(videoId)) return { ok: false, error: opened?.reason || '已打开卡片但没有核验到作品 ID' };
        url = `https://www.douyin.com/video/${videoId}`;
        match = /^https:\/\/www\.douyin\.com\/video\/(\d+)$/.exec(url);
        if (!match || match[1] !== videoId) return { ok: false, error: '现有解析器返回的作品链接与 ID 不匹配' };
        const current = await chat.controller.execute('douyin_open_video', { url });
        if (current.video?.id !== videoId || current.video?.author !== card.sharedWork.author) return { ok: false, error: '抖音详情页没有保持与收到的分享卡一致' };
        const observation = await chat.controller.execute('douyin_observe', { seconds: 3, frames: 3 });
        const frames = (observation.frames || []).filter(frame => frame.videoId === videoId).slice(0, 4).map(frame => ({ mime: frame.mimeType, data: frame.data }))
          .filter(frame => /^image\/(jpeg|png|webp)$/.test(frame.mime) && typeof frame.data === 'string' && frame.data.length <= 2_700_000);
        if (!frames.length) return { ok: false, videoId, error: observation.note || '作品页面已核对，但没有取得可供模型观察的画面' };
        const summary = await describeSharedFrames(frames);
        return { ok: true, text: summary, videoId, source: 'opened-share-card', frames };
      } finally {
        await chat.close();
      }
    }
    if (!match) return { ok: false, error: '打开分享卡后没有取得抖音公开作品 ID' };
    const videoId = match[1];
    const video = detail.locator('video').filter({ visible: true }).first();
    try {
      await video.waitFor({ state: 'visible', timeout: 11_000 });
      await detail.waitForFunction(() =>
        [...document.querySelectorAll('video')].some(element => element.videoWidth > 0 && element.readyState >= 2 && element.getBoundingClientRect().width > 0),
        undefined, { timeout: 10_000 });
    } catch {
      return { ok: false, error: '作品页面没有加载到可观察的视频画面' };
    }
    const sameWork = () => detail.evaluate(id => location.origin === 'https://www.douyin.com'
      && location.pathname.replace(/\/$/, '') === '/video/' + id, videoId);
    if (!await sameWork() || card.sharedWork.videoId !== videoId) {
      return { ok: false, error: '打开后的作品 ID 与收到的分享卡不一致' };
    }
    const frames = [];
    for (const fraction of [0.18, 0.52, 0.82]) {
      const captured = await video.evaluate((element, fraction) => {
        element.pause();
        if (Number.isFinite(element.duration) && element.duration > 0) {
          try { element.currentTime = Math.max(0, Math.min(element.duration - 0.1, element.duration * fraction)); } catch {}
        }
        return new Promise(resolve => {
          const finish = () => resolve(element.readyState >= 2 && !element.seeking);
          if (!element.seeking) finish();
          else {
            element.addEventListener('seeked', finish, { once: true });
            setTimeout(finish, 1400);
          }
        });
      }, fraction, { timeout: 3000 }).catch(() => false);
      if (!captured || !await sameWork()) continue;
      const bytes = await video.screenshot({ timeout: 4000 }).catch(() => null);
      const data = bytes?.toString('base64');
      if (data && data.length <= 2_700_000) frames.push({ mime: 'image/png', data });
    }
    if (!frames.length || !await sameWork()) return { ok: false, error: '作品页面已打开，但没有取得可供模型观察的画面' };
    await detail.close().catch(() => {});
    detail = null;
    const summary = await describeSharedFrames(frames);
    return { ok: true, text: summary, videoId, source: 'opened-share-card', frames };
  } finally {
    if (detail && detail !== page) await detail.close().catch(() => {});
  }
}

async function _imageText(name, options, targets = []) {
  const { browser, page } = await connect();
  try {
    const selected = await openConv(page, name, options);
    if (options?.requiredIdentity && !sameNativeIdentity(selected.nativeIdentity, options.requiredIdentity)) {
      return { ok: false, error: '无法核对图片所属的原私聊' };
    }
    let imgs = [];
    let targetError = '';
    for (let i = 0; i < 4 && !imgs.length; i += 1) {
      if (targets.length) {
        const selected = await findTargetMedia(page, targets, 'image');
        if (!selected.ok) targetError = selected.error;
        if (selected.src) imgs = [selected];
      } else {
        await scrollChatToBottom(page);
        imgs = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="msg-item-content"]')]
          .map((n) => { const im = n.querySelector('img'); return im ? { src: im.currentSrc || im.src || '', w: im.naturalWidth || 0 } : null; })
          .filter((x) => x && x.src && /^https?:/.test(x.src)));
      }
      if (!imgs.length) await page.waitForTimeout(500);
    }
    if (!imgs.length) return { ok: false, error: targetError || '这一屏没有图片消息' };
    const frames = [];
    for (const it of imgs.slice(-3)) {
      const bytes = await fetchMedia(page, it.src, 8 * 1024 * 1024);
      const ext = bytes && detectImageExt(bytes);
      if (!ext) continue;
      const mime = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
      if (ext !== 'gif' && bytes.length <= 2_000_000) {
        frames.push({ mime, data: bytes.toString('base64') });
        continue;
      }
      const frame = await page.evaluate(async source => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const scale = Math.min(1, 640 / Math.max(image.width, image.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
      }, 'data:' + mime + ';base64,' + bytes.toString('base64')).catch(() => '');
      if (frame) frames.push({ mime: 'image/jpeg', data: frame });
    }
    const channel = options?.conversationKind === 'group' ? 'douyin-group' : 'douyin-private';
    const text = await describeSharedFrames(frames, { kind: 'image', channel });
    return { ok: frames.length > 0, text, frames };
  } finally { await browser.close().catch(() => {}); }
}

async function _videoText(name, options, targets = []) {
  const { browser, page } = await connect();
  try {
    const [source] = targets;
    if (targets.length === 1 && source.kind === 'shared-work' && !source.fromMe
        && (source.sharedWork?.videoId || source.sharedWork?.identityConflict)) {
      // The original verified read already captured the work ID from this card.
      return await observeSharedWork(page, name, source);
    }
    const selected = await openConv(page, name, options);
    if (options?.requiredIdentity && !sameNativeIdentity(selected.nativeIdentity, options.requiredIdentity)) {
      return { ok: false, error: '无法核对视频所属的原私聊' };
    }
    let vids;
    if (targets.length) {
      let selected = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        selected = await findTargetMedia(page, targets, 'video');
        if (selected.ok) break;
        if (attempt < 3) await page.waitForTimeout(500);
      }
      if (!selected?.ok) return selected || { ok: false, error: '未找到触发消息的作品卡' };
      const card = selected.kind === 'shared-work' && targets.find(target => target.kind === 'shared-work'
        && (!target.id || target.id.startsWith('dom:') || target.id.startsWith('after-reply:') || target.id === selected.id));
      if (card) return await observeSharedWork(page, name, card);
      if (selected.kind === 'shared-work') return { ok: false, error: '无法把回读到的卡片对应到触发消息' };
      vids = selected.src || selected.href ? [{ src: selected.src, href: selected.href, text: selected.text }] : [];
    } else {
      await scrollChatToBottom(page);
      vids = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="msg-item-content"]')]
      .map((n) => { const v = n.querySelector('video'); const a = [...n.querySelectorAll('a[href]')].map((x) => x.href).find((h) => /\/video\//.test(h)); return { src: v ? (v.currentSrc || v.src || '') : '', href: a || '', text: (n.innerText || '').replace(/\u200b/g, '').trim() }; })
      .filter((x) => x.src || x.href));
    }
    if (!vids.length) return { ok: false, error: '这一屏没有视频消息' };
    const bytes = await fetchMedia(page, vids.at(-1).src, 20 * 1024 * 1024);
    if (!bytes) return { ok: false, error: '未取得触发消息里的视频文件' };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-douyin-video-'));
    try {
      const input = path.join(directory, 'video.mp4');
      fs.writeFileSync(input, bytes);
      await promisify(execFile)(process.env.DOUYIN_MEDIA_FFMPEG || 'ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', 'mov',
        '-i', input, '-vf', 'fps=1,scale=640:-2', '-frames:v', '3', path.join(directory, '%d.jpg'),
      ], { windowsHide: true, timeout: 18_000 });
      const frames = fs.readdirSync(directory).filter(file => /^\d\.jpg$/.test(file)).sort()
        .map(file => ({ mime: 'image/jpeg', data: fs.readFileSync(path.join(directory, file), 'base64') }));
      const channel = options?.conversationKind === 'group' ? 'douyin-group' : 'douyin-private';
      return { ok: frames.length > 0, text: await describeSharedFrames(frames, { channel }), frames };
    } catch {
      return { ok: false, error: '抖音发来的视频抽帧失败，请检查本机 FFmpeg' };
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  } finally { await browser.close().catch(() => {}); }
}

async function _probeDom(name) {
  const { browser, page } = await connect();
  try {
    await openConv(page, name);
    const rows = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="msg-item-content"]')].slice(-8).map((n) => {
      let row = n;
      for (let i = 0; i < 3 && row.parentElement; i += 1) row = row.parentElement;
      return {
        text: (n.innerText || '').replace(/\u200b/g, '').trim().slice(0, 60),
        rowCls: String(row.className).slice(0, 200),
        inner: n.innerHTML.replace(/\s+/g, ' ').slice(0, 500),
        audio: [...n.querySelectorAll('audio, video')].map((a) => a.currentSrc || a.src).filter(Boolean),
      };
    }));
    return { ok: true, rows };
  } finally { await browser.close().catch(() => {}); }
}

export const probeDom = (name) => withLock(() => _probeDom(name));

export const voiceText = (name, options, targets) => withLock(() => _voiceText(name, options, targets));
export const imageText = (name, options, targets) => withLock(() => _imageText(name, options, targets));
export const readStickerSource = (name, binding, command, messageId) => withLock(async () => {
  const { browser, page } = await connect();
  try {
    const options = { exact: true, conversationKind: 'private', requiredIdentity: binding };
    const selected = await openConv(page, name, options);
    if (!sameNativeIdentity(selected?.nativeIdentity, binding)) return null;
    const rows = await page.evaluate(PAGE_JS.messages);
    const matches = rows.flatMap((row, index) => !row.fromMe && row.text === command ? [index] : []);
    const exact = matches.find(index => rows[index].nativeMessageId && rows[index].nativeMessageId === messageId);
    const trigger = exact ?? (matches.length === 1 && !rows[matches[0]].nativeMessageId ? matches[0] : -1);
    const image = trigger >= 0 ? rows.slice(0, trigger + 1).findLast(row => !row.fromMe && row.kind === 'image') : null;
    if (!image?.src || !sameNativeIdentity((await nativePrivateEvidence(page, name, options, true)).nativeIdentity, binding)) return null;
    const url = new URL(image.src);
    if (url.protocol !== 'https:' || !/(?:^|\.)(?:douyinpic\.com|douyincdn\.com|byteimg\.com|douyin\.com)$/i.test(url.hostname)) return null;
    const response = await page.request.get(url.href, { timeout: 10_000, maxRedirects: 0 });
    if (!response.ok() || !/^image\//i.test(response.headers()['content-type'] || '')) return null;
    const size = Number(response.headers()['content-length']);
    if (size > 8 * 1024 * 1024) return null;
    const bytes = await response.body();
    return bytes.length <= 8 * 1024 * 1024 ? { bytes, messageId: image.nativeMessageId || undefined } : null;
  } finally { await browser.close().catch(() => {}); }
});
export const videoText = (name, options, targets) => withLock(() => _videoText(name, options, targets));

export const sendMessage = (name, text, options) => withLock(() => _sendMessage(name, text, options));
export const sendImage = (name, file, options) => withLock(() => _sendImage(name, file, options));

const isMain = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('web-dm.mjs');
if (isMain) {
  const [cmd, name, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'convs') console.log(JSON.stringify(await listConversations(), null, 1));
    else if (cmd === 'probe') console.log(JSON.stringify(await probeDom(name), null, 1));
    else if (cmd === 'read') console.log(JSON.stringify(await readConversation(name), null, 1));
    else if (cmd === 'imgtext') console.log(JSON.stringify(await imageText(name), null, 1));
    else if (cmd === 'vidtext') console.log(JSON.stringify(await videoText(name), null, 1));
    else if (cmd === 'img') console.log(JSON.stringify(await sendImage(name, rest.join(' ')), null, 1));
    else if (cmd === 'send') console.log(JSON.stringify(await sendMessage(name, rest.join(' ')), null, 1));
    else console.log('用法: node web-dm.mjs convs|read <名字>|send <名字> <内容>|img <名字> <图片路径>');
  } catch (e) { console.log(JSON.stringify({ ok: false, error: e.message }, null, 1)); process.exitCode = 1; }
}
