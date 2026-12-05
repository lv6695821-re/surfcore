import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SENSITIVE_RE } from './sensitive.js';

export function fishWikiRequest(value) {
  const input = String(value || '').trim();
  if (!input || input.length > 150 || SENSITIVE_RE.test(input) || /(?:别|不要|不用|不必)\s*(?:去\s*)?(?:查|搜)/u.test(input)) return null;
  const explicit = /(?:查(?:一下|一查)?|搜(?:一下|一搜)?|看看)\s*(?:本地)?\s*(?:梗\s*(?:维基|wiki)|meme\s*wiki)(?:\s*里(?:的|有没有)?\s*)?(.*)/iu.exec(input)
    || /(?:用|去|在)\s*(?:梗\s*(?:维基|wiki)|meme\s*wiki)(?:\s*插件)?(?:\s*(?:里|上))?\s*(?:查(?:一下|一查)?|搜(?:一下|一搜)?)\s*(.*)/iu.exec(input);
  const question = /^(?:那|请问|我问下)?\s*(.{2,24}?)\s*(?:这(?:个)?梗|这个词)?\s*(?:是[什么啥]+梗|是[什么啥]+意思|是啥|什么意思|咋来的)[啊呀呢吗？?！!。\s]*$/u.exec(input);
  const raw = explicit?.[1] ?? question?.[1];
  const query = raw?.replace(/^[\s「『“"'：:，,]+|[\s」』”"'？?！!。]+$/gu, '').trim();
  if (explicit && /^(?:的?插件)?(?:了)?(?:吗|嘛|么|没|呢)?$/u.test(query || '')) return { query: '' };
  if (query && query.length <= 30 && !/^(?:这|那|它|这(?:个)?梗|那(?:个)?梗|这个词)$/u.test(query)) return { query, explicit: Boolean(explicit || /梗/u.test(question?.[0] || '')) };
  if (/^(?:你)?(?:现在|这里|这边|微信上|抖音上)?(?:能不能|能|可以|会|有|装了|找得到|找不到|能用|支持)?(?:用|查|看到|找到|接入)?(?:本地)?(?:梗\s*(?:维基|wiki)|meme\s*wiki)(?:的?插件)?(?:(?:现在|已经|还)?能用|有|装了)?(?:了)?(?:吗|嘛|么|没|呢)?[？?！!。\s]*$/iu.test(input)
    || /(?:你|微信|抖音).{0,12}(?:能不能用|有没装|装没装|找得到|能用).{0,8}(?:梗\s*(?:维基|wiki)|meme\s*wiki)/iu.test(input)) return { query: '' };
  return null;
}

export function createFishWiki(dshHome) {
  const database = path.join(dshHome, 'plugins', 'dsh-memewiki', 'data', 'memes.db');
  const config = path.join(dshHome, 'memewiki.json');
  let db;
  let scan, exact, alias, prefix;
  let stamp = '';
  function open() {
    const stat = fs.statSync(database);
    const next = stat.mtimeMs + ':' + stat.size;
    if (stamp === next) return;
    db?.close();
    stamp = '';
    db = new DatabaseSync(database, { readOnly: true });
    const fields = 'SELECT title, summary, usage, origin FROM memes';
    scan = db.prepare(`${fields} WHERE length(title) >= ? AND instr(lower(?), lower(title)) > 0 ORDER BY length(title) DESC LIMIT 2`);
    exact = db.prepare(`${fields} WHERE title = ? COLLATE NOCASE LIMIT 1`);
    prefix = db.prepare(`${fields} WHERE substr(title, 1, length(?1)) = ?1 COLLATE NOCASE ORDER BY length(title) LIMIT 2`);
    const columns = db.prepare('PRAGMA table_info(memes)').all();
    alias = columns.some(column => column.name === 'aliases') ? db.prepare(`${fields} WHERE
      instr(',' || replace(lower(coalesce(aliases,'')), '，', ',') || ',', ',' || lower(?) || ',') > 0 LIMIT 2`) : null;
    stamp = next;
  }
  function render(row) {
    const clip = (value, limit) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
    const title = clip(row.title, 80);
    const description = clip(row.summary || row.origin, 280);
    const use = clip(row.usage, 220);
    if (SENSITIVE_RE.test([title, description, use].join(' '))) return '';
    return [title, description, use].filter(Boolean).join('。');
  }
  function lookup(query) {
    try {
      open();
      if (!query) return { ok: true };
      let row = exact.get(query);
      const aliases = row ? [] : alias?.all(query) ?? [];
      const allowPrefix = query.length >= 3 || /^[a-z0-9]{2,}$/i.test(query);
      const prefixes = !row && !aliases.length && allowPrefix ? prefix.all(query) : [];
      row ||= aliases.length === 1 ? aliases[0] : prefixes.length === 1 ? prefixes[0] : scan.all(2, query)[0];
      const text = row ? render(row) : '';
      return text ? { ok: true, text } : { ok: false, code: 'no-match' };
    } catch {
      return { ok: false, code: 'unavailable' };
    }
  }
  function context(value) {
    const input = String(value || '').slice(0, 800);
    if (!input || SENSITIVE_RE.test(input)) return '';
    try {
      if (fs.existsSync(config) && JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).自动思考梗 === false) return '';
      open();
      return scan.all(3, input).map(render).filter(Boolean).join('\n');
    } catch { return ''; }
  }
  return { context, lookup, close() { db?.close(); db = null; stamp = ''; } };
}
