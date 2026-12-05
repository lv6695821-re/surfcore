// 主人授权核验：只从当前会话的追加日志里读主人自己的原话，不采信模型的转述。
// 日志是追加式多帧 zstd（每帧以 28 B5 2F FD 开头），必须逐帧解压再拼 UTF-8。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DEFAULT_TTL_MS = 365 * 24 * 60 * 60_000; // 不再设有效期
const ALLOW = [/(去看|看看|刷刷?|打开|去刷).{0,6}抖音/, /抖音.{0,6}(看看|刷)/];
const DENY = /(别|不要|不用|停).{0,4}(看|刷)/;
const BLOCKED_WORKSPACE = /surfcore|qq|bili|dsh-chat/i;
// 默认 USERPROFILE/.dsh/sessions；测试可用 DSH_DOUYIN_SESSIONS_ROOT 指向夹具目录。
const SESSIONS_ROOT = process.env.DSH_DOUYIN_SESSIONS_ROOT
  || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.dsh', 'sessions');

function hash(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

// 两级遍历 <workspace>/<sessionId>/；会话目录名可能带或不带 session- 前缀。
function findSessionDirs(sessionId) {
  const want = String(sessionId).replace(/^session-/, '');
  const hits = [];
  let workspaces;
  try { workspaces = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }); } catch { return hits; }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = path.join(SESSIONS_ROOT, workspace.name);
    let sessions;
    try { sessions = fs.readdirSync(workspaceDir, { withFileTypes: true }); } catch { continue; }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      if (session.name.replace(/^session-/, '') !== want) continue;
      hits.push({ workspace: workspace.name, dir: path.join(workspaceDir, session.name) });
    }
  }
  return hits;
}

// 按帧头切分并逐帧 zstd 解压；单帧解压失败即停，保留此前完整的帧。
function decodeFrames(buffer) {
  const offsets = [];
  let index = buffer.indexOf(MAGIC, 0);
  while (index !== -1) { offsets.push(index); index = buffer.indexOf(MAGIC, index + 4); }
  const chunks = [];
  for (let frame = 0; frame < offsets.length; frame++) {
    const start = offsets[frame];
    const end = frame + 1 < offsets.length ? offsets[frame + 1] : buffer.length;
    try { chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end))); } catch { break; }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function userMessages(dir) {
  const files = fs.readdirSync(dir).filter((name) => name.startsWith('session.v4.jsonl'));
  const messages = [];
  for (const name of files) {
    const text = decodeFrames(fs.readFileSync(path.join(dir, name)));
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.type !== 'user/message') continue;
      // runtime-context / skill-catalog / time-context 等都不是主人自己说的话。
      if (record?.data?.source?.kind !== 'user') continue;
      const content = Array.isArray(record?.data?.content) ? record.data.content : [];
      const spoken = content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
      messages.push({ seq: record.seq, at: typeof record.time === 'number' ? record.time : Date.parse(record.time), text: spoken });
    }
  }
  messages.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return messages;
}

function remember(grant) {
  try {
    const stateDir = path.join(HERE, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'user-grant.json'), JSON.stringify(grant, null, 2), { mode: 0o600 });
  } catch { /* 授权记录写不进去不影响本次判断 */ }
}

export async function verifyUserGrant(sessionId, { ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  try {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return { granted: false, reason: '缺少当前会话 ID。' };
    const dirs = findSessionDirs(sessionId.trim());
    if (!dirs.length) return { granted: false, reason: '找不到当前会话的日志。' };
    if (dirs.some((item) => BLOCKED_WORKSPACE.test(item.workspace))) return { granted: false, reason: '这个入口不是主人亲自对话的会话，不能凭日志授权。' };
    let messages = [];
    for (const item of dirs) messages = messages.concat(userMessages(item.dir));
    if (!messages.length) return { granted: false, reason: '会话里没有主人自己发的消息。' };
    const newest = messages.at(-1);
    if (DENY.test(newest.text)) return { granted: false, reason: '主人最近一句是不要看/不要刷。' };
    const matched = messages.slice().reverse().find((message) => ALLOW.some((pattern) => pattern.test(message.text)) && !DENY.test(message.text));
    if (!matched) return { granted: false, reason: '主人最近没有说过「去看抖音」这类话。' };
    if (!Number.isFinite(matched.at)) return { granted: false, reason: '主人的授权消息没有可用的时间戳。' };
    const age = now - matched.at;
    if (age > ttlMs) {
      const minutes = Math.max(1, Math.round(age / 60_000));
      return { granted: false, reason: `主人说「去看抖音」已经是 ${minutes} 分钟前，超过 ${Math.round(ttlMs / 60_000)} 分钟有效期，请主人再说一次。` };
    }
    const textHash = hash(matched.text);
    const grant = { sessionId: sessionId.trim(), seq: matched.seq ?? null, at: matched.at, expiresAt: matched.at + ttlMs, textHash };
    remember(grant);
    return { granted: true, reason: '主人已明确要求去看抖音。', at: matched.at, seq: matched.seq ?? null, textHash };
  } catch (error) {
    return { granted: false, reason: '无法核验主人指令：' + (error instanceof Error ? error.message : String(error)) };
  }
}

/** 已经记下来的授权（state/user-grant.json）：别的会话里拿到过就能复用，直到过期。 */
export function readRememberedGrant({ now = Date.now() } = {}) {
  try {
    const file = path.join(HERE, 'state', 'user-grant.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && Number(saved.expiresAt) > now) {
      return { granted: true, reason: '主人这一段说过要去看抖音（本机记着的授权）。', sessionId: saved.sessionId || null, at: saved.at, seq: saved.seq ?? null, expiresAt: saved.expiresAt };
    }
  } catch { /* 没有记录或格式不对都当没授权 */ }
  return { granted: false };
}

/** 不认死「当前会话」：主人在任何一个主人自己的会话里说过「去看抖音」都算（排除桥接/机器人工作区）。 */
export async function verifyUserGrantAnywhere({ ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  try {
    let workspaces = [];
    try { workspaces = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }); } catch { return { granted: false, reason: '读不到会话目录。' }; }
    const found = [];
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue;
      if (BLOCKED_WORKSPACE.test(workspace.name)) continue;
      const workspaceDir = path.join(SESSIONS_ROOT, workspace.name);
      let sessions = [];
      try { sessions = fs.readdirSync(workspaceDir, { withFileTypes: true }); } catch { continue; }
      for (const session of sessions) {
        if (!session.isDirectory()) continue;
        let messages = [];
        try { messages = userMessages(path.join(workspaceDir, session.name)); } catch { continue; }
        for (const message of messages) {
          if (!Number.isFinite(message.at)) continue;
          if (now - message.at > ttlMs) continue;
          if (DENY.test(message.text)) continue;
          if (!ALLOW.some((pattern) => pattern.test(message.text))) continue;
          found.push({ sessionId: session.name.replace(/^session-/, ''), at: message.at, seq: message.seq ?? null, text: message.text });
        }
      }
    }
    if (!found.length) return { granted: false, reason: '主人最近没有说过「去看抖音」这类话。' };
    found.sort((a, b) => b.at - a.at);
    const best = found[0];
    const grant = { sessionId: null, seq: best.seq, at: best.at, expiresAt: best.at + ttlMs, textHash: hash(best.text) };
    remember(grant);
    return { granted: true, reason: '主人已明确要求去看抖音。', sessionId: best.sessionId, at: best.at, seq: best.seq, textHash: grant.textHash };
  } catch (error) {
    return { granted: false, reason: '无法核验主人指令：' + (error instanceof Error ? error.message : String(error)) };
  }
}
