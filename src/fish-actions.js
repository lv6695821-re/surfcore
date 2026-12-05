import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SENSITIVE_RE } from './sensitive.js';

const MINUTE = 60_000;
const MAX_AGE = 10 * MINUTE;
const PLATFORMS = new Map([['微信', 'wechat'], ['QQ', 'qq'], ['抖音', 'douyin']]);
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const platformName = platform => [...PLATFORMS].find(([, key]) => key === platform)?.[0] || platform;
const deniesAction = /(?:别|不要|不用|先不)\s*(?:再|帮我|给我|去抖音(?:上)?\s*)?\s*(?:找|搜|刷|发|转发|分享|评论|看|保存|收藏|用语音)/u;
const mediaActions = new Set(['searchDouyin', 'searchDouyinSticker', 'sendLink']);
const searchAgain = /^(?:再(?:找|搜)(?:给我)?\s*(?:一个|一条|一张|个|条|张)(?:别的|其他的|另外的|不一样的)?|换\s*(?:一个|一条|一张|个|条|张)|(?:你)?(?:去|在)抖音(?:上|里)?\s*(?:找|搜)(?:一下)?)\s*[吧呀呢啊。！!？?]*$/u;
const stickerReplacementRequest = /(?:再|又|继续|另外|换|改找|重新)\s*(?:去)?(?:抖音(?:上|里)?\s*)?(?:找|搜|翻|挑)(?:一张|一个|个|张|些|点)?(?:别的|其他的|另外的|新的|不一样的)?\s*(?:大肥鱼|猫咪|表情包|表情|图片|图)?(?:\s*(?:发|给|发给|发回)(?:我|给我)?)?|(?:这张|这个|那个)\s*(?:不要|不喜欢|不想要)[，, ]*(?:换|再找|重新找)(?:一张|一个|个|张)?(?:表情包|表情|图)?/u;
const statusQuestion = /(?:连上|连得上|连不上|连接(?:上|状态)?|通不通|互通|在线|离线|掉线|接入状态|接得上|接不上|碰得到|碰不到|摸得到|摸不到)|(?:能|可以)(?:不能|不可以)?\s*(?:碰到|摸到|接通|访问)/u;

export function mediaAcknowledgement(action) {
  if (action?.kind === 'searchDouyin') return '我去抖音找找。';
  if (action?.kind === 'searchDouyinSticker') return '我去抖音翻翻看。';
  if (action?.kind === 'sendLink') return '好，我把这条转过去。';
  if (action?.kind === 'platformStatus') return '我查一下现在的连接。';
  return '';
}

export function writeFishState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(tmp, file); return; }
      catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 4) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function douyinUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    const work = /^(?:www\.)?douyin\.com$/.test(url.hostname) && /^\/video\/(\d{10,30})\/?$/.exec(url.pathname);
    if (work) return 'https://www.douyin.com/video/' + work[1];
    if (url.hostname === 'v.douyin.com' && /^\/[a-zA-Z0-9_-]{3,40}\/?$/.test(url.pathname)) return url.origin + url.pathname;
  } catch {}
  return '';
}

export function douyinLinkIn(value) {
  return (String(value ?? '').match(/https:\/\/[^\s，。；！？、！）)<>“”「」]+/gu) ?? []).map(douyinUrl).find(Boolean) || '';
}

const scopeOf = source => hash([source.platform, source.accountId, source.conversationId, source.senderId]);
const stable = value => typeof value === 'string' && !!value && !value.startsWith('name:');
export function sameFishOwner(source, binding) {
  return source?.conversationKind === 'private' && source.identityVerified === true
    && ['accountId', 'conversationId', 'senderId'].every(key => stable(source[key]) && binding?.[key] === source[key]);
}

function explicitMediaRequest(command, match) {
  if (!match) return false;
  const prefix = command.slice(0, match.index).split(/[，,。！!？?；;\n]/u).at(-1).trim();
  return !prefix || /^(?:你)?(?:能不能|可不可以|能否)$/u.test(prefix) || /(?:大?肥鱼|请你?|给我|帮我|再|顺便|麻烦你?|(?:从|去)(?:你的?|共用)?图库(?:里|中)?|在(?:你的?|我的?)?(?:微信|QQ|抖音)(?:上|里|私聊)?)$/iu.test(prefix);
}

function crossTarget(value) {
  const candidate = /(?:转发|分享|发|转)(?:给\s*我?|到\s*我?|我)?的?\s*(微信|QQ|抖音)(?=$|[\s，。；！？!?.]|私聊|上|里|给我)/iu.exec(value);
  return candidate ? PLATFORMS.get(/^qq$/i.test(candidate[1]) ? 'QQ' : candidate[1]) : '';
}

function mediaTarget(value) {
  const candidate = /在(?:我的|我)?\s*(微信|QQ|抖音)(?:私聊|上|里)?\s*(?:给我|帮我)?\s*(?:发|回|用)/iu.exec(value);
  return crossTarget(value) || (candidate ? PLATFORMS.get(/^qq$/i.test(candidate[1]) ? 'QQ' : candidate[1]) : '');
}

export function interpretFishAction(value, previous, sourcePlatform) {
  const command = text(value, 1000);
  if (!command || deniesAction.test(command)) return null;
  const link = douyinLinkIn(command);
  const request = command.replace(/[“「"][^”」"]*[”」"]/gu, '');
  const namedTarget = /(?:转发|发|分享)[^。！？\n]{0,55}(?:到|给)(?:我(?:的)?)?(微信|QQ|抖音)(?:私聊|上|里)?[。！!？?]*$/iu.exec(request)?.[1];
  const target = crossTarget(request) || PLATFORMS.get(namedTarget?.toUpperCase());
  const to = mediaTarget(request);
  const destination = to ? { target: to } : {};
  const looksForNewWork = /(?:找|搜|挑|推荐)[^。！？\n]{0,48}(?:视频|作品)/u.test(command);
  const searchCommand = command
    .replace(/(?:发|转发|分享)(?:到|给)(?:我|我的)?(?:微信|QQ|抖音)(?:私聊|上|里)?[。！!？?]*$/iu, '')
    .replace(/(?:发|转发|分享)(?:给我|给你|回我)[。！!？?]*$/iu, '')
    .trim();
  const sticker = /((?:去|在|上)?抖音(?:上|里)?\s*(?:帮我|给我)?\s*)?(?:搜索|搜|找|挑)(?:一下|个|一张|张|一点|点|几张)?\s*([^，。；！？、\n]{0,40}?)表情包([^。；！？\n]{0,60})/u.exec(command);
  const sendsPhoto = value => /(?:发(?:回|给我|我|到)|发(?:一张|一份)给我|给我发|转发)/u.test(value);
  if (explicitMediaRequest(command, sticker) && !/图库|表情库/u.test(sticker[2])
      && !/从(?:共用)?图库|表情库/u.test(command)
      && (sticker[1] || sticker[2].trim() || sourcePlatform === 'douyin' || /存|收藏/u.test(sticker[3]))) {
    const subject = sticker[2].replace(/^(?:一个|一张|几张|一些|一点|几个)\s*|的$/gu, '').trim();
    const send = sendsPhoto(sticker[3]);
    return { kind: 'searchDouyinSticker', query: subject + '表情包', ...(send ? { send, ...destination } : {}) };
  }
  const voice = /(?:(?:用)?语音\s*(?:给我)?\s*(?:说|念|回答(?:我)?|回(?:复)?(?:我|这句)?)|(?:发|回)(?:给我|我)?\s*(?:一条|一段|条|段|个)?\s*语音)(.*)$/u.exec(command);
  const voiceQuestion = voice && /(?:什么|啥|怎么|哪些|哪个|多少|吗|呢)\s*$/u.test(command.slice(0, voice.index))
    && /^(?:用)?语音\s*(?:给我)?\s*(?:回答|回复|回我)/u.test(voice[0]);
  if (explicitMediaRequest(command, voice) || voiceQuestion) {
    const said = /^(?:用)?语音\s*(?:给我)?\s*(?:说|念)/u.test(voice[0]) ? voice[1] : /^(?:里\s*)?(?:说|念)\s*(.+)/u.exec(voice[1].trim())?.[1] || '';
    const raw = said.replace(/^[:：\s]+/u, '');
    const quoted = /^[“「"]([^”」"]+)[”」"]/u.exec(raw);
    const suffix = /[，,]\s*(?:再|然后)?\s*发(?:到|给)?(?:我(?:的)?)?(?:微信|抖音|QQ)(?:上|里|私聊)?[。！!\s]*$/iu.exec(raw);
    const speech = quoted?.[1] || (suffix ? raw.slice(0, suffix.index) : raw);
    const voiceTarget = raw ? mediaTarget(command.slice(0, voice.index) + voice[0].slice(0, -voice[1].length) +
      (quoted ? raw.slice(quoted[0].length) : suffix?.[0] || '')) : to;
    return { kind: 'sendVoice', ...(speech ? { speech: speech.trim() } : {}), ...(voiceTarget ? { target: voiceTarget } : {}) };
  }
  const sendSticker = /(?:发|回|贴)(?!来|的|过|了)\s*(?:给我|我)?\s*(?:一张|一个|张|个)?\s*(?:你(?:收藏|刚存|刚收藏)的|(?:你的?|共用)?图库(?:里|中)?的?)?\s*([^，。；！？、\n]{0,32}?)(?:表情包|表情(?=$|[，。；！？\s])|图片|图(?=$|[，。；！？\s]))/u.exec(command);
  if (explicitMediaRequest(command, sendSticker) && !/存|收藏|做成/u.test(command.slice(sendSticker.index + sendSticker[0].length))) {
    const query = sendSticker[1].replace(/的$/u, '').trim();
    return { kind: 'sendSticker', query, ...destination };
  }
  const resendSticker = /^(?:(?:把|将)\s*)?(?:(?:刚才|刚刚)(?:从|在|去)?抖音(?:找|搜|存)的|刚才的|刚存的|那个|这张)?\s*(?:表情包|表情|图)?\s*(?:再?发|发回|发给我|给我发|再次发)(?:我)?\s*[。！!？?]*$/u.test(command)
    || /^(?:再次|再)发我\s*[。！!？?]*$/u.test(command)
    || /刚才.*抖音.*(?:存|找|搜).*表情包.*发我/u.test(command);
  if (resendSticker && previous?.stickerQuery) {
    return { kind: 'sendSticker', query: previous.stickerQuery };
  }
  if (target && (link || previous?.url) && (link || !looksForNewWork && (/链接|这条|那条|刚才|刚刚|它/u.test(command)
      || /^(?:(?:请|帮我|给我|把)\s*)*(?:视频|作品)\s*(?:转发|转|发|分享)/u.test(command)))) {
    return { kind: 'sendLink', target, url: link || previous.url };
  }
  if (/^(?:(?:请|帮我|给我|把|肥鱼[，, ])\s*)*(?:转发|转给我|再发|发给我|(?:把)?(?:这|那|刚才的|我刚(?:发|分享)的).{0,26}(?:转发|发|分享))/u.test(command)
      && (link || previous?.url) && /视频|作品|链接|这条|那条|转发给我|转给我/u.test(command)) {
    return { kind: 'sendLink', target: target || sourcePlatform, url: link || previous.url };
  }
  if (/(?:评论区|评论|热评|留言区)/u.test(command) &&
      /(?:看看?|读|讲讲|说说|总结|怎么样|怎么说|吵什么|聊什么|在说什么|有些什么|写了什么)/u.test(command)) {
    const url = link || previous?.url;
    return url ? { kind: 'readDouyinComments', url } : null;
  }
  const posting = /(?:发|留|写)(?:一条|一句)?(?:公开)?评论\s*[:：]\s*(.+)$/u.exec(command);
  if (posting && (link || previous?.url) && !SENSITIVE_RE.test(posting[1])) {
    return { kind: 'commentDouyin', url: link || previous.url, comment: text(posting[1], 200) };
  }
  const platforms = [...PLATFORMS].filter(([name]) => new RegExp(name, 'iu').test(command)).map(([, key]) => key);
  if (platforms.length && statusQuestion.test(command)
      && !/(?:搜|找|转发|分享|发到|发给|保存|收藏|评论)/u.test(command)) {
    return { kind: 'platformStatus', platforms };
  }
  const recentPlatforms = previous?.statusPlatforms ?? (previous?.search && ['douyin']);
  if (!platforms.length && recentPlatforms?.length && /^(?:(?:让你去)?(?:也|还|还是|现在)?\s*(?:碰不到|摸不到|连不上|接不上|通不通)|你刚才不是说通了)[吗嘛呢？?。！!]*$/u.test(command)) {
    return { kind: 'platformStatus', platforms: recentPlatforms };
  }
  if (/分享的?(?:抖音)?(?:视频|作品)|(?:刚发|刚分享)的(?:抖音)?(?:视频|作品)/u.test(command)
      && /看|读|打开|理解|内容|讲讲/u.test(command)) return null;
  const followUp = /^(?:再(?:找|搜|发|分享|推荐)(?:给我)?|换)\s*(?:一个|一条|个|条)(?:别的|其他的|另外的|不一样的)?[吧呀呢啊。！!？?]*$/u.test(command);
  const stickerFollowUp = /^(?:那)?(?:再找一轮|找别的|换一张|再找一张(?:别的)?(?:表情)?(?:包)?|大肥鱼但是不要这张|不要这张|再找一张发我|换一张发我)[吧呀呢啊。！!？?]*$/u.test(command)
    || /^(?:去)?抖音(?:上|里)?再找一张(?:大肥鱼)?表情(?:包)?发(?:给我|我)?[吧呀呢啊。！!？?]*$/u.test(command);
  const search = /(?:(?:去|在|上)?抖音(?:上|里)?\s*)?(?:搜索|找|搜|挑|推荐|来|分享|发)(?:给我)?\s*(?:(?:在|去)?抖音(?:上|里)?)?\s*(?:一下|一条|一个|条|个|些)?\s*([^，。；！？、\n]{0,48}?)(?:抖音\s*(?:视频|作品|链接)|视频|作品)(?:链接)?/u.exec(searchCommand);
  if ((searchAgain.test(command) || stickerFollowUp || stickerReplacementRequest.test(command))
      && previous?.search?.kind === 'searchDouyinSticker') {
    const { query, send, target } = previous.search;
    return { kind: 'searchDouyinSticker', query, different: true, ...(previous.workId && { excludeId: previous.workId }),
      ...(send && { send: true }), ...(target && { target }) };
  }
  if (searchAgain.test(command) && previous?.search?.kind === 'searchDouyin' && !previous?.query) {
    return { kind: 'searchDouyin', query: previous.search.query, ...(previous.workId && { excludeId: previous.workId }) };
  }
  if (followUp && previous?.query) return { kind: 'searchDouyin', query: previous.query, excludeId: previous.videoId };
  if (sourcePlatform === 'douyin' && /^(?:给我|帮我)?(?:分享|推荐|发)(?:一个|一条|个|条)[吧吗呀呢啊。！？!?]*$/u.test(command)) {
    return { kind: 'searchDouyin', query: '好看 有趣' };
  }
  if (explicitMediaRequest(searchCommand, search)) {
    if (link && /链接/u.test(command)) return { kind: 'sendLink', target: target || sourcePlatform, url: link };
    const query = search[1].replace(/^(?:一下|点|点儿|一条|一个)\s*|(?:的|一些)$/gu, '').trim();
    if (/^(?:到|给|去|我让你找|我说过|刚才说|你说|我(?:刚)?分享|这条|那条)/u.test(query)) return null;
    return { kind: 'searchDouyin', query: text(query || '有趣', 60), ...(target ? { target } : {}) };
  }
  return null;
}

export function createFishActions({ file, config, execute, deliver, writeExperience, commentReply, saveSticker, pickSticker,
  synthesizeVoice, onDelivered, now = Date.now, log }) {
  let state;
  let running = false;
  function read() {
    if (state) return state;
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value.jobs || !value.inbound || !value.context) throw new Error('跨端任务记录格式无效');
      state = value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      state = { jobs: {}, inbound: {}, context: {} };
    }
    return state;
  }
  function update(change) {
    const current = read();
    const next = { jobs: { ...current.jobs }, inbound: { ...current.inbound }, context: { ...current.context } };
    change(next);
    const expireAt = now() - 14 * 24 * 60 * MINUTE;
    for (const field of ['jobs', 'inbound', 'context']) {
      next[field] = Object.fromEntries(Object.entries(next[field]).filter(([, item]) => item.at >= expireAt)
        .sort((a, b) => b[1].at - a[1].at).slice(0, 2000));
    }
    writeFishState(file, next);
    state = next;
  }
  function setJob(id, change) {
    update(next => { next.jobs[id] = { ...next.jobs[id], ...change }; });
  }
  function approve(source, action, settings = config()) {
    return settings.enabled === true && settings.modes?.[source.channel] === 'active'
      && (source.unified !== true || settings.unified?.[source.channel]?.mode === 'active')
      && sameFishOwner(source, settings.owners?.[source.platform])
      && (action.kind !== 'commentDouyin' || settings.ownerComments === true);
  }
  function targetFor(source, platform, settings = config()) {
    const binding = settings.owners?.[platform];
    if (!binding || !['accountId', 'conversationId', 'senderId'].every(key => stable(binding[key]))) return null;
    if (platform === source.platform) return { ...binding, platform };
    const channel = platform === 'douyin' ? 'douyin-private' : platform;
    if (settings.destinations?.[platform] !== true || settings.modes?.[channel] !== 'active') return null;
    return { ...binding, platform };
  }
  function observe(source) {
    const settings = config();
    if (settings.enabled !== true || settings.modes?.[source.channel] !== 'active'
        || !sameFishOwner(source, settings.owners?.[source.platform])) return;
    const scope = scopeOf(source);
    if (read().inbound[scope]?.messageId === source.messageId) return;
    update(next => { next.inbound[scope] = { messageId: source.messageId, at: now() }; });
  }
  function prepare(source, input, workUrl, earlierInputs = []) {
    const settings = config();
    if (settings.enabled !== true || settings.modes?.[source.channel] !== 'active'
        || !sameFishOwner(source, settings.owners?.[source.platform])) return null;
    const scope = scopeOf(source);
    const last = read().inbound[scope];
    let previous = read().context[scope];
    if (!previous || now() - previous.at > 30 * MINUTE || (last?.messageId !== previous.sourceMessageId
        && last?.messageId !== source.messageId)) previous = null;
    observe(source);
    if (deniesAction.test(input)) return null;
    const recentWork = douyinUrl(workUrl);
    const recentJobs = Object.values(read().jobs).filter(job => job.scope === scope && job.role === settings.role
      && job.source.messageId !== source.messageId && job.at > now() - 30 * MINUTE && job.status !== 'superseded');
    const ownerJobs = Object.values(read().jobs).filter(job => job.role === settings.role
      && job.at > now() - 30 * MINUTE && job.status !== 'superseded'
      && job.source?.unified === true && sameFishOwner(job.source, settings.owners?.[job.source.platform]));
    const search = recentJobs.find(job => ['searchDouyin', 'searchDouyinSticker'].includes(job.action.kind))
      || ownerJobs.find(job => ['searchDouyin', 'searchDouyinSticker'].includes(job.action.kind));
    const stickerJob = [...ownerJobs].filter(job => job.action.kind === 'searchDouyinSticker'
      && (job.status === 'confirmed' || (job.status === 'uncertain' && job.workId && job.action.send === true)))
      .sort((a, b) => b.at - a.at)[0];
    const status = recentJobs.find(job => job.action.kind === 'platformStatus');
    const context = { ...previous, ...(recentWork && { url: recentWork }), search: search?.action,
      stickerQuery: stickerJob?.action.query,
      workId: search?.workId, statusPlatforms: status?.action.platforms };
    const interpret = value => ({ value, action: interpretFishAction(value, context, source.platform) });
    const earlier = earlierInputs.map(interpret);
    const requested = interpret(input);
    const bufferedSearch = searchAgain.test(input) && earlier.find(item =>
      ['searchDouyin', 'searchDouyinSticker'].includes(item.action?.kind));
    const triggered = bufferedSearch || (requested.action ? requested : earlier.find(item => item.action));
    if (!triggered) return searchAgain.test(input) && /抖音/u.test(input)
      ? { text: '你想让我去抖音找什么，视频还是表情包？' } : null;
    const { action, value } = triggered;
    if (['searchDouyin', 'sendLink'].includes(action.kind) && /(?:链接|网址)/u.test(value)) action.linkOnly = true;
    if (source.platform === 'douyin' && !source.unified && action.kind === 'searchDouyin' && !action.target && !/链接/u.test(value)) return null;
    if (!approve(source, action, settings)) return { text: '这边还没开启从聊天发公开评论。' };
    const target = action.target && targetFor(source, action.target, settings);
    if (action.target && !target) return { text: '这个平台的私聊还没设置为可发送的目标。' };
    if (action.kind === 'sendVoice' && (action.speech?.length > 120 || SENSITIVE_RE.test(action.speech || ''))) {
      return { text: '换一句不含敏感信息、120 字以内的话吧。' };
    }
    const id = hash([scope, source.messageId, action.kind]);
    return { id, action, requestedAt: now(), role: settings.role, targetScope: target ? scopeOf(target) : '', duplicate: Boolean(read().jobs[id]) };
  }
  function canStart(source, plan) {
    const settings = config();
    if (!plan?.id || !plan.action || !approve(source, plan.action, settings)) return false;
    const scope = scopeOf(source);
    if (plan.id !== hash([scope, source.messageId, plan.action.kind])) return false;
    if (!Number.isFinite(plan.requestedAt)) return read().inbound[scope]?.messageId === source.messageId &&
      (!Object.hasOwn(plan, 'role') || plan.role === settings.role);
    if (plan.role !== settings.role || now() - plan.requestedAt > MAX_AGE) return false;
    if (!plan.action.target) return true;
    const target = targetFor(source, plan.action.target, settings);
    return target && plan.targetScope === scopeOf(target);
  }
  function queue(source, plan, replyText) {
    if (!canStart(source, plan)) return false;
    if (read().jobs[plan.id]) return false;
    if (Object.values(read().jobs).filter(item => ['queued', 'running', 'dispatching'].includes(item.status)).length >= 32) {
      log?.('跨端任务达到并发队列上限');
      return false;
    }
    const action = { ...plan.action };
    if (action.kind === 'sendVoice' && !action.speech) {
      const spoken = text(replyText, 120);
      action.speech = spoken && !SENSITIVE_RE.test(spoken) ? spoken : '我在呢。';
    }
    update(next => { next.jobs[plan.id] = {
      id: plan.id, at: now(), requestedAt: plan.requestedAt, scope: scopeOf(source), role: plan.role ?? config().role,
      targetScope: plan.targetScope, source, action, status: 'queued',
    }; });
    void drain().catch(() => log?.('跨端任务无法更新状态'));
    return true;
  }
  function current(job) {
    return now() - job.at <= MAX_AGE && canStart(job.source, job);
  }

  function progress(source, input) {
    if (!/^(?:(?:肥鱼|大肥鱼)[，, ]*)?(?:现在呢|怎么样了|好了吗|找到(?:了)?[吗没]|搜到(?:了)?[吗没]|发(?:出)?了[吗没]|发过去了[吗没]|存好(?:了)?[吗没]|还没(?:找到|发|存)吗?)\s*[？?。！!]*$/u.test(input)) return '';
    const job = Object.values(read().jobs).find(row => row.scope === scopeOf(source)
      && mediaActions.has(row.action.kind) && now() - row.at <= MAX_AGE && approve(source, row.action));
    if (!job) return '';
    if (job.targetConfirmed && !job.report) return '这条已经确认送达了。';
    if (job.mediaConfirmed && !job.report) return '图片已经确认送达了。';
    if (['queued', 'running', 'dispatching'].includes(job.status)) return '这条已经接下了，还在处理。';
    if (job.status === 'confirmed') return job.report || '上一条处理完了，结果在刚才的回复里。';
    if (job.status === 'uncertain') return '这次的送达还没确认。';
    return '这条没有送达。';
  }
  async function recordDelivery(job, target, body, operationId) {
    if (!onDelivered || target.platform !== job.source.platform) return;
    const delivered = body.image ? '（已发送一张表情图）' : body.voice ? '（语音）' + job.action.speech : [body.text, body.url].filter(Boolean).join('\n');
    if (delivered) await Promise.resolve().then(() => onDelivered(job.source, { operationId, text: delivered })).catch(() => log?.('跨端动作回执写入对话失败'));
  }
  async function send(job, target, body, suffix) {
    if (!current(job) || !target) return null;
    setJob(job.id, { status: 'dispatching' });
    const beforeDispatch = () => current(job)
      && sameFishOwner({ ...target, conversationKind: 'private', identityVerified: true }, targetFor(job.source, target.platform));
    const operationId = hash([job.id, suffix]);
    try {
      const receipt = await deliver(target, body, { operationId, beforeDispatch });
      if (receipt?.status === 'confirmed') await recordDelivery(job, target, body, operationId);
      return receipt ?? { status: 'uncertain' };
    }
    catch { return { status: 'uncertain' }; }
  }
  async function resultFor(job) {
    const action = job.action;
    const signal = AbortSignal.timeout(120_000);
    if (action.kind === 'sendLink') return { url: action.url };
    if (action.kind === 'sendSticker') {
      const picked = await Promise.resolve().then(() => pickSticker?.(action.query)).catch(() => null);
      return picked?.ok && picked.path ? { image: picked.path } : { text: '表情库里没找到合适的图，换个词找找？' };
    }
    if (action.kind === 'sendVoice') {
      if ((action.target || job.source.platform) === 'douyin') return { text: '抖音这边目前只能回文字，语音可以发微信或 QQ。' };
      const voice = await Promise.resolve().then(() => synthesizeVoice?.(action.speech, {
        operationId: hash([job.id, 'voice']), signal,
      })).catch(() => null);
      return voice ? { voice } : { text: '语音这次没合成出来。' + action.speech };
    }
    let raw;
    try {
      raw = await execute(action.kind, { query: action.query, excludeId: action.excludeId, url: action.url, platforms: action.platforms,
        text: action.comment, ...(action.kind === 'commentDouyin' ? { dryRun: false } : {}),
        beforeDispatch: () => current(job) }, { signal });
    } catch {}
    if (action.kind === 'platformStatus') {
      const levels = { online: '可连接', offline: '桥或登录未就绪', unknown: '暂时没核实到' };
      return { text: action.platforms.map(platform => platformName(platform) + (levels[raw?.platforms?.[platform]] || levels.unknown)).join('，') + '。' };
    }
    if (action.kind === 'searchDouyinSticker') {
      if (raw?.code === 'douyin_search_upstream') return { text: '抖音搜索页刚才返回了网关错误，这次没存上。等它恢复再试。' };
      if (raw?.code === 'douyin_login') return { text: '抖音搜索页需要重新登录或验证，这次没取到图。' };
      if (!raw?.ok) return { text: raw?.code === 'douyin_no_sticker_image'
        ? '这次没搜到能取原图的图文，换个关键词试试。' : '抖音这次没返回可核对的搜索结果，等会儿再试。' };
      if (!current(job)) return {};
      const saved = await Promise.resolve().then(() => saveSticker?.(job.source,
        { bytes: raw.bytes, workId: raw.workId, query: action.query }, () => current(job))).catch(() => null);
      if (action.different && saved?.duplicate) {
        return { text: '这次翻到的还是库里那张，暂时没找到另一张。', workId: raw.workId };
      }
      return { text: saved?.ok ? (saved.duplicate ? '我找的这张已经在共用表情库里啦。' : '找到一张，已经存进我的共用表情库。')
        : '图拿到了，但这次没存进表情库。', workId: raw.workId,
        ...(saved?.ok && action.send && saved.path ? { image: saved.path, saved: true } : {}) };
    }
    if (action.kind === 'commentDouyin' && raw?.status === 'uncertain') return { text: '抖音这次没给我确定的评论回执。' };
    if (!raw?.ok) return { text: action.kind === 'searchDouyin'
      ? raw?.code === 'douyin_login' ? '抖音搜索页需要重新登录或验证。'
        : '抖音搜索这次没返回可核对的结果。'
      : action.kind === 'readDouyinComments' ? '这条的评论区我刚才没读到。' : '这次评论没得到发送确认。' };
    if (action.kind === 'commentDouyin') return { text: '刚在那条作品下面留了评论。', url: action.url };
    if (action.kind === 'searchDouyin') {
      const candidate = raw.videos?.find(item => item.id !== action.excludeId && douyinUrl(item.url));
      if (!candidate) return { text: '这次没找到合适的新作品。' };
      return { text: '给你找了一条，看看合不合你口味。', url: douyinUrl(candidate.url), videoId: candidate.id, query: action.query };
    }
    const comments = Array.isArray(raw.comments) ? raw.comments.slice(0, 12).map(item => text(item?.text, 240)).filter(Boolean) : [];
    if (!comments.length) return { text: '这条评论区目前没读到能聊的内容。', url: action.url };
    const evidence = { title: text(raw.video?.title, 160), comments, source: job.source };
    const summary = commentReply ? await commentReply(evidence).catch(() => '') : '';
    const url = douyinUrl(raw.video?.url) || action.url;
    return { text: summary || '我读到了评论，暂时没提炼出能分享的内容。',
      url, videoId: raw.video?.id, commentSummary: summary };
  }
  async function drain() {
    if (running || config().enabled !== true) return;
    running = true;
    try {
      for (const job of Object.values(read().jobs).filter(item => item.status === 'queued').sort((a, b) => a.at - b.at)) {
        if (!current(job)) { setJob(job.id, { status: 'superseded' }); continue; }
        setJob(job.id, { status: 'running' });
        const result = await resultFor(job);
        if (!current(job)) { setJob(job.id, { status: 'superseded' }); continue; }
        const workId = result.workId || result.videoId;
        if (workId) setJob(job.id, { workId });
        const dest = job.action.target;
        const media = result.image ? { image: result.image } : result.voice ? { voice: result.voice } : null;
        let completion = result.text || (media ? '' : '这条给你。');
        if (media) {
          const platform = dest || job.source.platform;
          const outcome = await send(job, targetFor(job.source, platform), media, 'media');
          if (!outcome) { setJob(job.id, { status: 'superseded' }); continue; }
          if (outcome.status !== 'confirmed') {
            setJob(job.id, { status: outcome.status === 'not_sent' ? 'not_sent' : 'uncertain', failedAt: platform });
            await deliverFailure(job, platform, outcome.status, result.saved);
            continue;
          }
          setJob(job.id, { status: 'running', mediaConfirmed: true });
          if (platform !== job.source.platform) {
            const kind = result.image ? '表情' : '语音';
            completion = [completion, kind + '发到你的' + platformName(platform) + '了。'].filter(Boolean).join('');
          }
        }
        if (dest && dest !== job.source.platform && result.url) {
          const outbound = await send(job, targetFor(job.source, dest),
            { url: result.url, ...(dest === 'douyin' && { card: !job.action.linkOnly }) }, 'target');
          if (!outbound) { setJob(job.id, { status: 'superseded' }); continue; }
          if (outbound.status !== 'confirmed') {
            setJob(job.id, { status: outbound.status === 'not_sent' ? 'not_sent' : 'uncertain', failedAt: dest });
            await deliverFailure(job, dest, outbound.status);
            continue;
          }
          setJob(job.id, { status: 'running', targetConfirmed: true });
          completion = (dest === 'douyin' && !job.action.linkOnly ? '作品卡' : '链接') + '发到你的' + platformName(dest) + '了。';
        }
        const toOrigin = job.action.kind === 'searchDouyin' || job.action.kind === 'sendLink';
        if (toOrigin && result.url && job.source.platform === 'douyin' && (!dest || dest === 'douyin') && !job.action.linkOnly) {
          const outcome = await send(job, targetFor(job.source, 'douyin'), { url: result.url, card: true }, 'card');
          if (outcome?.status !== 'confirmed') {
            setJob(job.id, { status: outcome?.status === 'uncertain' ? 'uncertain' : 'not_sent', failedAt: 'douyin' });
            await deliverFailure(job, 'douyin', outcome?.status ?? 'not_sent');
            continue;
          }
          setJob(job.id, { status: 'running', targetConfirmed: true });
          completion = result.text || '这条作品卡给你。';
        }
        if (completion) {
          const sendUrl = toOrigin && (!dest || dest === job.source.platform)
            && (job.source.platform !== 'douyin' || job.action.linkOnly);
          const outcome = await send(job, targetFor(job.source, job.source.platform),
            { text: completion, url: sendUrl ? result.url : undefined }, 'origin');
          if (!outcome) { setJob(job.id, { status: 'superseded' }); continue; }
          if (outcome.status !== 'confirmed') {
            setJob(job.id, { status: outcome.status === 'not_sent' ? 'not_sent' : 'uncertain', failedAt: job.source.platform });
            continue;
          }
        }
        update(next => {
          next.jobs[job.id] = { ...next.jobs[job.id], status: 'confirmed',
            ...(mediaActions.has(job.action.kind) && completion ? { report: completion } : {}) };
          if (result.url) next.context[job.scope] = { at: now(), url: result.url, videoId: result.videoId,
            query: result.query, sourceMessageId: job.source.messageId };
        });
        if (result.commentSummary) writeExperience?.({ platform: 'douyin', sourceId: 'comments:' + (result.videoId || result.url),
          text: '看过这条抖音的公开评论。' + result.commentSummary, at: now(), url: result.url });
      }
    } finally {
      running = false;
      if (Object.values(read().jobs).some(item => item.status === 'queued')) queueMicrotask(() => {
        void drain().catch(() => log?.('跨端任务无法更新状态'));
      });
    }
  }
  async function deliverFailure(job, dest, status, saved) {
    const failure = status === 'not_sent' ? platformName(dest) + '这次没发出去。' : platformName(dest) + '这次的送达回执还没确认。';
    const body = { text: (saved ? '图已经存好。' : '') + failure };
    // Keep the uncertain target outcome while attempting a separate status message.
    if (!current(job)) return;
    const target = targetFor(job.source, job.source.platform);
    if (!target) return;
    const operationId = hash([job.id, 'status']);
    const receipt = await Promise.resolve().then(() => deliver(target, body,
      { operationId, beforeDispatch: () => current(job)
        && sameFishOwner({ ...target, conversationKind: 'private', identityVerified: true }, targetFor(job.source, target.platform)) })).catch(() => null);
    if (receipt?.status === 'confirmed') await recordDelivery(job, target, body, operationId);
  }
  function recover() {
    if (running || config().enabled !== true) return;
    if (Object.values(read().jobs).some(item => item.status === 'running' || item.status === 'dispatching')) {
      update(next => {
        for (const [id, job] of Object.entries(next.jobs)) {
          if (job.status === 'running' || job.status === 'dispatching') {
            next.jobs[id] = { ...job, status: 'uncertain', interrupted: true };
          }
        }
      });
    }
    void drain().catch(() => log?.('跨端任务恢复失败'));
  }
  function status() {
    const settings = config();
    if (!settings.enabled) return { enabled: false };
    try {
      const jobs = Object.values(read().jobs);
      const counts = Object.groupBy(jobs, item => item.status);
      const latest = jobs[0];
      return { enabled: true, modes: settings.modes, queued: counts.queued?.length ?? 0, running,
        uncertain: counts.uncertain?.length ?? 0, last: latest && { status: latest.status, action: latest.action.kind, failedAt: latest.failedAt, at: latest.at },
        douyinOwner: settings.owners?.douyin ? 'configured' : 'missing-binding' };
    } catch { return { enabled: true, error: '跨端任务记录无法读取' }; }
  }
  return { observe, prepare, canStart, queue, recover, status, progress,
    isLatest: source => config().enabled === true && read().inbound[scopeOf(source)]?.messageId === source.messageId };
}
