// 表情素材来源：必应图片搜索 + 任意（URL / 本地文件 / base64）图片抓取。
//
// 边界：
//   · 全部走 safe-fetch（DNS/私网/重定向/体积防护）。
//   · 只接受 png/jpg/gif/webp；超过 MAX_INPUT_BYTES 直接拒绝。
//   · 这里只负责"拿到字节 + 落盘"，真正入 QQ 表情库由 bridge 调 add_custom_face。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetch, safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';

const MAX_INPUT_BYTES = 3 * 1024 * 1024;

/** 按文件头判断图片扩展名；不是图片返回空串。 */
export function detectImageExt(buffer) {
  if (!buffer || !looksLikeImageBuffer(buffer)) return '';
  const hex = buffer.subarray(0, 12).toString('hex');
  if (hex.startsWith('ffd8ff')) return 'jpg';
  if (hex.startsWith('89504e470d0a1a0a')) return 'png';
  if (hex.startsWith('474946')) return 'gif';
  if (hex.startsWith('52494646') && buffer.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return 'png';
}

/**
 * 把任意来源解析成图片字节。
 * @param {string} source - http(s) URL / 本地绝对或相对路径 / data:image/... / base64:xxxx
 * @param {{baseDir?: string}} [opts]
 */
export async function fetchStickerImage(source, { baseDir = process.cwd() } = {}) {
  const raw = String(source ?? '').trim();
  if (!raw) throw new Error('图片地址不能为空');
  let buffer = null;
  let origin = raw;
  try {
    if (/^data:image\//i.test(raw)) {
      const comma = raw.indexOf(',');
      if (comma < 0) throw new Error('data URL 格式不正确');
      buffer = Buffer.from(raw.slice(comma + 1), 'base64');
      origin = 'data-url';
    } else if (/^base64:/i.test(raw)) {
      buffer = Buffer.from(raw.replace(/^base64:\/?\/?/i, ''), 'base64');
      origin = 'base64';
    } else if (/^https?:\/\//i.test(raw)) {
      const fetched = await safeFetchBuffer(raw, MAX_INPUT_BYTES);
      buffer = fetched?.buffer ?? null;
    } else {
      const file = path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
      const stat = fs.statSync(file);
      if (!stat.isFile()) throw new Error('不是文件');
      if (stat.size > MAX_INPUT_BYTES) throw new Error('图片太大（' + Math.round(stat.size / 1024) + 'KB），上限 ' + Math.round(MAX_INPUT_BYTES / 1024) + 'KB');
      buffer = fs.readFileSync(file);
    }
  } catch (error) {
    throw new Error('取图失败：' + (error?.message ?? error));
  }
  if (!buffer || !buffer.length) throw new Error('没有取到图片字节');
  if (buffer.length > MAX_INPUT_BYTES) throw new Error('图片太大（' + Math.round(buffer.length / 1024) + 'KB）');
  const ext = detectImageExt(buffer);
  if (!ext) throw new Error('这不是一张可用的图片（只支持 png/jpg/gif/webp）');
  return { buffer, ext, bytes: buffer.length, origin };
}

/** 落盘到状态目录，返回绝对路径与 hash（同内容复用同一文件）。 */
export function persistStickerImage(buffer, ext, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const file = path.join(dir, hash + '.' + ext);
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size !== buffer.length) fs.writeFileSync(file, buffer);
  } catch (error) {
    throw new Error('保存图片失败：' + (error?.message ?? error));
  }
  return { file, hash };
}

function decodeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** 必应图片搜索，返回可直接喂给 fetchStickerImage 的候选。 */
export async function searchStickerImages(query, { limit = 8 } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索词不能为空');
  const url = 'https://cn.bing.com/images/search?q=' + encodeURIComponent(q) + '&form=HDRSC2&first=1';
  let html = '';
  try {
    // 注意 safeFetch 返回的是 { url, statusCode, truncated, body }，不是字符串。
    const res = await safeFetch(url, 400000);
    html = typeof res === 'string' ? res : (res?.body ?? '');
  } catch (error) {
    throw new Error('图片搜索失败：' + (error?.message ?? error));
  }
  const text = String(html ?? '');
  const re = /<a[^>]*class="[^"]*\biusc\b[^"]*"[^>]*m="([^"]+)"/g;
  const items = [];
  const seen = new Set();
  const max = Math.max(1, Math.min(30, Number(limit) || 8));
  let m;
  while ((m = re.exec(text)) && items.length < max) {
    let meta = null;
    try { meta = JSON.parse(decodeHtmlAttr(m[1])); } catch { continue; }
    const murl = String(meta?.murl ?? '').trim();
    if (!/^https?:\/\//i.test(murl)) continue;
    if (!/\.(png|jpe?g|gif|webp)(\?|$)/i.test(murl)) continue;
    if (seen.has(murl)) continue;
    seen.add(murl);
    items.push({ url: murl, title: String(meta?.t ?? '').slice(0, 80) });
  }
  return items;
}
