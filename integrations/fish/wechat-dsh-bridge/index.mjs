import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject } from './lib/host.js'

function independentWechatBridge(home) {
  const profiles = path.join(home, 'profiles')
  try {
    const active = process.env.DSH_PROFILE
    const names = active ? [active] : fs.readdirSync(profiles)
    return names.some(name => {
      if (!name || path.basename(name) !== name || name === '..') return false
      try {
        const packageFile = path.join(profiles, name, 'package.json')
        const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8').replace(/^\uFEFF/, ''))
        return Object.hasOwn(pkg.dependencies || {}, 'dsh-wechat-bridge') || Object.hasOwn(pkg.devDependencies || {}, 'dsh-wechat-bridge')
      } catch { return false }
    })
  } catch { return false }
}

export function mountWechatBridge(ctx, { describeMedia } = {}) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const mode = process.platform !== 'win32' ? 'unsupported' : independentWechatBridge(home) ? 'external' : 'bundled'
  let bridge
  const unavailable = () => ({ ok: false, code: `wechat_${mode}`,
    error: mode === 'external' ? '当前 DSH 已安装独立微信桥' : mode === 'unsupported' ? '微信桥需要 Windows 桌面微信' : '微信桥正在等待 DSH 服务',
    hint: mode === 'external' ? '从 DSH 的「通到微信」设置页管理' : '在 Windows 桌面 DSH 中打开 SurfCore 设置' })

  if (mode === 'bundled' && typeof ctx.plugin === 'function') {
    ctx.plugin({ name: 'surfcore-wechat', inject, apply(scope) {
      bridge = apply(scope, { bundled: true, describeMedia })
      scope.effect(() => () => { bridge = undefined })
    } })
  }
  return {
    status: () => ({ mode, ...(bridge?.status() ?? unavailable()) }),
    configure: settings => bridge?.configure(settings) ?? unavailable(),
    install: () => bridge?.install() ?? unavailable(),
    start: () => bridge?.start() ?? unavailable(),
    stop: () => bridge?.stop() ?? unavailable(),
  }
}
