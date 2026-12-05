import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserController, readPageState } from './core.mjs?v=10';
import { ChatBrowser } from './chat-browser.mjs?v=9';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { InteractPolicy, normalizeName, sameName } from './interact-policy.mjs';
import {
  SHARE_ENTRY_SELECTORS, readSharePanel, pickActiveControl, selectShareRow, markShareRow, readShareSignal,
  installShareWitness, shareWitnessDispatched, releaseShareWitness,
} from './share-panel.mjs';
import {
  COMMENT_CONTAINER, COMMENT_EDITOR, COMMENT_SEND_ICON, COMMENT_ENTRY_SELECTOR, COMMENT_PLACEHOLDER, COMMENT_PUBLISH_PATH,
  readCommentBox, tapCommentPlaceholder, readCommentDraft, listCommentIds, findPostedComment,
  installCommentWitness, commentWitness, releaseCommentWitness,
} from './comment-box.mjs';

// 2026-11-28 三个写动作的实现：douyin_share_video / douyin_comment / douyin_group_say。
// 纪律：dryRun 缺省 true；真发必须 explicit:true 且策略 enabled:true；每日限额与连续失败停手都在 InteractPolicy 里；
// 每次操作都写 state/interact-ledger.jsonl（dry-run 也记，但 dry-run 不占额度）。
// 结果不明（点了但没回读到）一律返回 deliveryUncertain 并保留记录，绝不自动重试或补发。

const stop = signal => signal?.throwIfAborted();
const DEFAULT_SHOTS_DIR = process.env.DOUYIN_INTERACT_SHOTS || path.join(resolveRuntimePaths().stateDir, 'interaction-shots');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function canonicalVideoUrl(value) {
  if (typeof value !== 'string' || value.length > 300) throw new TypeError('请提供抖音公开作品链接。');
  let url; try { url = new URL(value); } catch { throw new TypeError('作品链接格式不正确。'); }
  const id = /^\/(?:video|note)\/(\d{1,32})\/?$/.exec(url.pathname)?.[1];
  if (url.protocol !== 'https:' || url.hostname !== 'www.douyin.com' || url.port || url.username || url.password || !id) throw new TypeError('只接受 https://www.douyin.com/video/数字 的公开作品链接。');
  return { videoId: id, url: `https://www.douyin.com/video/${id}` };
}

// 两个入参只接受其一：公开链接或纯数字作品 ID。
export function resolveVideoInput({ url, awemeId } = {}) {
  if (url !== undefined && awemeId !== undefined) throw new TypeError('videoUrl 与 awemeId 只能给一个。');
  if (awemeId !== undefined) {
    const id = String(awemeId).trim();
    if (!/^\d{1,32}$/.test(id)) throw new TypeError('awemeId 必须是纯数字作品 ID。');
    return { videoId: id, url: `https://www.douyin.com/video/${id}` };
  }
  if (url === undefined) throw new TypeError('需要 videoUrl 或 awemeId。');
  return canonicalVideoUrl(url);
}

const clean = value => String(value ?? '').replace(/[\s\u200B-\u200F\u2060\ufeff\u00a0]/g, '');

export class Interactor {
  constructor({ source = 'api', controller, chatBrowser, stateDir = resolveRuntimePaths().stateDir, shotsDir = DEFAULT_SHOTS_DIR, now, log } = {}) {
    if (!['api', 'dsh'].includes(source)) throw new TypeError('写动作入口只能是 api 或 dsh。');
    this.source = source;
    this.stateDir = stateDir;
    this.shotsDir = shotsDir;
    this.controller = controller ?? new BrowserController({ source });
    this.ownsController = !controller;
    this.chatBrowser = chatBrowser ?? null;
    this.ownsChat = false;
    this.policy = new InteractPolicy({ stateDir, now });
    this.logEvent = typeof log === 'function' ? log : (event, detail) => this.#fileLog(event, detail);
    fs.mkdirSync(stateDir, { recursive: true });
  }

  #fileLog(event, detail = {}) {
    try {
      fs.mkdirSync(this.shotsDir, { recursive: true });
      fs.appendFileSync(path.join(this.shotsDir, 'interact.log'), `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`, { mode: 0o600 });
    } catch { /* 日志写不进去不影响主流程 */ }
  }

  async #chat() {
    if (this.chatBrowser) return this.chatBrowser;
    this.chatBrowser = new ChatBrowser({ source: this.source === 'dsh' ? 'dsh-chat' : 'api-chat' });
    this.ownsChat = true;
    return this.chatBrowser;
  }

  async #shot(page, name) {
    try {
      fs.mkdirSync(this.shotsDir, { recursive: true });
      const file = path.join(this.shotsDir, name);
      await page.screenshot({ path: file, timeout: 15_000 });
      return file;
    } catch { return null; }
  }

  // ---- 页面准备：打开发布/分享用的作品页 ----
  // 实测：推荐流弹窗形态（?modal_id=）里分享入口和评论图标都是可见的；/video/<id> 详情页分享入口换成
  // video-share-icon-container、评论区默认展开。所以先试弹窗，入口拿不到再退详情页。
  async #openVideo(page, video, signal) {
    const probe = async () => {
      const state = await page.evaluate(readPageState).catch(() => null);
      if (state?.loginRequired || state?.verificationRequired) throw new Error('当前页面需要登录或验证，未继续写操作。');
      const control = await this.#activeControl(page, SHARE_ENTRY_SELECTORS[0]) || await this.#activeControl(page, COMMENT_ENTRY_SELECTOR);
      return { state, control };
    };
    await page.goto(`https://www.douyin.com/?modal_id=${video.videoId}`, { waitUntil: 'domcontentloaded' });
    let last = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      stop(signal);
      last = await probe();
      if (last.state?.video?.readyState >= 2 && last.control) break;
      await page.waitForTimeout(400);
    }
    if (!last?.control) {
      // 兜底：详情页（评论区默认展开；但实测详情页的分享入口点不出面板，只保证评论路径可用）
      await page.goto(`https://www.douyin.com/video/${video.videoId}`, { waitUntil: 'domcontentloaded' });
      for (let attempt = 0; attempt < 20; attempt += 1) {
        stop(signal);
        last = await probe();
        if (last.state?.video?.readyState >= 2 && last.control) break;
        await page.waitForTimeout(400);
      }
    }
    const state = last?.state ?? null;
    const observedId = state?.video?.id || /\/video\/(\d{1,32})/.exec(page.url())?.[1] || /[?&]modal_id=(\d{1,32})/.exec(page.url())?.[1] || null;
    if (observedId && observedId !== video.videoId) throw new Error(`当前作品（${observedId}）与目标（${video.videoId}）不一致，未继续。`);
    return { url: page.url(), observedId, videoReady: Boolean(state?.video?.readyState >= 2), actionBar: Boolean(last?.control) };
  }

  // 没给链接/ID 时用当前正在播的作品。
  async #currentVideo(signal) {
    const current = await this.controller.withPage(async page => {
      const state = await page.evaluate(readPageState).catch(() => null);
      const id = state?.video?.id || /\/video\/(\d{1,32})/.exec(page.url())?.[1] || /[?&]modal_id=(\d{1,32})/.exec(page.url())?.[1] || null;
      return id ? { videoId: id, url: `https://www.douyin.com/video/${id}` } : null;
    }, { signal });
    if (!current) throw new Error('当前页面没有在播作品，请给 videoUrl 或 awemeId。');
    return current;
  }

  async #activeControl(page, selector) {
    const pick = await page.evaluate(pickActiveControl, { selector }).catch(() => null);
    if (!pick || pick.index === null) return null;
    const locator = page.locator(selector).nth(pick.index);
    const box = await locator.boundingBox().catch(() => null);
    return { locator, box, pick, selector };
  }

  async #shareEntry(page) {
    for (const selector of SHARE_ENTRY_SELECTORS) {
      const entry = await this.#activeControl(page, selector);
      if (entry) return entry;
    }
    return null;
  }

  async #panelRows(page) {
    const snapshot = await page.evaluate(readSharePanel).catch(() => null);
    return snapshot?.panelOpen ? snapshot : null;
  }

  // 面板行是异步填充的：实测同一次打开先读到 2 行、再读到 3 行，读稳了再拿去匹配目标。
  async #settleRows(page, signal) {
    let snapshot = null, last = -1, stable = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      stop(signal);
      const next = await page.evaluate(readSharePanel).catch(() => null);
      if (!next?.panelOpen) break;
      snapshot = next;
      if (next.rowCount === last) stable += 1; else { stable = 0; last = next.rowCount; }
      if (stable >= 1) break;
      await page.waitForTimeout(350);
    }
    return snapshot;
  }

  // 分享面板顶部的搜索框：把目标名字打进去，让不在首屏的群聊/好友浮上来。
  async #searchShareTarget(page, target) {
    const selectors = [
      '[data-e2e="video-share-container"] input',
      '[data-e2e="video-share-search"] input',
      '.VzoNDwLw input',
      'input[placeholder*="搜索"]',
    ];
    for (const selector of selectors) {
      const box = page.locator(selector).first();
      const count = await box.count().catch(() => 0);
      if (!count) continue;
      try {
        if (!await box.isVisible().catch(() => false)) continue;
        await box.click({ timeout: 2000 });
        await box.fill('');
        await box.type(target, { delay: 40 });
        return selector;
      } catch { /* 换下一个候选 */ }
    }
    return null;
  }

  async #openSharePanel(page, signal) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      stop(signal);
      const entry = await this.#shareEntry(page);
      if (!entry) { await page.waitForTimeout(700); continue; }
      if (await this.#panelRows(page)) return this.#settleRows(page, signal);
      // 实测：弹窗形态里 Playwright click 有时会被播放器/遮罩挡住，按坐标点一次，最后退 DOM click；
      // 每步都以「面板真的开出来」为准，不因为「点过了」就认为成功。
      try { await entry.locator.click({ timeout: 3_000 }); } catch { /* 交给坐标点击 */ }
      if (await this.#panelRows(page)) return this.#settleRows(page, signal);
      if (entry.box && entry.box.width > 4) {
        await page.mouse.click(entry.box.x + entry.box.width / 2, entry.box.y + entry.box.height / 2).catch(() => {});
        await page.waitForTimeout(700);
        if (await this.#panelRows(page)) return this.#settleRows(page, signal);
      }
      await entry.locator.evaluate(element => element.click()).catch(() => {});
      for (let wait = 0; wait < 16; wait += 1) {
        stop(signal);
        if (await this.#panelRows(page)) return this.#settleRows(page, signal);
        await page.waitForTimeout(150);
      }
    }
    return null;
  }

  async #closeOverlays(page) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(200);
  }

  // 统一的页面执行包装：页面阶段抛错也要落一条 failed，供「连续失败 2 次当轮停」判断。
  async #run(tool, { target = null, awemeId = null, dryRun = true }, callback, { signal } = {}) {
    try { return await this.controller.withPage(callback, { signal }); }
    catch (error) {
      this.policy.record({ tool, target, awemeId, dryRun, result: 'failed', reason: error?.message || String(error) });
      throw error;
    }
  }

  // ---- 1) 分享视频到群/人 ----
  async shareVideo(input = {}, { signal, verify } = {}) {
    const dryRun = input.dryRun !== false;
    const target = String(input.target ?? '').trim();
    const note = String(input.note ?? '').trim();
    if (!target || [...target].length > 120) throw new TypeError('target 须为 1 到 120 字的群名或昵称。');
    const video = input.videoUrl === undefined && input.url === undefined && input.awemeId === undefined
      ? await this.#currentVideo(signal)
      : resolveVideoInput({ url: input.videoUrl ?? input.url, awemeId: input.awemeId });
    const { policy, issues } = this.policy.read('share');
    const allowed = this.policy.allows('share', target);
    if (!allowed) {
      const reason = issues.length ? issues.join('；') : `目标「${target}」不在 state/share-policy.json 的 allow 名单里。`;
      this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun, result: 'blocked', reason });
      if (dryRun) return { wouldShare: false, allowed: false, dryRun: true, videoId: video.videoId, target, reason, allow: policy.allow };
      throw new Error(reason);
    }
    let quota = null;
    if (!dryRun) quota = this.policy.checkWrite('share', { tool: 'douyin_share_video', target, explicit: input.explicit === true });

    const outcome = await this.#run('douyin_share_video', { target, awemeId: video.videoId, dryRun }, async page => {
      const opened = await this.#openVideo(page, video, signal);
      let snapshot = await this.#openSharePanel(page, signal);
      if (!snapshot) {
        const diagnostic = await page.evaluate(readSharePanel).catch(() => null);
        return { wouldShare: false, allowed: true, dryRun, videoId: video.videoId, target, reason: '没有打开可核对的分享面板（入口不可见或面板结构已变化）。', diagnostic, url: opened.url };
      }
      let row = null;
      let searchUsed = null;
      let lastError = null;
      // 2026-11-28 实测：分享面板分批渲染，先显示私聊，再显示群聊。
      // 先重读几次面板再判定找不到，避免把「还没渲染」当成「不在名单」。
      for (let attempt = 0; attempt < 4 && !row; attempt += 1) {
        try { row = selectShareRow(snapshot.rows, target); } catch (error) { lastError = error; }
        if (row) break;
        if (attempt === 3) break;
        await page.waitForTimeout(700);
        const again = await page.evaluate(readSharePanel).catch(() => null);
        if (again?.rows?.length) snapshot = again;
      }
      if (!row) {
        // 还是找不到就试面板搜索框（目标不在首屏时用），再读一次。
        searchUsed = await this.#searchShareTarget(page, target);
        if (searchUsed) {
          await page.waitForTimeout(1200);
          const searched = await page.evaluate(readSharePanel).catch(() => null);
          if (searched?.rows?.length) {
            snapshot = searched;
            try { row = selectShareRow(searched.rows, target); } catch (error) { lastError = error; }
          }
        }
        if (!row) {
          return {
            wouldShare: false, allowed: true, dryRun, videoId: video.videoId, target,
            reason: lastError?.message || '分享面板里找不到目标行。',
            rows: snapshot.rows.map(item => item.rowText || item.name),
            panelText: snapshot.panelText, searched: searchUsed,
          };
        }
      }
      if (dryRun) {
        const screenshot = await this.#shot(page, 'share-dry.png');
        await this.#closeOverlays(page);
        return {
          wouldShare: true, allowed: true, dryRun: true, videoId: video.videoId, target: row.name,
          rowText: row.rowText, rowIndex: row.index, userId: row.userId, sendLabel: row.sendLabel,
          panelText: snapshot.panelText, panelCopyLink: snapshot.copyLink,
          rowCount: snapshot.rowCount, screenshot, url: opened.url,
          note: note || undefined, noteAttached: note ? false : undefined,
          ...(note ? { noteHint: '网页分享面板只转发作品卡片，不会附带备注文字；要附带文字请改用 douyin_group_say。' } : {}),
          stopsAt: '已定位目标行，dryRun 不点击「分享」。',
        };
      }

      // ---- 真发：唯一一次点击，前后都核对同一行 ----
      if (verify && (row.userId !== input.expectedUserId || !await verify())) {
        return { confirmed: false, deliveryUncertain: false, reason: '临发前无法核对私聊消息或分享面板收件人的平台 ID。' };
      }
      if (verify) this.policy.checkWrite('share', { tool: 'douyin_share_video', target, explicit: input.explicit === true });
      const token = randomUUID();
      const marked = await page.evaluate(markShareRow, { token, index: row.index });
      if (!marked.marked || normalizeName(marked.name) !== normalizeName(row.name) || marked.userId !== row.userId) {
        throw new Error('分享面板在点击前发生变化，未点击。');
      }
      const rowLocator = page.locator(`[data-deepseek-share-row="${token}"]`);
      if (await rowLocator.count() !== 1) throw new Error('带标记的分享行不是唯一匹配，未点击。');
      const button = rowLocator.locator('.xu0OjnsQ,[data-e2e="share-friend-send"]');
      if (await button.count() !== 1) throw new Error('分享按钮不是唯一匹配，未点击。');
      const latest = selectShareRow((await page.evaluate(readSharePanel)).rows, target);
      if (latest.index !== row.index || latest.userId !== row.userId || normalizeName(latest.name) !== normalizeName(row.name)) throw new Error('分享面板行位置或收件人发生变化，未点击。');
      await button.evaluate(installShareWitness, token);
      let clicked = false;
      try {
        await button.click({ timeout: 3_000, noWaitAfter: true });
        clicked = true;
        if (!await page.evaluate(shareWitnessDispatched, token)) {
          this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun: false, result: 'uncertain', reason: '没有核对到真实点击事件。' });
          return { confirmed: false, deliveryUncertain: true, dryRun: false, videoId: video.videoId, target, reason: '没有核对到真实点击，结果不明，请人工核对。' };
        }
        let signal2 = null;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          stop(signal);
          signal2 = await page.evaluate(readShareSignal, { token }).catch(() => null);
          if (!signal2) break;
          if (signal2.toasts.length || /已发送|已分享|已送出/.test(signal2.sendLabel) || (signal2.markedGone && !signal2.panelOpen)) break;
          await page.waitForTimeout(400);
        }
        const via = signal2?.toasts.length ? 'toast' : /已发送|已分享|已送出/.test(signal2?.sendLabel || '') ? 'label' : signal2?.markedGone && !signal2?.panelOpen ? 'panel-closed' : null;
        if (via) {
          const screenshot = await this.#shot(page, 'share-sent.png');
          this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun: false, result: 'sent', detail: { via, rowText: row.rowText, userId: row.userId } });
          await this.#closeOverlays(page);
          return { confirmed: true, deliveryUncertain: false, dryRun: false, videoId: video.videoId, target: row.name, rowText: row.rowText, via, screenshot };
        }
        const screenshot = await this.#shot(page, 'share-uncertain.png');
        this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun: false, result: 'uncertain', reason: '点击后没有回读到面板收起或已发送提示。' });
        return { confirmed: false, deliveryUncertain: true, dryRun: false, videoId: video.videoId, target, rowText: row.rowText, signal: signal2, screenshot, reason: '已点击一次分享，但没有回读到成功信号，请人工核对，未再次点击。' };
      } catch (error) {
        if (clicked) {
          this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun: false, result: 'uncertain', reason: String(error?.message || error) });
          return { confirmed: false, deliveryUncertain: true, dryRun: false, videoId: video.videoId, target, reason: '点击后出错，结果不明，请人工核对，未再次点击。' };
        }
        throw error;
      } finally {
        await page.evaluate(releaseShareWitness, token).catch(() => {});
      }
    }, { signal });

    if (dryRun) this.policy.record({ tool: 'douyin_share_video', target, awemeId: video.videoId, dryRun: true, result: outcome.wouldShare ? 'dry-run' : 'blocked', reason: outcome.wouldShare ? `已定位「${outcome.rowText}」` : outcome.reason, detail: outcome.wouldShare ? { rowText: outcome.rowText, screenshot: outcome.screenshot } : undefined });
    if (quota) outcome.quota = { perDay: quota.policy.perDay, usedBefore: quota.used, remaining: quota.remaining };
    this.logEvent('share.video', { target, videoId: video.videoId, dryRun, wouldShare: outcome.wouldShare, confirmed: outcome.confirmed });
    return outcome;
  }

  // ---- 2) 给作品发评论（可 @） ----
  async comment(input = {}, { signal } = {}) {
    const dryRun = input.dryRun !== false;
    const text = String(input.text ?? '').trim();
    const mention = String(input.mention ?? '').trim();
    if (!text || [...text].length > 500) throw new TypeError('评论正文须为 1 到 500 字。');
    if (mention && [...mention].length > 60) throw new TypeError('mention 最多 60 字。');
    const video = input.videoUrl === undefined && input.url === undefined && input.awemeId === undefined
      ? await this.#currentVideo(signal)
      : resolveVideoInput({ url: input.videoUrl ?? input.url, awemeId: input.awemeId });
    const { policy, issues } = this.policy.read('comment');
    let mentionAllowed = false;
    if (mention) {
      mentionAllowed = this.policy.allows('comment', mention);
      if (!mentionAllowed) {
        const reason = issues.length ? issues.join('；') : `「${mention}」不在 state/comment-policy.json 的 mentionAllow 名单里。`;
        this.policy.record({ tool: 'douyin_comment', target: mention, awemeId: video.videoId, dryRun, result: 'blocked', reason });
        if (dryRun) return { filled: false, allowed: false, dryRun: true, videoId: video.videoId, reason, mentionAllow: policy.mentionAllow };
        throw new Error(reason);
      }
    }
    let quota = null;
    if (!dryRun) quota = this.policy.checkWrite('comment', { tool: 'douyin_comment', target: mention || null, explicit: input.explicit === true });

    const outcome = await this.#run('douyin_comment', { target: mention || null, awemeId: video.videoId, dryRun }, async page => {
      const opened = await this.#openVideo(page, video, signal);
      let snapshot = await page.evaluate(readCommentBox).catch(() => null);
      if (!snapshot?.panelOpen) {
        await page.keyboard.press('x').catch(() => {});
        await page.waitForTimeout(1_500);
        snapshot = await page.evaluate(readCommentBox).catch(() => null);
      }
      for (let attempt = 0; attempt < 2 && !snapshot?.panelOpen; attempt += 1) {
        const entry = await this.#activeControl(page, COMMENT_ENTRY_SELECTOR);
        if (entry) {
          try { await entry.locator.click({ timeout: 3_000 }); }
          catch {
            if (entry.box && entry.box.width > 4) await page.mouse.click(entry.box.x + entry.box.width / 2, entry.box.y + entry.box.height / 2).catch(() => {});
          }
          await page.waitForTimeout(attempt ? 2_500 : 1_800);
        }
        snapshot = await page.evaluate(readCommentBox).catch(() => null);
      }
      if (!snapshot?.panelOpen) {
        return { filled: false, dryRun, videoId: video.videoId, reason: '没有找到可核对的评论输入区（面板未打开或结构已变化）。', diagnostic: snapshot, url: opened.url };
      }
      // 占位条 → Draft 编辑器
      for (let attempt = 0; attempt < 3 && snapshot.editors === 0; attempt += 1) {
        const point = await page.evaluate(tapCommentPlaceholder).catch(() => null);
        if (point) await page.mouse.click(point.x, point.y).catch(() => {});
        await page.waitForTimeout(900);
        snapshot = await page.evaluate(readCommentBox).catch(() => null);
      }
      const editor = page.locator(COMMENT_EDITOR).filter({ visible: true });
      if (await editor.count().catch(() => 0) !== 1) {
        return { filled: false, dryRun, videoId: video.videoId, reason: `评论输入框不是唯一匹配（找到 ${await editor.count().catch(() => 0)} 个编辑器）。`, diagnostic: snapshot, url: opened.url };
      }
      if (snapshot.replyMode) return { filled: false, dryRun, videoId: video.videoId, reason: '当前输入框处于回复他人状态，未写入。' };
      if (clean(snapshot.draft)) return { filled: false, dryRun, videoId: video.videoId, reason: '评论输入框已有草稿，已保留原内容，未覆盖。' };

      await editor.click({ timeout: 2_000 }).catch(() => {});
      let mentionInserted = false;
      if (mention) {
        mentionInserted = await this.#insertMention(page, editor, mention);
        const focused = await editor.evaluate(element => element === document.activeElement || element.contains(document.activeElement)).catch(() => false);
        if (!focused) await editor.click({ timeout: 2_000 }).catch(() => {});
      }
      await editor.evaluate(element => element.focus?.()).catch(() => {});
      await page.keyboard.press('End').catch(() => {});
      await page.keyboard.insertText(text);
      await page.waitForTimeout(400);
      let draft = await page.evaluate(readCommentDraft);
      if (!clean(draft.inner).includes(clean(text)) && !clean(draft.content).includes(clean(text))) {
        // 文字没进受控编辑器：清空后重来一次，仍然不行就如实返回（不猜、不回退到别的手段）。
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.waitForTimeout(150);
        await editor.click({ timeout: 2_000 }).catch(() => {});
        await page.keyboard.press('End').catch(() => {});
        await page.keyboard.insertText(text);
        await page.waitForTimeout(400);
        draft = await page.evaluate(readCommentDraft);
      }
      const written = clean(draft.inner).includes(clean(text)) || clean(draft.content).includes(clean(text));
      if (!written) {
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        return { filled: false, dryRun, videoId: video.videoId, reason: '评论正文没有完整进入输入框，已清空草稿，未发送。', draft: String(draft.inner || '').slice(0, 40), editor: COMMENT_EDITOR };
      }
      const sendSnapshot = await page.evaluate(readCommentBox).catch(() => null);
      const base = {
        videoId: video.videoId, text, mention: mention || undefined, mentionInserted: mention ? mentionInserted : undefined,
        draftText: String(draft.inner || '').replace(/\u200b/g, '').trim(),
        editor: COMMENT_EDITOR, editorCls: sendSnapshot?.editorCls ?? snapshot.editorCls,
        sendIconVisible: sendSnapshot?.sendVisible === true, url: opened.url,
      };
      if (dryRun) {
        // 验收要求：文本在框里、截图、不回车。
        const screenshot = await this.#shot(page, 'comment-dry.png');
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.waitForTimeout(200);
        await this.#closeOverlays(page);
        return { filled: true, dryRun: true, ...base, screenshot, stopsAt: '正文已写入输入框，dryRun 不回车、不点发送。' };
      }

      // ---- 真发：一次输入 + 一次回车/发送，靠发布接口响应或评论区回读确认 ----
      const beforeIds = await page.evaluate(listCommentIds).catch(() => []);
      const token = randomUUID();
      await page.evaluate(installCommentWitness, { token });
      const responses = [];
      const onResponse = async response => {
        if (!COMMENT_PUBLISH_PATH.test(response.url())) return;
        let body = null;
        try { body = await response.json(); } catch { /* 非 JSON 就只记状态码 */ }
        responses.push({ status: response.status(), body });
      };
      page.on('response', onResponse);
      let dispatched = false;
      try {
        if (sendSnapshot?.sendVisible) {
          const icon = page.locator(COMMENT_SEND_ICON).first();
          await icon.click({ timeout: 2_000, noWaitAfter: true }).catch(async () => { await page.keyboard.press('Enter'); });
        } else {
          await page.keyboard.press('Enter');
        }
        let witness = await page.evaluate(commentWitness, token).catch(() => null);
        dispatched = witness?.dispatched === true;
        if (!dispatched) {
          const screenshot = await this.#shot(page, 'comment-uncertain.png');
          this.policy.record({ tool: 'douyin_comment', target: mention || null, awemeId: video.videoId, dryRun: false, result: 'uncertain', reason: '没有核对到真实发布输入事件。' });
          return { confirmed: false, deliveryUncertain: true, dryRun: false, ...base, screenshot, reason: '没有核对到真实发布输入，结果不明，请人工核对，未重试。' };
        }
        let commentId = null, via = null;
        for (let attempt = 0; attempt < 30 && !commentId; attempt += 1) {
          stop(signal);
          const hit = responses.find(item => item.body && (item.body.status_code === 0 || item.body.comment));
          if (hit) {
            const cid = hit.body?.comment?.cid || hit.body?.cid || null;
            if (cid) { commentId = String(cid); via = 'publish-response'; break; }
          }
          commentId = await page.evaluate(findPostedComment, { text, beforeIds }).catch(() => null);
          if (commentId) via = 'dom-readback';
          else await page.waitForTimeout(400);
        }
        if (!commentId) {
          const screenshot = await this.#shot(page, 'comment-uncertain.png');
          this.policy.record({ tool: 'douyin_comment', target: mention || null, awemeId: video.videoId, dryRun: false, result: 'uncertain', reason: '已输入一次，但没有回读到新评论编号或发布响应。' });
          return { confirmed: false, deliveryUncertain: true, dryRun: false, ...base, screenshot, responses: responses.map(item => item.status), reason: '已尝试一次发布，但没有回读到本人新评论，请人工核对，未重试。' };
        }
        const screenshot = await this.#shot(page, 'comment-sent.png');
        this.policy.record({ tool: 'douyin_comment', target: mention || null, awemeId: video.videoId, dryRun: false, result: 'sent', detail: { commentId, via } });
        await page.keyboard.press('x').catch(() => {});
        return { confirmed: true, deliveryUncertain: false, dryRun: false, ...base, commentId, via, screenshot };
      } finally {
        page.off('response', onResponse);
        await page.evaluate(releaseCommentWitness, token).catch(() => {});
      }
    }, { signal });

    if (dryRun) this.policy.record({ tool: 'douyin_comment', target: mention || null, awemeId: video.videoId, dryRun: true, result: outcome.filled ? 'dry-run' : 'blocked', reason: outcome.filled ? '正文已写入评论框（未发送）' : outcome.reason, detail: outcome.filled ? { screenshot: outcome.screenshot } : undefined });
    if (quota) outcome.quota = { perDay: quota.policy.perDay, usedBefore: quota.used, remaining: quota.remaining };
    this.logEvent('comment', { videoId: video.videoId, dryRun, filled: outcome.filled, confirmed: outcome.confirmed, mention });
    return outcome;
  }

  // @ 必须在界面上点选才算真 @（直接写文字平台会剥掉 sec_uid，对方收不到通知）。
  async #insertMention(page, editor, name) {
    await page.keyboard.type('@').catch(() => {});
    await page.waitForTimeout(600);
    const probe = name.slice(0, 2);
    await page.keyboard.type(probe).catch(() => {});
    await page.waitForTimeout(1_000);
    const bounds = await editor.boundingBox().catch(() => null);
    const point = await page.evaluate(({ name: wanted, bounds }) => {
      const hits = [];
      for (const element of document.querySelectorAll('span,div,li')) {
        if (element.childElementCount) continue;
        if (element.closest('[data-e2e="im-dialog"]')) continue;
        const text = (element.textContent || '').trim();
        if (!text || (text !== wanted && !text.startsWith(wanted))) continue;
        const rect = element.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) continue;
        if (bounds && (rect.y < bounds.y - 420 || rect.y > bounds.y + bounds.height + 120)) continue;
        hits.push({ text, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      }
      const exact = hits.find(item => item.text === wanted);
      if (exact) return { x: exact.x, y: exact.y };
      return hits.length === 1 ? { x: hits[0].x, y: hits[0].y } : null;
    }, { name, bounds }).catch(() => null);
    if (!point) {
      // 点不到就删掉已经敲进去的「@+前两个字」，退回纯文字，不留半截。
      for (let index = 0; index < [...probe].length + 1; index += 1) await page.keyboard.press('Backspace').catch(() => {});
      return false;
    }
    await page.mouse.click(point.x, point.y).catch(() => {});
    await page.waitForTimeout(500);
    await page.keyboard.type(' ').catch(() => {});
    return true;
  }

  // ---- 3) 在群里以本人身份发言 ----
  async groupSay(input = {}, { signal } = {}) {
    const dryRun = input.dryRun !== false;
    const groupName = String(input.group ?? '').trim();
    const text = String(input.text ?? '').trim();
    if (!groupName || [...groupName].length > 120) throw new TypeError('group 须为 1 到 120 字的群名。');
    if (!text || [...text].length > 500) throw new TypeError('text 须为 1 到 500 字。');
    // 真发先在「请求的群名」上过闸门（策略关闭/不在白名单/额度用尽/连续失败），不先动浏览器。
    let quota = null;
    if (!dryRun) quota = this.policy.checkWrite('group', { tool: 'douyin_group_say', target: groupName, explicit: input.explicit === true });
    const chat = await this.#chat();
    const listed = await chat.listGroups({ signal });
    if (listed.blocked || listed.loginRequired || listed.verificationRequired) throw new Error('群列表需要登录或验证，未继续。');
    const groups = Array.isArray(listed.groups) ? listed.groups : [];
    const matches = groups.filter(item => sameName(item.displayName, groupName));
    if (matches.length !== 1) {
      const names = groups.map(item => item.displayName).filter(Boolean).join('、') || '空';
      if (quota) this.policy.record({ tool: 'douyin_group_say', target: groupName, awemeId: null, dryRun: false, result: 'failed', reason: '群名未唯一匹配' });
      throw new Error(matches.length ? `群名「${groupName}」匹配到多个会话，不猜，已停止。` : `会话列表里没有「${groupName}」，未继续。（现有群：${names}）`);
    }
    const group = matches[0];
    const { policy, issues } = this.policy.read('group');
    const allowed = this.policy.allows('group', group.displayName);
    if (!dryRun && !allowed) {
      // 上面按请求名放行、解析出的群名却不在白名单：以更严的那个为准。
      throw new Error(issues.length ? issues.join('；') : `群「${group.displayName}」不在 state/group-say-policy.json 的 allow 名单里，未发言。`);
    }

    // ChatBrowser 只允许打开白名单里的群；这里只放行这一个已验证的群。
    chat.setGroupAllowlist([group.id]);
    if (dryRun) {
      chat.holdPanel();
      try {
        const opened = await chat.openGroup(group.id, { signal });
        if (!opened?.group?.displayName || !sameName(opened.group.displayName, group.displayName)) throw new Error('群标题回读与目标群不一致，未继续。');
        const screenshot = await chat.controller.withPage(page => this.#shot(page, 'group-say-dry.png')).catch(() => null);
        const result = {
          opened: true, dryRun: true, allowed, titleMatches: true,
          group: { id: group.id, displayName: opened.group.displayName || group.displayName },
          requested: groupName, text, screenshot,
          ...(allowed ? {} : { hint: `群「${group.displayName}」不在 group-say-policy.json 的 allow 名单里；dryRun 只做了打开与标题核对。` }),
          stopsAt: '已打开目标群并核对标题，dryRun 不写入、不发送。',
        };
        this.policy.record({ tool: 'douyin_group_say', target: group.displayName, awemeId: null, dryRun: true, result: 'dry-run', reason: '已打开群并核对标题（未发送）' });
        return result;
      } finally {
        chat.releasePanel();
        await chat.closePanel().catch(() => {});
      }
    }

    // sendInConversation 内部会先按回车再回读；没回读到就抛错——那时消息可能已经发出去了，
    // 所以这里一律按「结果不明」记录并返回，绝不重发。
    let receipt = null;
    try { receipt = await chat.sendInConversation(group.id, text, { signal }); }
    catch (error) {
      const reason = String(error?.message || error);
      this.policy.record({ tool: 'douyin_group_say', target: group.displayName, awemeId: null, dryRun: false, result: 'uncertain', reason });
      const shot = await chat.controller.withPage(page => this.#shot(page, 'group-say-uncertain.png')).catch(() => null);
      this.logEvent('group.say', { group: group.displayName, dryRun: false, confirmed: false, reason });
      return { opened: true, dryRun: false, allowed, confirmed: false, deliveryUncertain: true, group: { id: group.id, displayName: group.displayName }, text, screenshot: shot, reason: `${reason} 已按回车一次，可能已发出，请人工核对，未重试。` };
    }
    const confirmed = receipt?.sent === true && receipt?.confirmed === true;
    const result = confirmed ? 'sent' : receipt?.sent === false ? 'blocked' : 'uncertain';
    this.policy.record({
      tool: 'douyin_group_say', target: group.displayName, awemeId: null, dryRun: false, result,
      reason: confirmed ? '回读到一致的 outgoing 原文' : receipt?.reason || '发送后没有回读到一致的原文',
    });
    const screenshot = await chat.controller.withPage(page => this.#shot(page, confirmed ? 'group-say-sent.png' : 'group-say-uncertain.png')).catch(() => null);
    this.logEvent('group.say', { group: group.displayName, dryRun: false, confirmed });
    return {
      opened: true, dryRun: false, allowed, confirmed, deliveryUncertain: !confirmed && receipt?.sent !== false,
      group: { id: group.id, displayName: group.displayName }, text, screenshot,
      ...(quota ? { quota: { perDay: quota.policy.perDay, usedBefore: quota.used, remaining: quota.remaining } } : {}),
      ...(confirmed ? {} : { reason: receipt?.reason || '发送后没有回读到一致的原文，请人工核对，未重试。' }),
    };
  }

  status() {
    return {
      source: this.source,
      shotsDir: this.shotsDir,
      ...this.policy.status(),
      recent: this.policy.ledger().slice(-8),
      commentBox: { container: COMMENT_CONTAINER, editor: COMMENT_EDITOR, sendIcon: COMMENT_SEND_ICON, placeholder: COMMENT_PLACEHOLDER, publishPath: String(COMMENT_PUBLISH_PATH) },
      shareEntry: [...SHARE_ENTRY_SELECTORS],
    };
  }

  async close() {
    if (this.ownsChat && this.chatBrowser) await this.chatBrowser.close().catch(() => {});
    if (this.ownsController) await this.controller.close?.().catch(() => {});
  }
}

export default Interactor;
