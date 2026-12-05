import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { redactForMemory } from '../../src/memory-card.js';
import { SENSITIVE_RE } from '../../src/sensitive.js';
import { fishPaths } from '../../src/fish-paths.js';

export const OWNER_PLATFORMS = { qq: 'QQ', wechat: '微信', douyin: '抖音' };
const wxRead = `
import hashlib, json, sys
from wechatauto import WeChatDB
account, peer, size = sys.argv[1:]
db = WeChatDB()
if db.wxid != account:
    raise SystemExit(3)
rows = db.get_messages(peer, limit=int(size)) or []
def source_id(row):
    keys = [str(row.get(field) or '') for field in ('shard', 'local_id', 'create_time')]
    return hashlib.sha256(json.dumps([peer, row.get('sender_username'), *keys], ensure_ascii=False).encode('utf8')).hexdigest() if keys[1] not in ('','0') else ''
print(json.dumps(sorted([{'text': row.get('content'), 'fromMe': row.get('sender_username') == account,
    'at': (row.get('create_time') or 0) * 1000, 'sourceId': source_id(row)} for row in rows if row.get('type') == '文本'
    and row.get('sender_username') in (account,peer)], key=lambda row: row['at'])))
`;

export function historyRequest(value) {
  const input = String(value || '').trim();
  if (!input || /(?:别|不用|不要)\s*(?:查|读|看|转发|搬)|发给|发到|转发到|发群/u.test(input)) return null;
  const question = /(?:刚(?:刚|才)?|之前|前面|上次|最近|我.{0,6}(?:说|问)了|你.{0,6}(?:说|回)了|我们.{0,6}聊了|聊天记录|聊天历史|聊天内容|聊的啥|聊了啥|说的啥|说了啥|说了什么|问了什么|聊了什么|接着聊|聊到哪)/u;
  if (!question.test(input)) return null;
  const targets = Object.entries(OWNER_PLATFORMS).filter(([, label]) => new RegExp(label, 'iu').test(input)).map(([key]) => key);
  return targets.length ? targets : null;
}

export function ownerHistoryRows(rows, limit = 10) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const text = String(row?.text || '').trim().slice(0, 350);
    if (!text || text.startsWith('<') || SENSITIVE_RE.test(text) || /验证码|身份证|私钥/u.test(text)) return [];
    const sanitized = redactForMemory(text, { scope: 'shared', maxChars: 300 });
    return sanitized ? [{ text: sanitized, fromMe: row.fromMe === true, ...(Number.isFinite(row.at) ? { at: row.at } : {}),
      ...(typeof row.sourceId === 'string' && row.sourceId ? { sourceId: row.sourceId } : {}) }] : [];
  }).slice(-limit);
}

export function createOwnerHistory({ readQq, quoteSecret, dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh') }) {
  return async function read(platform, binding, { limit = 10 } = {}) {
    if (!binding || !['accountId', 'conversationId', 'senderId'].every(key => typeof binding[key] === 'string' && binding[key] && !binding[key].startsWith('name:'))) return null;
    let rows;
    if (platform === 'wechat') {
      if (![binding.accountId, binding.conversationId].every(value => /^wxid_[a-z0-9_-]+$/i.test(value))
          || binding.conversationId !== binding.senderId) return null;
      const { stdout } = await promisify(execFile)(fishPaths(dshHome).wechatPython, ['-c', wxRead, binding.accountId, binding.conversationId, String(Math.max(18, Math.min(40, limit)))],
        { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8', timeout: 9_000, windowsHide: true });
      rows = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    } else if (platform === 'qq') {
      if (binding.conversationId !== binding.senderId) return null;
      const messages = await readQq(binding, Math.max(18, Math.min(40, limit)));
      if (!Array.isArray(messages)) return null;
      rows = messages.flatMap(row => {
        const sender = String(row.sender?.user_id ?? row.user_id ?? '');
        if (![binding.accountId, binding.senderId].includes(sender)) return [];
        const text = Array.isArray(row.message) ? row.message.filter(part => part.type === 'text').map(part => part.data?.text).join('') : '';
        return [{ text, fromMe: sender === binding.accountId, at: Number(row.time) * 1000, sourceId: String(row.message_id ?? '') }];
      }).sort((a, b) => a.at - b.at);
    } else if (platform === 'douyin' && binding.target) {
      const file = path.join(fishPaths(dshHome).douyinSocial, 'web-dm.mjs');
      const { readConversation } = await import(pathToFileURL(file).href);
      const chat = await readConversation(binding.target, { exact: true, conversationKind: 'private', requiredIdentity: binding });
      if (!chat.nativeIdentity?.identityVerified ||
          !['accountId', 'conversationId', 'senderId'].every(key => chat.nativeIdentity[key] === binding[key])) return null;
      rows = chat.messages.filter(row => row.kind === 'text').map(row => ({ text: row.text, fromMe: row.fromMe,
        at: row.timestamp, sourceId: row.nativeMessageId }));
    } else return null;
    return ownerHistoryRows(rows.filter(row => !quoteSecret?.(String(row.text ?? ''))), limit);
  };
}
