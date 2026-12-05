import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fishConfig } from '../../../src/fish-replies.js';
import { writeFishState } from '../../../src/fish-actions.js';

const error = (code, message, hint) => ({ ok: false, code, error: message, hint });
const channels = ['wechat', 'douyin-private', 'douyin-group'];
const id = value => typeof value === 'string' ? value.trim() : '';
const secret = () => randomBytes(32).toString('hex');
const validQuota = value => Number.isInteger(value) && value >= 1 && value <= 50;

export function createFishSettings({ runtime, bridgeBase, startBridge, wechat, douyin, wikiReady }) {
  let busy = '';
  const read = () => fishConfig(runtime.configFile);
  const save = change => {
    const next = read();
    change(next);
    writeFishState(runtime.configFile, next);
  };
  function initialize() {
    if (fs.existsSync(runtime.configFile)) return;
    writeFishState(runtime.configFile, {
      managed: true, enabled: true, port: Number(new URL(bridgeBase()).port), modelToken: secret(),
      channels: Object.fromEntries(channels.map(channel => [channel, { mode: 'legacy', token: secret() }])),
      owners: {}, unified: {},
      actions: { enabled: true, qqMode: 'legacy', destinations: {}, douyinWatch: { enabled: false } },
    });
  }

  async function bridgeHealth(cfg) {
    const token = cfg.channels?.wechat?.token;
    if (cfg.enabled !== true || typeof token !== 'string' || token.length < 32) return {};
    try {
      const response = await fetch(new URL('/api/fish/health', bridgeBase()), {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6_000), redirect: 'error',
      });
      return await response.json();
    } catch { return {}; }
  }
  async function status() {
    const cfg = read();
    const [health, wx, dy] = await Promise.all([
      bridgeHealth(cfg), Promise.resolve().then(() => wechat.status()).catch(() => ({})),
      Promise.resolve().then(() => douyin.status()).catch(() => ({})),
    ]);
    const entries = [
      ['qq', health.unified?.qq],
      ['wechat', health.unified?.wechat],
      ['douyin-private', health.unified?.['douyin-private']],
      ['douyin-group', health.unified?.['douyin-group']],
    ];
    return {
      ok: true, configured: fs.existsSync(runtime.configFile), managed: cfg.managed === true, busy,
      modelReady: health.modelReady === true, wikiReady: wikiReady(),
      watchEnabled: cfg.actions?.douyinWatch?.enabled === true,
      contexts: Object.fromEntries(entries.map(([channel, live]) => [channel, {
      configured: cfg.unified?.[channel]?.mode === 'active',
        active: live?.mode === 'active',
        ownerBound: live?.ownerBound === true || Boolean(cfg.owners?.[channel === 'douyin-private' ? 'douyin' : channel]),
      }])),
      wechat: {
        running: wx.running === true, ready: wx.dependencyReady === true, external: wx.mode === 'external',
        installing: wx.installing === true,
        candidates: (wx.candidates ?? []).map(({ label, senderId }) => ({ label, senderId })),
        capabilities: wx.capabilities ?? {},
        issue: wx.code === 'wechat_bundled' ? wx.error : '',
        groupCount: (wx.inbound ?? []).filter(value => String(value).endsWith('@chatroom')).length,
      },
      douyin: { login: dy.browser?.login || 'unknown', running: dy.worker?.running === true, groupCount: cfg.douyinGroups?.length ?? 0,
        share: dy.share || { enabled: false, perDay: 5 }, comments: dy.comments || { enabled: false, paused: false } },
      media: health.media || {},
      ownerHistory: health.ownerTranscript?.state ?? 'pending',
      pendingActions: health.actions?.queued || 0,
      uncertainActions: health.actions?.uncertain || 0,
    };
  }
  function setPlatform(cfg, platform, enabled) {
    const channel = platform === 'douyin' ? 'douyin-private' : platform;
    const mode = enabled ? 'active' : 'legacy';
    cfg.unified[channel] = { mode, scope: 'owner' };
    if (platform === 'qq') cfg.actions.qqMode = mode;
    else cfg.channels[channel].mode = mode;
    cfg.actions.destinations[platform] = enabled;
    if (platform === 'douyin') {
      const groupMode = enabled && cfg.douyinGroups?.length ? 'active' : 'legacy';
      cfg.channels['douyin-group'].mode = groupMode;
      cfg.unified['douyin-group'] = { mode: groupMode, scope: 'all' };
      if (!enabled) cfg.actions.douyinWatch.enabled = false;
    }
  }
  async function command(body) {
    if (process.platform !== 'win32') return error('fish.windows', '当前整合包需要 Windows', '在 Windows 的 DSH 桌面端配置平台');
    if (busy) return error('fish.busy', '正在处理另一个平台操作', '等操作完成后刷新状态');
    const action = body?.action;
    const allowed = ['initialize', 'start-bridge', 'wechat-install', 'wechat-start', 'douyin-start',
      'bind-wechat', 'bind-douyin', 'find-douyin-owner', 'set-platform', 'set-watch', 'set-douyin-share', 'set-douyin-comments',
      'set-douyin-groups', 'set-wechat-groups', 'set-wechat-voice'];
    if (!allowed.includes(action)) return error('fish.action', '未识别的设置操作', '刷新大肥鱼设置页');
    busy = action;
    try {
      if (action === 'initialize') {
        initialize();
        return { ok: true };
      }
      const cfg = read();
      if (cfg.managed !== true) return error('fish.external', '当前配置来自已有独立部署', '在原部署中管理，或在新的 DSH 用户目录使用整合包');
      if (action === 'start-bridge') {
        const result = await startBridge();
        if (result?.ok) save(next => { next.autoStart = true; });
        return result;
      }
      if (action === 'wechat-install') return await wechat.install();
      if (action === 'wechat-start') return await wechat.start();
      if (action === 'douyin-start') return await douyin.start();
      if (action === 'set-wechat-voice') {
        const result = await wechat.configure({ soundVolumeView: id(body.executable) });
        return result?.ok ? { ok: true } : result;
      }
      if (action === 'set-wechat-groups') {
        if (!cfg.owners.wechat || !Array.isArray(body.groups) || body.groups.length > 20 ||
            !body.groups.every(value => /^\d{5,30}@chatroom$/u.test(id(value)))) {
          return error('fish.wechat-groups', '无法保存微信群名单', '先绑定主人，再填写有效的微信群会话 ID');
        }
        const result = await wechat.configure({ inbound: [...new Set(body.groups.map(id))] });
        if (result?.ok) save(next => {
          const scope = body.groups.length ? 'all' : 'owner';
          next.unified.wechat = { mode: 'legacy', ...next.unified.wechat, scope };
          next.wechatGroups = new Set(body.groups.map(id)).size;
        });
        return result?.ok ? { ok: true } : result;
      }
      if (action === 'find-douyin-owner') {
        const name = id(body.name);
        if (!name || name.length > 100) return error('fish.identity', '需要填写抖音私聊显示名', '按抖音私信列表填写完整名字');
        const candidate = await douyin.verifyOwner({ name, uid: '' });
        if (!candidate?.accountId || !candidate.conversationId || candidate.identityVerified !== true || !/^[1-9]\d{4,24}$/u.test(candidate.senderId)) {
          return error('fish.binding', '无法从抖音核对唯一的私聊身份', '登录专用浏览器，将目标私聊留在会话列表后再查找');
        }
        return { ok: true, uid: candidate.senderId };
      }
      if (action === 'bind-wechat' || action === 'bind-douyin') {
        const platform = action === 'bind-wechat' ? 'wechat' : 'douyin';
        const name = id(body.name);
        const uid = id(body.uid);
        if (name.length > 100 || !name ||
            !(platform === 'wechat' ? /^wxid_[a-z0-9_-]+$/i : /^\d{5,25}$/).test(uid)) {
          return error('fish.identity', '需要填写私聊显示名和稳定账号标识', '填入要绑定的主人私聊，核对后再保存');
        }
        const result = await (platform === 'wechat' ? wechat : douyin).verifyOwner({ name, uid });
        const binding = result?.binding ?? result;
        if (!binding?.accountId || !binding.conversationId || binding.senderId !== uid) {
          return error('fish.binding', '未能核验主人私聊', '确认机器人已登录，并与该账号有一条已有私聊');
        }
        const previous = cfg.owners[platform];
        if (platform === 'douyin' && previous && (previous.accountId !== binding.accountId ||
            previous.conversationId !== binding.conversationId || previous.senderId !== uid || previous.target !== name)) {
          await douyin.configureShare({ enabled: false, perDay: 5 });
        }
        save(next => {
          next.owners[platform] = { accountId: binding.accountId, conversationId: binding.conversationId,
            senderId: binding.senderId, ...(platform === 'douyin' && { target: name }) };
        });
        return { ok: true };
      }
      if (typeof body.enabled !== 'boolean' && action !== 'set-douyin-groups') {
        return error('fish.enabled', '开关值无效', '刷新设置页后重试');
      }
      if (action === 'set-douyin-share') {
        const target = cfg.owners.douyin?.target;
        if (!validQuota(body.perDay) || (body.enabled && (!target || cfg.channels['douyin-private'].mode !== 'active'))) {
          return error('fish.share', '无法保存抖音分享权限', '先启用已核验的抖音私聊，每日额度填写 1 到 50 的整数');
        }
        return await douyin.configureShare({ enabled: body.enabled, target, perDay: body.perDay });
      }
      if (action === 'set-douyin-comments') {
        if (body.enabled && cfg.channels['douyin-private'].mode !== 'active') {
          return error('fish.comments', '抖音尚未启用', '核验并启用抖音主人私聊后，再选择是否允许公开评论');
        }
        return await douyin.configureComments({ enabled: body.enabled });
      }
      if (action === 'set-watch') {
        if (body.enabled && cfg.channels['douyin-private'].mode !== 'active') {
          return error('fish.watch', '抖音尚未启用', '先核验抖音主人私聊并开启统一回复');
        }
        save(next => { next.actions.douyinWatch.enabled = body.enabled; });
        return { ok: true };
      }
      if (action === 'set-douyin-groups') {
        const groups = Array.isArray(body.groups) && body.groups.length <= 20 && body.groups.every(
          group => id(group?.name) && id(group.name).length <= 100 && /^\d{10,25}$/.test(id(group.id)));
        if (!groups || !cfg.owners.douyin || cfg.channels['douyin-private'].mode !== 'active') {
          return error('fish.groups', '无法保存抖音群白名单', '启用抖音私聊，并填写每个群的显示名和稳定会话 ID');
        }
        save(next => {
          next.douyinGroups = body.groups.map(group => ({ name: id(group.name), id: id(group.id) }));
          const mode = body.groups.length ? 'active' : 'legacy';
          next.channels['douyin-group'].mode = mode;
          next.unified['douyin-group'] = { mode, scope: 'all' };
        });
        return { ok: true };
      }
      const platform = body.platform;
      if (!['qq', 'wechat', 'douyin'].includes(platform) || (body.enabled && platform !== 'qq' && !cfg.owners[platform])) {
        return error('fish.platform', '平台未绑定或不可用', '先核验对应的主人账号');
      }
      if (platform === 'wechat') {
        const result = await wechat.setEnabled(body.enabled);
        if (!result?.ok) return result;
      }
      if (platform === 'douyin' && !body.enabled) await douyin.configureShare({ enabled: false, perDay: 5 });
      save(next => {
        setPlatform(next, platform, body.enabled);
        if (platform === 'wechat' && next.wechatGroups) next.unified.wechat.scope = 'all';
        if (platform === 'qq') next.unified.qq.scope = body.enabled ? 'all' : 'owner';
      });
      return { ok: true };
    } catch {
      return error('fish.operation', '平台操作未完成', '检查平台是否已登录、依赖是否就绪，再刷新状态');
    } finally {
      busy = '';
    }
  }
  return { status, command, config: read };
}
