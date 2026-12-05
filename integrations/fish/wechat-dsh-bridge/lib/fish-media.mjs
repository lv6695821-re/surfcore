import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const extract = promisify(execFile)
const script = fileURLToPath(new URL('../bridge/media_frames.py', import.meta.url))

export function wechatInboundFile(root, file, kind) {
  const maxSize = kind === 'video' ? 64 * 1024 * 1024 : 20 * 1024 * 1024
  if (typeof file !== 'string' || !path.isAbsolute(file) || !['image', 'video'].includes(kind)) return ''
  try {
    const resolved = fs.realpathSync(file)
    const relative = path.relative(fs.realpathSync(root), resolved)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return ''
    const stat = fs.statSync(resolved)
    return stat.isFile() && stat.size > 0 && stat.size <= maxSize ? resolved : ''
  } catch { return '' }
}

export async function describeWechatMedia({ python, root, files, kind, describeMedia }) {
  if (!python || typeof describeMedia !== 'function') return ''
  const safe = [...new Set(files.map(file => wechatInboundFile(root, file, kind)).filter(Boolean))].slice(0, 3)
  if (!safe.length) return ''
  const { stdout } = await extract(python, [script, kind, ...safe], {
    windowsHide: true, timeout: 18_000, maxBuffer: 2_000_000, encoding: 'utf8',
  })
  const result = JSON.parse(stdout)
  const frames = Array.isArray(result) ? result.filter(frame => frame.mime === 'image/jpeg'
    && typeof frame.data === 'string' && frame.data.length <= 600_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)).slice(0, 3) : []
  if (!frames.length) return ''
  const description = await describeMedia({ kind, frames })
  return typeof description === 'string' ? description.trim().slice(0, 500) : ''
}
