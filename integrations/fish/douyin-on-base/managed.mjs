import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserController, ensureDedicatedBrowser, inspectDedicatedBrowser } from '../douyin-agent/core.mjs';
import { resolveRuntimePaths } from '../douyin-agent/runtime-paths.mjs';
import { InteractPolicy } from '../douyin-agent/interact-policy.mjs';
import { replyStatus } from './social/web-channel.mjs';
import { readConversation } from './social/web-dm.mjs';
import { chatAdmission, readDouyinSettings, socialDir, stopFile } from './runtime.mjs';

const worker = fileURLToPath(new URL('./social/web-channel.mjs', import.meta.url));
const failure = (code, error, hint) => ({ ok: false, code, error, hint });
let starting;
const commentsController = new BrowserController({ source: 'dsh' });

export async function douyinStatus() {
  const { policy } = new InteractPolicy({ stateDir: resolveRuntimePaths().stateDir }).read('share');
  const state = await inspectDedicatedBrowser()
    ? await replyStatus()
    : await replyStatus({ inspectBrowser: async () => ({ login: 'unknown' }) });
  const comments = await commentsController.getComments().then(service => service.state()).catch(() => ({}));
  return { ...state, share: { enabled: policy.enabled, perDay: policy.perDay },
    comments: { enabled: comments.enabled === true, paused: comments.paused === true } };
}

export function startDouyin({ nodeExecutable = process.execPath, openBrowser = true } = {}) {
  if (starting) return starting;
  starting = (async () => {
    try {
      if (openBrowser) await ensureDedicatedBrowser({ signal: AbortSignal.timeout(40_000), nodeExecutable });
      else if (!await inspectDedicatedBrowser()) return { ok: true, waiting: 'browser' };
      const state = await replyStatus();
      if (state.browser.login !== 'logged-in') return { ok: true, browser: state.browser, waiting: 'login' };
      const admission = chatAdmission(readDouyinSettings());
      if (!admission.friends.length && !admission.groups.length) return { ok: true, waiting: 'owner' };
      fs.mkdirSync(socialDir, { recursive: true });
      if (fs.existsSync(stopFile)) fs.unlinkSync(stopFile);
      if (state.worker.running) return { ok: true, already: true };
      const child = spawn(nodeExecutable, [worker], {
        windowsHide: true, detached: true, stdio: 'ignore', cwd: path.dirname(worker),
      });
      const launched = await new Promise(resolve => {
        child.once('spawn', () => { child.unref(); resolve(true); });
        child.once('error', () => resolve(false));
      });
      if (launched) {
        for (let i = 0; i < 15; i += 1) {
          const status = await replyStatus({ inspectBrowser: async () => state.browser });
          if (status.worker.running) return { ok: true, running: true };
          await delay(350);
        }
      }
      return failure('douyin.worker', '抖音轮询未就绪', '查看大肥鱼状态，确认专用浏览器已登录');
    } catch {
      return failure('douyin.browser', '抖音专用浏览器未启动', '确认 Edge 已安装，专用浏览器端口可用');
    }
  })().finally(() => { starting = undefined; });
  return starting;
}

export function stopDouyin() {
  fs.mkdirSync(socialDir, { recursive: true });
  fs.writeFileSync(stopFile, '');
  return { ok: true };
}

export async function verifyDouyinOwner({ name, uid }) {
  if (!await inspectDedicatedBrowser()) return null;
  const chat = await readConversation(name, { exact: true, conversationKind: 'private', expectedPeerId: uid, discoverPeer: !uid });
  return chat.nativeIdentity?.identityVerified === true && (!uid || chat.nativeIdentity.senderId === uid) ? chat.nativeIdentity : null;
}

export function configureDouyinShare({ enabled, target, perDay }) {
  const policy = new InteractPolicy({ stateDir: resolveRuntimePaths().stateDir });
  policy.write('share', { enabled, perDay, allow: enabled ? [target] : [] });
  return { ok: true };
}

export async function configureDouyinComments({ enabled }) {
  try {
    const service = await commentsController.getComments();
    service.configure({ enabled }, { explicit: true });
    return { ok: true };
  } catch {
    return failure('douyin.comments', '自主评论许可未更新', '先核对抖音评论回执及已有评论状态，再刷新设置页');
  }
}
