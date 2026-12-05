#!/usr/bin/env node
// douyin-cmd.mjs —— 给网关 3199 用的抖音「手脚」：刷视频 / 搜索 / 分享 / 看视频
// 用法：node douyin-cmd.mjs '{"action":"search","args":{"query":"猫"}}'
// 共用插件自己的 CDP 9227 与 tab-dsh 锁（source=dsh），不会和插件抢标签页。
import { BrowserController } from '../douyin-agent/core.mjs';
import { Interactor } from '../douyin-agent/interact-service.mjs';
import { describeSharedFrames } from './social/web-dm.mjs';

async function describeCandidates(candidates) {
  for (const candidate of candidates) {
    candidate.summary = await describeSharedFrames(candidate.frames);
  }
}

async function main() {
  let input = {};
  try { input = JSON.parse(process.argv[2] || '{}'); } catch (e) { console.log(JSON.stringify({ ok: false, error: '参数不是 JSON：' + e.message })); return; }
  const action = String(input.action || 'status');
  const a = input.args || {};
  const controller = new BrowserController({ source: 'dsh' });
  try {
    let result;
    if (action === 'status') result = await controller.execute('douyin_status', {});
    else if (action === 'open') result = await controller.execute('douyin_open', {});
    else if (action === 'next') result = await controller.execute('douyin_next', {});
    else if (action === 'previous') result = await controller.execute('douyin_previous', {});
    else if (action === 'search') result = await controller.execute('douyin_search', { query: String(a.query || '').trim() });
    else if (action === 'open_video') result = await controller.execute('douyin_open_video', a.index !== undefined ? { index: a.index } : { url: a.url });
    else if (action === 'candidates') {
      const query = String(a.query || '').trim();
      if (!query) throw new Error('候选搜索需要一个筛选词。');
      const search = await controller.execute('douyin_search', { query });
      const candidates = [];
      const seen = new Set();
      const excludeIds = new Set(Array.isArray(a.excludeIds) ? a.excludeIds : []);
      for (const item of (search.searchResults || []).slice(0, 12)) {
        if (seen.size >= 3) break;
        const videoId = String(item.id || '');
        if (!/^\d{10,30}$/.test(videoId) || seen.has(videoId) || excludeIds.has(videoId)) continue;
        if (/^(?:大)?肥鱼$/u.test(query) && !/(?:肥鱼|DeepSeek小鲸鱼)/iu.test(item.title || '')) continue;
        seen.add(videoId);
        let opened;
        try { opened = await controller.execute('douyin_open_video', { url: `https://www.douyin.com/video/${videoId}` }); }
        catch { continue; }
        const video = opened.video || {};
        if (String(video.id || '') !== videoId) continue;
        if (/^(?:大)?肥鱼$/u.test(query) && !/(?:肥鱼|DeepSeek小鲸鱼)/iu.test(video.title || item.title || '')) continue;
        const observation = await controller.execute('douyin_observe', { seconds: 2, frames: 2 }).catch(() => null);
        const frames = Array.isArray(observation?.frames) ? observation.frames.filter(frame => frame.videoId === videoId && typeof frame.data === 'string' && frame.data.length <= 2_700_000).slice(0, 1).map(frame => ({
          mime: frame.mimeType, data: frame.data,
        })) : [];
        if (!frames.length) continue;
        candidates.push({ videoId, url: `https://www.douyin.com/video/${videoId}`,
          title: String(video.title || '').slice(0, 160), author: String(video.author || '').slice(0, 100),
          summary: String(observation.summary || observation.text || '').slice(0, 1000), frames });
      }
      if (candidates.length) await describeCandidates(candidates);
      result = { candidates };
    }
    else if (action === 'share') {
      const it = new Interactor({ source: 'dsh', controller });
      result = await it.shareVideo({ target: a.target, dryRun: a.dryRun !== false, note: a.note, videoUrl: a.videoUrl, url: a.url, awemeId: a.awemeId });
    } else if (action === 'video') {
      // 看一条抖音链接：打开它，把标题/作者/当前链接读回来
      const opened = await controller.execute('douyin_open_video', a.url ? { url: a.url } : { index: a.index });
      const st = await controller.execute('douyin_status', {});
      result = { opened, status: st };
    } else {
      console.log(JSON.stringify({ ok: false, error: '不认识的动作：' + action, actions: ['status', 'open', 'next', 'previous', 'search', 'open_video', 'share', 'video'] }));
      return;
    }
    console.log(JSON.stringify({ ok: true, action, result }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, action, error: e.message }));
  } finally {
    try { await controller.close(); } catch {}
  }
}

main();
