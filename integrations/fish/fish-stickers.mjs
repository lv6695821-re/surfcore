import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { detectImageExt } from '../../src/sticker-web.js';
import { sameFishOwner, writeFishState } from '../../src/fish-actions.js';
import { fishPaths } from '../../src/fish-paths.js';

const stickerTopic = /^(?:这个|这张|那个|那张|刚才的|刚发的)?\s*表情(?:包|图|库)?[。！？!?，,\s]*$/u;
const followUpSave = /^(?:(?:好[啊呀吧的]?|可以|行|对|嗯|那)[，,\s]*)?(?:(?:你|帮我|给我|就)\s*)?(?:存|收|收藏)(?:一下|吧|呗|啦|起来|下来|好|上|进去|进|到|了){0,3}(?:吗|没|没有)?[。！？!?，,\s]*$/u;

export function fishStickerRequest(text, { platform, recent } = {}) {
  const input = String(text || '').trim();
  if (input.length > 180 || /(?:别|不要|不用|暂不|先不|不想)\s*(?:帮我|给我|把|存|收藏|做|收)|怎么(?:存|做)|能不能用|是不是已经|(?:搜|找)(?:一下|个|张|一张|一个)?.{0,8}表情包/u.test(input)) return false;
  if (/(?:存(?:到|成|为|作|进|一下)?|收藏|做成|加到|加入|收进|留作).{0,16}(?:表情包|表情库|表情)|(?:表情包|表情库).{0,12}(?:收起来|存起来|存下来|存一下|存好|收藏)|(?:能|可以|帮我|给我|把).{0,20}(?:这张|那张|这图|那个|这个|刚发的).{0,10}(?:存了|存下|存起来|收藏|收进)/u.test(input)) return true;
  if (platform !== 'wechat' || !Array.isArray(recent) || !followUpSave.test(input)) return false;
  const inbound = recent.filter(item => item?.self === false);
  const topic = inbound.at(-1);
  const image = inbound.at(-2);
  return Boolean(topic && image && Number.isFinite(topic.ageSec) && topic.ageSec <= 120
    && Number.isFinite(image.ageSec) && image.ageSec <= 120 && image.ageSec >= topic.ageSec && topic.ageSec >= 0
    && stickerTopic.test(topic.text) && ['image', 'sticker'].includes(image.kind));
}

const imageLimit = 8 * 1024 * 1024;
const wxImage = String.raw`
import base64, hashlib, html, json, pathlib, re, sys, tempfile
from wechatauto import WeChatDB
from wechatauto.media import MediaDownloader
account, peer, trigger, dsh_home, contextual = sys.argv[1:]
db = WeChatDB()
if db.wxid != account: raise SystemExit(3)
def row_id(row):
    keys = [str(row.get(field) or '') for field in ('shard', 'local_id', 'create_time')]
    return hashlib.sha256(json.dumps([peer, row.get('sender_username'), *keys], ensure_ascii=False).encode('utf8')).hexdigest()
def cached_sticker(row):
    raw = html.unescape(row.get('content') or '')
    emoji = re.search(r'<emoji\b[^>]*>', raw, re.IGNORECASE)
    if not emoji: return None
    def attribute(name):
        match = re.search(r'\s' + name + r'\s*=\s*(["\'])(.*?)\1', emoji.group(0))
        return match.group(2) if match else ''
    key = attribute('md5').lower()
    if not key:
        url = next((value for name in ('cdnurl', 'thumburl')
                    if (value := attribute(name).strip()).startswith(('http://', 'https://'))), '')
        if not url: return None
        key = hashlib.md5(url.encode('utf8')).hexdigest()
    if not re.fullmatch(r'[0-9a-f]{32}', key): return None
    folder = (pathlib.Path(dsh_home) / 'wechat-inbound' / 'stickers').resolve()
    for ext in ('gif', 'png', 'jpg', 'webp'):
        picture = folder / (key + '.' + ext)
        if picture.resolve().parent == folder and picture.is_file() and picture.stat().st_size > 0:
            return picture
    return None
def read_picture(picture):
    if not picture or not picture.is_file(): return None
    with picture.open('rb') as file:
        data = file.read(8388608 + 1)
    return {'data': base64.b64encode(data).decode('ascii')} if 0 < len(data) <= 8388608 else None
rows = sorted(db.get_messages(peer, limit=50) or [], key=lambda r:(r.get('sort_seq') or r.get('create_time') or 0, r.get('local_id') or 0))
position = next((i for i, row in enumerate(rows) if row.get('sender_username') == peer and row_id(row) == trigger), -1)
images = ('图片', '动画表情')
before = [row for row in rows[:position] if row.get('sender_username') == peer] if position >= 0 else []
candidate = next((row for row in reversed(before) if row.get('type') in images), None)
if contextual == 'true':
    candidate = None
    if len(before) >= 2:
        image, topic = before[-2:]
        marker = re.fullmatch(r'(?:这个|这张|那个|那张|刚才的|刚发的)?\s*表情(?:包|图|库)?[。！？!?，,\s]*', (topic.get('content') or '').strip())
        times = [int(row.get('create_time') or 0) for row in (image, topic, rows[position])]
        if marker and topic.get('type') == '文本' and image.get('type') in images and 0 < times[0] <= times[1] <= times[2] <= times[0] + 120:
            candidate = image
elif position >= 0 and rows[position].get('type') == '文件/链接/卡片':
    quoted = re.search(r'<refermsg>.*?<svrid>\s*(\d+)\s*</svrid>.*?</refermsg>', rows[position].get('content') or '', re.S)
    candidate = next((row for row in before if row.get('type') in images and str(row.get('server_id') or '') == quoted.group(1)), None) if quoted else None
elif position >= 0 and rows[position].get('type') in images:
    candidate = rows[position]
result = None
if candidate and candidate.get('type') == '动画表情':
    result = read_picture(cached_sticker(candidate))
elif candidate:
    with tempfile.TemporaryDirectory(prefix='fish-sticker-') as folder:
        file = MediaDownloader(db).download_image(peer, int(candidate.get('local_id') or 0), save_dir=folder,
            tier='best', shard=candidate.get('shard'))
        result = read_picture(pathlib.Path(file) if file else None)
if result and candidate:
    result['messageId'] = row_id(candidate)
print(json.dumps(result))
`;

export function createFishStickerLibrary({ readQq,
  dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  root = fishPaths(dshHome).stickerRoot } = {}) {
  async function readImage(source, binding, command) {
    if (source.platform === 'qq') return readQq(source, binding);
    if (source.platform === 'wechat' && /^wxid_[a-z0-9_-]+$/i.test(binding.accountId)
        && /^wxid_[a-z0-9_-]+$/i.test(binding.conversationId) && binding.conversationId === binding.senderId) {
      const { stdout } = await promisify(execFile)(fishPaths(dshHome).wechatPython, ['-c', wxImage, binding.accountId, binding.conversationId, source.messageId, dshHome,
        String(!fishStickerRequest(command))],
        { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8',
          maxBuffer: 12 * 1024 * 1024, timeout: 16_000, windowsHide: true });
      const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
      return result?.data ? { bytes: Buffer.from(result.data, 'base64'), messageId: result.messageId } : null;
    }
    if (source.platform !== 'douyin' || !binding.target) return null;
    const file = path.join(fishPaths(dshHome).douyinSocial, 'web-dm.mjs');
    const { readStickerSource } = await import(pathToFileURL(file).href);
    return readStickerSource(binding.target, binding, command, source.messageId);
  }
  const indexFile = path.join(root, 'index.json');
  function readLibrary() {
    let library;
    try { library = JSON.parse(fs.readFileSync(indexFile, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      library = { version: 1, stickers: [] };
    }
    if (!Array.isArray(library.stickers)) throw new Error('共享表情库格式无效');
    return library;
  }
  function pathFor(entry) {
    if (!/^files[/\\][^/\\]+\.(?:jpe?g|png|gif|webp)$/iu.test(entry?.file || '')) return '';
    try {
      const base = path.resolve(root, 'files');
      const file = fs.realpathSync(path.resolve(root, entry.file));
      const size = fs.statSync(file);
      if (path.relative(base, fs.realpathSync(base)) || path.relative(base, path.dirname(file)) ||
          path.relative(path.resolve(root, entry.file), file) || !size.isFile() || size.size <= 0 || size.size > imageLimit) return '';
      const header = Buffer.alloc(16);
      const fd = fs.openSync(file, 'r');
      try { return detectImageExt(header.subarray(0, fs.readSync(fd, header, 0, header.length, 0))) ? file : ''; }
      finally { fs.closeSync(fd); }
    } catch { return ''; }
  }
  function pick(query = '', id = '') {
    const keyword = String(query).normalize('NFKC').toLowerCase().trim();
    const candidates = readLibrary().stickers.flatMap(entry => {
      if (!entry || (id && entry.id !== id)) return [];
      const entries = [entry.desc, entry.caption, ...(Array.isArray(entry.tags) ? entry.tags : [])]
        .filter(value => typeof value === 'string').map(value => value.normalize('NFKC').toLowerCase());
      const score = keyword ? Math.max(0, ...entries.map(value => value === keyword ? 2 : value.includes(keyword) ? 1 : 0)) : 1;
      return score ? [{ entry, score }] : [];
    }).sort((a, b) => b.score - a.score || String(b.entry.addedAt || '').localeCompare(String(a.entry.addedAt || '')));
    for (const { entry } of candidates) {
      const file = pathFor(entry);
      if (file) return { ok: true, id: entry.id, path: file };
    }
    return { ok: false, code: 'no-match' };
  }
  function save(bytes, metadata) {
    const ext = Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= imageLimit && detectImageExt(bytes);
    if (!ext) return { ok: false, code: 'no-image' };
    const library = readLibrary();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const id = 'fish_' + digest.slice(0, 24);
    const relative = `files/${id}.${ext}`;
    const saved = path.join(root, relative);
    const existing = library.stickers.find(item => item.id === id);
    const original = pathFor(existing);
    if (original && fs.readFileSync(original).equals(bytes)) return { ok: true, duplicate: true, id, path: original };
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    try { fs.writeFileSync(saved, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stored = pathFor({ file: relative });
    if (!stored || !fs.readFileSync(stored).equals(bytes)) return { ok: false, code: 'invalid-file' };
    if (!existing) {
      library.stickers.push({ id, file: relative, ...metadata, bytes: bytes.length, addedAt: new Date().toISOString() });
      writeFishState(indexFile, library);
    } else if (existing.file !== relative) {
      existing.file = relative;
      writeFishState(indexFile, library);
    }
    return { ok: true, id, path: stored };
  }
  async function collect(source, binding, command, stillAllowed = () => true, recent) {
    if (!sameFishOwner(source, binding) || !fishStickerRequest(command, { platform: source.platform, recent })) return { ok: false, code: 'forbidden' };
    const image = await readImage(source, binding, command);
    if (!stillAllowed()) return { ok: false, code: 'expired' };
    const remark = /(?:备注|叫|命名(?:为)?)[：:\s]*[「“"']?([^。！？!?「」“”"'\s]{1,20})/u.exec(command)?.[1];
    return save(Buffer.isBuffer(image) ? image : image?.bytes, {
      tags: [...new Set(['主人收藏', '表情', remark].filter(Boolean))],
      desc: remark || '主人发来的表情', source: source.platform,
      sourceRef: {
        conversation: createHash('sha256').update(JSON.stringify([source.accountId, source.conversationId])).digest('hex'),
        requestId: source.messageId,
        ...(image?.messageId ? { imageId: image.messageId } : {}),
      },
    });
  }
  function savePublicDouyin(source, { bytes, workId, query } = {}, stillAllowed) {
    if (source?.conversationKind !== 'private' || source.identityVerified !== true || typeof stillAllowed !== 'function') return { ok: false, code: 'forbidden' };
    if (!stillAllowed()) return { ok: false, code: 'expired' };
    if (typeof workId !== 'string' || !/^\d{10,30}$/.test(workId)) return { ok: false, code: 'invalid-work' };
    const keyword = typeof query === 'string' ? query.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
    return save(bytes, { tags: [...new Set(['主人收藏', '表情', '抖音', keyword].filter(Boolean))],
      desc: keyword || '抖音作品图片', source: 'douyin', workId });
  }
  return { collect, savePublicDouyin, pick };
}
