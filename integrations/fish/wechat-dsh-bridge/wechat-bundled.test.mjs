import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { wechatInboundFile } from './lib/fish-media.mjs'

test('随包微信桥以关闭状态安装并仅注册认证过的传输端点', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-wechat-bundled-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome })
  const { apply } = await import('./lib/host.js')
  const routes = new Map()
  const api = apply({ webServer: { register: route => routes.set(route.path, route) },
    effect: callback => callback(), on: () => {}, logger: { info() {} },
  }, { bundled: true })
  assert.equal(api.status().enabled, false)
  assert.equal(api.status().dryRun, true)
  assert.deepEqual([...routes.keys()].map(route => route.replace('/dsh-wechat-bridge/', '')).sort(),
    ['cross-link', 'outbox', 'outbox/ack', 'receive', 'state'])
  let outcome
  const res = { setHeader() {}, end(value) { outcome = JSON.parse(value) } }
  await routes.get('/dsh-wechat-bridge/receive').handler({ method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)
  assert.equal(res.statusCode, 403)
  assert.equal(outcome.code, 'wechat_transport')
  assert.ok(outcome.hint)
  const unverified = api.configure({ ownerId: 'wxid_unknown' })
  assert.equal(unverified.code, 'wechat_owner_unverified')
  assert.ok(unverified.hint)
  assert.deepEqual(api.configure({ inbound: ['123456@chatroom', '同名的人'] }).settings.inbound, ['123456@chatroom'])
})

test('微信本机媒体分析只读取有边界的入站缓存文件', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-wechat-media-'))
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }))
  const root = path.join(temporary, 'cache')
  const image = path.join(root, 'image.png')
  const outside = path.join(temporary, 'outside.png')
  fs.mkdirSync(root)
  fs.writeFileSync(image, 'fixture')
  fs.writeFileSync(outside, 'fixture')
  assert.equal(wechatInboundFile(root, image, 'image'), fs.realpathSync(image))
  assert.equal(wechatInboundFile(root, outside, 'image'), '')
  assert.equal(wechatInboundFile(root, root, 'image'), '')
})
