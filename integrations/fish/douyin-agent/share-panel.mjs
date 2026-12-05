import { normalizeName } from './interact-policy.mjs';

// 2026-11-28 实测（CDP 9227，Edge 158）：
//   入口：推荐流/弹窗形态用 [data-e2e="video-player-share"]；/video/<id> 详情页这个节点是 0×0，
//         真正的分享按钮是 [data-e2e="video-share-icon-container"]（78×46）。所以两个都试，取「有尺寸」的那个。
//   面板：容器 class VzoNDwLw（[data-e2e="video-share-container"] 只是 50×0 的外壳，不能当可见判断）；
//         每行 class otFjqQEX，昵称 span.EnYt_IKl，按钮 div.xu0OjnsQ（带 data-userid），按钮文字「分享」。
//   行包含名称、会话信息和分享按钮。
// 这些 hash 类名随构建变化，所以读取器同时认 data-e2e 标记；两者都取不到就如实报「面板结构变了」。

export const SHARE_ENTRY_SELECTORS = Object.freeze(['[data-e2e="video-player-share"]', '[data-e2e="video-share-icon-container"]']);
export const SHARE_PANEL_TITLE = '分享给朋友';
export const SHARE_ROW_SELECTOR = '.otFjqQEX,[data-e2e="share-friend-row"]';
export const SHARE_SEND_SELECTOR = '.xu0OjnsQ,[data-e2e="share-friend-send"]';
export const SHARE_NAME_SELECTOR = '.EnYt_IKl,[data-e2e="share-friend-name"]';

// 推荐流弹窗形态里 DOM 会同时挂着下一张卡片的操作栏（实测两个 video-player-share，其中一个在 y=1355 视口外）。
// 所以「按钮唯一」不能按选择器计数判断，要选「在视口内且所在卡片正在播放」的那一个；选不出唯一解就如实报错，绝不猜。
export function pickActiveControl({ selector }) {
  const inViewport = rect => rect.width > 4 && rect.height > 4 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  const all = [...document.querySelectorAll(selector)];
  const candidates = all.map((element, index) => {
    const rect = element.getBoundingClientRect();
    const card = element.closest('[data-e2e="feed-item"]') || element.closest('li') || element.parentElement;
    const video = card?.querySelector('video') || null;
    return {
      index,
      inViewport: inViewport(rect),
      playing: Boolean(video && video.paused === false && video.readyState >= 2),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    };
  });
  const choose = list => (list.length === 1 ? list[0].index : null);
  const active = candidates.filter(item => item.inViewport && item.playing);
  const visibleOnly = candidates.filter(item => item.inViewport);
  let index = choose(active);
  let reason = index === null ? null : 'viewport+playing';
  if (index === null) { index = choose(visibleOnly); reason = index === null ? null : 'viewport'; }
  if (index === null && candidates.length === 1) { index = 0; reason = 'only-one'; }
  return { index, count: candidates.length, candidates, reason: reason ?? `候选 ${candidates.length} 个且无法唯一确定（视口内 ${visibleOnly.length}、播放中 ${active.length}）` };
}

// 在页面里执行：只读面板与每行的名字、按钮、行文本。
export function readSharePanel() {
  const visible = element => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    if (!(rect.width > 0 && rect.height > 0)) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false;
    return rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  };
  const all = [...document.querySelectorAll('.otFjqQEX,[data-e2e="share-friend-row"]')];
  const rows = [];
  all.forEach((element, position) => {
    if (!visible(element)) return;
    const button = element.querySelector('.xu0OjnsQ,[data-e2e="share-friend-send"]');
    const name = (element.querySelector('.EnYt_IKl,[data-e2e="share-friend-name"]')?.textContent || '').trim();
    if (!button && !name) return;
    const label = (button?.textContent || '').trim();
    const rect = button?.getBoundingClientRect();
    const style = button ? getComputedStyle(button) : null;
    const disabled = !button || !rect || rect.width <= 0 || rect.height <= 0
      || button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true'
      || style?.pointerEvents === 'none' || !/^(分享|发送)$/.test(label);
    rows.push({
      index: position,
      name,
      userId: button?.getAttribute('data-userid') || null,
      avatar: element.querySelector('img')?.getAttribute('src') || '',
      sendLabel: label,
      disabled,
      rowText: (element.innerText || '').replace(/\s*\n\s*/g, ' | ').trim(),
    });
  });
  const panels = [...document.querySelectorAll('div')].filter(element => {
    if (!visible(element)) return false;
    const text = element.innerText || '';
    return text.includes('分享给朋友') && text.length < 1600;
  });
  const panel = panels[panels.length - 1];
  const panelText = (panel?.innerText || '').slice(0, 800);
  return { panelOpen: rows.length > 0, rowCount: rows.length, rows, panelText, copyLink: /复制链接/.test(panelText) };
}

// 目标行必须是唯一匹配：先按昵称全等，再退回「行文本包含」；多条命中就停手，绝不猜。
export function selectShareRow(rows, target) {
  const wanted = normalizeName(target);
  if (!wanted) throw new TypeError('分享目标不能为空。');
  const exact = rows.filter(row => normalizeName(row.name) === wanted);
  const hits = exact.length ? exact : rows.filter(row => normalizeName(row.rowText).includes(wanted));
  if (hits.length === 0) {
    const names = rows.map(row => row.rowText || row.name).filter(Boolean).join('；') || '空';
    throw new Error(`分享面板里没有「${target}」这一行，未点击。（面板现有：${names}）`);
  }
  if (hits.length > 1) throw new Error(`分享面板里有 ${hits.length} 行匹配「${target}」，不猜，已停止。`);
  const row = hits[0];
  if (row.disabled) throw new Error(`「${target}」当前不可分享（按钮文字：${row.sendLabel || '无'}）。`);
  return row;
}

// 给目标行打标记，点击前后都靠这个标记核对「还是同一行」。
export function markShareRow({ token, index }) {
  const rows = [...document.querySelectorAll('.otFjqQEX,[data-e2e="share-friend-row"]')];
  const row = rows[index];
  if (!row) return { marked: false, rowCount: rows.length };
  row.setAttribute('data-deepseek-share-row', token);
  const button = row.querySelector('.xu0OjnsQ,[data-e2e="share-friend-send"]');
  return {
    marked: true,
    rowCount: rows.length,
    name: (row.querySelector('.EnYt_IKl,[data-e2e="share-friend-name"]')?.textContent || '').trim(),
    userId: button?.getAttribute('data-userid') || null,
    sendLabel: (button?.textContent || '').trim(),
    rowText: (row.innerText || '').replace(/\s*\n\s*/g, ' | ').trim(),
    connected: row.isConnected,
    width: Math.round(row.getBoundingClientRect().width),
  };
}

// 点击后的成功信号：面板收起、按钮变成已发送一类、或出现成功提示。
export function readShareSignal({ token }) {
  const visible = element => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) >= 0.05;
  };
  const marked = document.querySelector(`[data-deepseek-share-row="${token}"]`);
  const rows = [...document.querySelectorAll('.otFjqQEX,[data-e2e="share-friend-row"]')].filter(visible);
  const label = (marked?.querySelector('.xu0OjnsQ,[data-e2e="share-friend-send"]')?.textContent || '').trim();
  const toasts = [...document.querySelectorAll('div,span')].filter(element => {
    if (!visible(element) || element.childElementCount) return false;
    return /^(已发送|发送成功|分享成功|已分享)$/.test((element.textContent || '').trim());
  }).map(element => (element.textContent || '').trim());
  return { panelOpen: rows.length > 0, markedGone: !marked, sendLabel: label, toasts: [...new Set(toasts)] };
}

// 真实点击的见证：只有 isTrusted 的 click 才算「确实点到了这个按钮」。
export function installShareWitness(button, token) {
  const entries = window.__deepseekShareInputs ??= Object.create(null);
  const entry = { dispatched: false };
  const witness = event => { if (event.isTrusted && (event.target === button || button.contains(event.target))) entry.dispatched = true; };
  document.addEventListener('click', witness, true);
  entry.cleanup = () => document.removeEventListener('click', witness, true);
  entries[token] = entry;
}

export function shareWitnessDispatched(token) {
  return window.__deepseekShareInputs?.[token]?.dispatched === true;
}

export function releaseShareWitness(token) {
  const entry = window.__deepseekShareInputs?.[token];
  entry?.cleanup?.();
  if (window.__deepseekShareInputs) delete window.__deepseekShareInputs[token];
}