// 2026-11-28 实测（同样的 Edge 158 / 推荐流弹窗形态）：
//   评论入口：[data-e2e="feed-comment-icon"]（有的视频页按 X 热键也能开关）。
//   输入容器：#comment-input-container（/video/<id> 详情页）或 .comment-input-container（推荐流面板）。
//   默认只是占位条「留下你的精彩评论吧」；点一下容器才挂出 Draft 编辑器 .public-DraftEditor-content[contenteditable="true"]。
//   桌面端没有独立的「发送」文字按钮：右侧工具条最后一个是图标按钮，正文进入后才可用；实测回车也能发。
//   每条评论行：[data-e2e="comment-item"]，稳定编号在 id="tooltip_<cid>"（发布回读就靠它）。
//   发布接口：/aweme/v1/web/comment/publish/（真发时挂 response 钩子核对，不靠猜）。

export const COMMENT_CONTAINER = '#comment-input-container,.comment-input-container';
export const COMMENT_EDITOR = '#comment-input-container [contenteditable="true"],.comment-input-container [contenteditable="true"],#comment-input-container textarea,.comment-input-container textarea,[data-e2e="comment-input"] [contenteditable="true"],textarea[data-e2e="comment-input"]';
export const COMMENT_SEND_ICON = '.commentInput-right-ct span:last-child svg';
export const COMMENT_PLACEHOLDER = '留下你的精彩评论吧';
export const COMMENT_PUBLISH_PATH = /\/aweme\/v1\/web\/comment\/publish\//;
export const COMMENT_ENTRY_SELECTOR = '[data-e2e="feed-comment-icon"]';

const IN_PAGE_EDITOR = '#comment-input-container [contenteditable="true"],.comment-input-container [contenteditable="true"],#comment-input-container textarea,.comment-input-container textarea,[data-e2e="comment-input"] [contenteditable="true"],textarea[data-e2e="comment-input"]';

export function readCommentBox() {
  const inViewport = element => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    if (!(rect.width > 8 && rect.height > 8)) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false;
    return rect.right > 8 && rect.bottom > 8 && rect.left < innerWidth - 8 && rect.top < innerHeight - 8;
  };
  const containers = [...document.querySelectorAll('#comment-input-container,.comment-input-container')];
  const roots = containers.filter(inViewport);
  const root = roots[0] || null;
  const editors = [...document.querySelectorAll('#comment-input-container [contenteditable="true"],.comment-input-container [contenteditable="true"],#comment-input-container textarea,.comment-input-container textarea,[data-e2e="comment-input"] [contenteditable="true"],textarea[data-e2e="comment-input"]')].filter(inViewport);
  const editor = editors[0] || null;
  const draft = editor
    ? (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText)
    : '';
  const send = root?.querySelector('.commentInput-right-ct span:last-child svg') || null;
  const sendBox = send?.getBoundingClientRect() || null;
  const placeholder = (root?.querySelector('.public-DraftEditorPlaceholder-root,[data-placeholder],[placeholder]')?.textContent || '').trim()
    || (root?.innerText || '').trim().slice(0, 40);
  return {
    panelOpen: roots.length > 0,
    containers: containers.length,
    visibleContainers: roots.length,
    editors: editors.length,
    placeholder,
    draft: String(draft || ''),
    editorCls: (editor?.className || '').toString().slice(0, 80),
    editorBox: editor ? (rect => ({ x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }))(editor.getBoundingClientRect()) : null,
    sendVisible: Boolean(send && sendBox && sendBox.width > 0 && sendBox.height > 0),
    replyMode: Boolean(root?.querySelector('[data-e2e="comment-reply-target"],.PPsJmqBy,[data-e2e="comment-reply-to"]')),
  };
}

// 点掉占位条（点文字本体最稳；退回到左边缘一小段）。
export function tapCommentPlaceholder() {
  const candidate = document.querySelector('#comment-input-container,.comment-input-container');
  if (!candidate) return null;
  for (const node of [candidate, ...candidate.querySelectorAll('span,div,p')]) {
    const text = (node.textContent || '').trim();
    if (!text || text.length > 12 || node.childElementCount) continue;
    if (!/留下你的精彩评论|说点什么|善语/.test(text)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }
  const rect = candidate.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return null;
  return { x: rect.x + 40, y: rect.y + Math.min(rect.height / 2, 24) };
}

export function readCommentDraft() {
  // 页面函数里不能用模块级变量（Playwright 只序列化函数本体），选择器必须就地写字面量。
  const editor = [...document.querySelectorAll('#comment-input-container [contenteditable="true"],.comment-input-container [contenteditable="true"],#comment-input-container textarea,.comment-input-container textarea,[data-e2e="comment-input"] [contenteditable="true"],textarea[data-e2e="comment-input"]')].find(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  if (!editor) return { inner: '', content: '', focused: false };
  const isField = editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement;
  return {
    inner: String(isField ? editor.value : editor.innerText || ''),
    content: String(editor.textContent || ''),
    focused: editor === document.activeElement || editor.contains(document.activeElement),
  };
}

export function listCommentIds() {
  const ids = [];
  for (const row of document.querySelectorAll('[data-e2e="comment-item"]')) {
    if (row.closest('[data-e2e="im-dialog"]')) continue;
    const raw = row.getAttribute('data-comment-id')
      || row.querySelector('[id^="tooltip_"]')?.getAttribute('id')?.replace(/^tooltip_/, '')
      || /^comment_(\d+)$/.exec(row.id)?.[1];
    if (/^\d{1,64}$/.test(raw || '')) ids.push(raw);
  }
  return ids;
}

export function findPostedComment({ text, beforeIds }) {
  const norm = value => String(value ?? '').replace(/[\u200B-\u200F\uFEFF]/g, '').replace(/\s+/g, '');
  const wanted = norm(text);
  const known = new Set(beforeIds || []);
  for (const row of document.querySelectorAll('[data-e2e="comment-item"]')) {
    if (row.closest('[data-e2e="im-dialog"]')) continue;
    const raw = row.getAttribute('data-comment-id')
      || row.querySelector('[id^="tooltip_"]')?.getAttribute('id')?.replace(/^tooltip_/, '')
      || /^comment_(\d+)$/.exec(row.id)?.[1];
    if (!/^\d{1,64}$/.test(raw || '') || known.has(raw)) continue;
    if (norm(row.innerText).includes(wanted)) return raw;
  }
  return null;
}

// 发布见证：isTrusted 的「点发送图标」或「在评论框里回车」都算；只用于判断这次输入是否真的发生过一次。
export function installCommentWitness({ token }) {
  const entries = window.__deepseekCommentInputs ??= Object.create(null);
  const entry = { dispatched: false, via: null };
  const inCommentBox = element => Boolean(element?.closest?.('#comment-input-container,.comment-input-container'));
  const onClick = event => {
    if (!event.isTrusted) return;
    const send = event.target?.closest?.('.commentInput-right-ct');
    if (send || inCommentBox(event.target)) { entry.dispatched = true; entry.via = 'click'; }
  };
  const onKey = event => {
    if (!event.isTrusted || event.key !== 'Enter' || event.isComposing) return;
    if (inCommentBox(event.target)) { entry.dispatched = true; entry.via = 'enter'; }
  };
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  entry.cleanup = () => {
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
  };
  entries[token] = entry;
}

export function commentWitness(token) {
  const entry = window.__deepseekCommentInputs?.[token];
  return entry ? { dispatched: entry.dispatched === true, via: entry.via } : { dispatched: false, via: null };
}

export function releaseCommentWitness(token) {
  const entry = window.__deepseekCommentInputs?.[token];
  entry?.cleanup?.();
  if (window.__deepseekCommentInputs) delete window.__deepseekCommentInputs[token];
}