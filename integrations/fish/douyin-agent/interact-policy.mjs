import fs from 'node:fs';
import path from 'node:path';

// 2026-11-28 三个写动作（分享到群/人、发评论、群里以本人身份发言）共用一套纪律：
// 默认全关（policy.enabled=false）、dryRun 缺省 true、真发要 explicit:true、每日限额、账本审计、
// 同一目标连续失败 2 次当轮停、失败或不确定一律不重试不补发。这里只做策略/账本读写，不碰浏览器。

export const DAY_ZONE = 'Asia/Shanghai';

export const POLICY_FILES = Object.freeze({
  share: 'share-policy.json',
  comment: 'comment-policy.json',
  group: 'group-say-policy.json',
});

export const LEDGER_FILE = 'interact-ledger.jsonl';

// 白名单条目就是界面上的名字（群名或昵称）；抖音的会话标题可能带成员数（「示例群聊(7)」），比对前归一化。
const MAX_ALLOW = 10;
const MAX_NAME = 120;
const MAX_PER_DAY = 50;

export const DEFAULT_POLICY = Object.freeze({
  share: () => ({ version: 1, enabled: false, allow: [], perDay: 5 }),
  comment: () => ({ version: 1, enabled: false, perDay: 5, mentionAllow: [] }),
  group: () => ({ version: 1, enabled: false, allow: [], perDay: 5 }),
});

// 抖音 @ 之后可能插 U+2005 或其它零宽/空白字符；标题还可能带「(7)」成员数。
export function normalizeName(value) {
  return String(value ?? '')
    .replace(/[\s\u2000-\u200f\u202a-\u202e\u2060-\u206f\u3000\ufeff]/g, '')
    .replace(/[(（]\d{1,4}[)）]$/, '');
}

export function sameName(left, right) {
  const a = normalizeName(left), b = normalizeName(right);
  return Boolean(a) && a === b;
}

export function dayKey(instant = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DAY_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(instant));
}

const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && [...value.trim()].length <= max;

function normalizeList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组。`);
  if (value.length > MAX_ALLOW) throw new Error(`${label} 最多 ${MAX_ALLOW} 项。`);
  const list = value.map(item => String(item ?? '').trim()).filter(Boolean);
  if (list.some(item => [...item].length > MAX_NAME)) throw new Error(`${label} 每项不超过 ${MAX_NAME} 字。`);
  return [...new Set(list)];
}

export function normalizePolicy(kind, value) {
  const fallback = DEFAULT_POLICY[kind];
  if (!fallback) throw new TypeError('不支持的写动作类型。');
  if (value === undefined || value === null) return fallback();
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${POLICY_FILES[kind]} 必须是 JSON 对象。`);
  if (value.version !== undefined && value.version !== 1) throw new Error(`${POLICY_FILES[kind]} 版本不受支持。`);
  if (typeof value.enabled !== 'boolean') throw new Error(`${POLICY_FILES[kind]} 需要明确的 enabled 布尔值。`);
  const perDay = value.perDay === undefined ? 5 : value.perDay;
  if (!Number.isSafeInteger(perDay) || perDay < 1 || perDay > MAX_PER_DAY) throw new Error(`${POLICY_FILES[kind]} 的 perDay 须是 1 到 ${MAX_PER_DAY} 的整数。`);
  const policy = { version: 1, enabled: value.enabled, perDay };
  if (kind !== 'comment') policy.allow = normalizeList(value.allow, `${POLICY_FILES[kind]} 的 allow`);
  else policy.mentionAllow = normalizeList(value.mentionAllow, `${POLICY_FILES[kind]} 的 mentionAllow`);
  return policy;
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
};

// 账本里算作「失败」的结果；dry-run 与 blocked 不占额度、也不算失败。
const FAILED_RESULTS = new Set(['failed', 'uncertain']);
// 只有这两种结果代表「这次可能真的写出去了」，才占用每日额度。
const COUNTED_RESULTS = new Set(['sent', 'uncertain']);

export class InteractPolicy {
  constructor({ stateDir, now = () => Date.now() } = {}) {
    if (typeof stateDir !== 'string' || !stateDir) throw new TypeError('写动作策略需要 stateDir。');
    this.stateDir = stateDir;
    this.now = now;
    this.ledgerFile = path.join(stateDir, LEDGER_FILE);
  }

  instant() {
    const value = this.now();
    const parsed = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(String(value ?? ''));
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  fileOf(kind) {
    const name = POLICY_FILES[kind];
    if (!name) throw new TypeError('不支持的写动作类型。');
    return path.join(this.stateDir, name);
  }

  // 读策略：文件不存在 → 返回默认（全关）并记一条 issue；文件坏了 → 同样回退默认并记 issue。
  // 真发之前 checkWrite() 会把 issue 当成硬错误，所以坏文件绝不会被当成「允许」。
  read(kind) {
    const file = this.fileOf(kind);
    if (!fs.existsSync(file)) return { policy: DEFAULT_POLICY[kind](), issues: [`${POLICY_FILES[kind]} 不存在，按默认全关处理。`], missing: true };
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return { policy: DEFAULT_POLICY[kind](), issues: [`${POLICY_FILES[kind]} 无法解析，按默认全关处理。`], missing: false }; }
    try { return { policy: normalizePolicy(kind, raw), issues: [], missing: false }; }
    catch (error) { return { policy: DEFAULT_POLICY[kind](), issues: [error.message], missing: false }; }
  }

  // 首次安装/自检时落一份默认文件；已存在就不动。
  ensureFile(kind) {
    const file = this.fileOf(kind);
    if (fs.existsSync(file)) return file;
    writeJson(file, DEFAULT_POLICY[kind]());
    return file;
  }

  write(kind, value) {
    const file = this.fileOf(kind);
    writeJson(file, normalizePolicy(kind, value));
    return file;
  }

  allowedNames(kind) {
    const { policy } = this.read(kind);
    return kind === 'comment' ? [...policy.mentionAllow] : [...policy.allow];
  }

  allows(kind, name) {
    return this.allowedNames(kind).some(item => sameName(item, name));
  }

  ledger() {
    let text;
    try { text = fs.readFileSync(this.ledgerFile, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw new Error('写动作账本不可读，未继续写操作。'); }
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* 半行/损坏行跳过，不阻塞统计 */ }
    }
    return entries;
  }

  record(entry) {
    const value = {
      at: new Date(this.instant()).toISOString(),
      day: dayKey(this.instant()),
      tool: entry.tool,
      target: entry.target ?? null,
      awemeId: entry.awemeId ?? null,
      dryRun: entry.dryRun === true,
      result: entry.result,
      ...(entry.reason ? { reason: String(entry.reason).slice(0, 300) } : {}),
      ...(entry.detail && typeof entry.detail === 'object' ? { detail: entry.detail } : {}),
    };
    fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true });
    fs.appendFileSync(this.ledgerFile, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    return value;
  }

  // 当日已用额度：只数「可能真的发出去了」的尝试（sent / uncertain）。
  // dry-run、blocked、以及点下去之前就失败的 failed 都不占额度——失败要算在连续失败里停手，而不是拿去抵额度。
  countToday(tool) {
    const today = dayKey(this.instant());
    return this.ledger().filter(item => item.day === today && item.tool === tool && item.dryRun !== true && COUNTED_RESULTS.has(item.result)).length;
  }

  // 同一目标最近连续失败次数（只看当日、只看真发）。≥2 当轮停。
  failureStreak(tool, target) {
    const today = dayKey(this.instant());
    const rows = this.ledger().filter(item => item.day === today && item.tool === tool && item.dryRun !== true && item.target === target);
    let streak = 0;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (FAILED_RESULTS.has(rows[index].result)) streak += 1;
      else break;
    }
    return streak;
  }

  // 真发前的统一闸门：显式授权 + 策略启用 + 白名单 + 每日限额 + 连续失败停手。
  checkWrite(kind, { tool, target = null, explicit = false } = {}) {
    if (explicit !== true) throw new Error('真发需要 explicit:true（用户明确要求这条写操作）。');
    const { policy, issues } = this.read(kind);
    if (issues.length) throw new Error(`写动作策略不可用：${issues.join('；')}`);
    if (policy.enabled !== true) throw new Error(`写动作未启用：请把 ${POLICY_FILES[kind]} 的 enabled 设为 true 再试。`);
    if (kind !== 'comment' && !this.allows(kind, target)) throw new Error(`目标「${target}」不在 ${POLICY_FILES[kind]} 的 allow 名单里，未执行。`);
    const used = this.countToday(tool);
    if (used >= policy.perDay) throw new Error(`今日已用满 ${policy.perDay} 次额度（${tool}），未继续。`);
    if (target && this.failureStreak(tool, target) >= 2) throw new Error(`「${target}」连续失败 2 次，当轮已停手，请人工核对。`);
    return { policy, used, remaining: policy.perDay - used };
  }

  status() {
    const describe = kind => {
      const { policy, issues } = this.read(kind);
      return {
        file: POLICY_FILES[kind], enabled: policy.enabled, perDay: policy.perDay,
        ...(kind === 'comment' ? { mentionAllow: policy.mentionAllow } : { allow: policy.allow }),
        usedToday: this.countToday(`douyin_${kind === 'group' ? 'group_say' : kind === 'share' ? 'share_video' : 'comment'}`),
        issues,
      };
    };
    return { share: describe('share'), comment: describe('comment'), group: describe('group'), ledger: this.ledgerFile };
  }
}

export default InteractPolicy;