// release-manifest --verify 必须用「被校验目录自己的清单」，不能再用本机 root 的清单。
// 这里构造一个自洽的小包，再改坏一个字节，钉住这两个行为。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'release-manifest.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-manifest-verify-'));
const pkg = path.join(temp, 'pkg');
const release = path.join(pkg, 'release');
fs.mkdirSync(release, { recursive: true });

function hash(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}
function writeManifest(files) {
  fs.writeFileSync(path.join(release, 'install-manifest.json'), `${JSON.stringify({ schemaVersion: 1, version: '0.0.0-test', files }, null, 2)}\n`);
}
function runVerify(dir = pkg, ...flags) {
  return spawnSync(process.execPath, [script, '--verify', dir, ...flags], { cwd: root, encoding: 'utf8' });
}

try {
  fs.writeFileSync(path.join(pkg, 'a.txt'), 'hello');
  writeManifest({ 'a.txt': hash('hello') });
  const good = runVerify();
  assert.equal(good.status, 0, good.stderr || good.stdout);
  assert.match(good.stdout, /使用 .*release[\\/]install-manifest\.json/);
  assert.match(good.stdout, /不符 0/);

  fs.writeFileSync(path.join(pkg, 'config.json'), '{}');
  const extra = runVerify(pkg, '--strict');
  assert.notEqual(extra.status, 0, '严格核对拒绝清单以外的文件');
  assert.match(extra.stdout, /多余 1/);
  writeManifest({ 'a.txt': hash('hello'), 'config.json': hash('{}') });
  const includedConfig = runVerify(pkg, '--strict');
  assert.notEqual(includedConfig.status, 0, '配置写进清单也不能分发');
  assert.match(includedConfig.stdout, /不符 1/);
  writeManifest({ 'a.txt': hash('hello') });

  fs.writeFileSync(path.join(pkg, 'a.txt'), 'hello!');
  const bad = runVerify();
  assert.notEqual(bad.status, 0, '改坏一个字节必须失败');
  assert.match(bad.stdout, /不符 1/);

  const noManifest = path.join(temp, 'no-manifest');
  fs.mkdirSync(noManifest);
  const missing = runVerify(noManifest);
  assert.notEqual(missing.status, 0, '没有发布清单的目录必须拒绝');
  assert.match(missing.stderr, /不是发布包/);

  const source = path.join(temp, 'source repo');
  fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(source, 'state'));
  fs.mkdirSync(path.join(source, 'integrations', 'fish'), { recursive: true });
  const localScript = path.join(source, 'scripts', path.basename(script));
  fs.copyFileSync(script, localScript);
  fs.writeFileSync(path.join(source, 'package.json'), '{"name":"surfcore","version":"0.0.0-test"}');
  fs.writeFileSync(path.join(source, 'state', 'session.jsonl'), 'private state');
  fs.writeFileSync(path.join(source, 'config.json'), '{"private":true}');
  const adapter = path.join(source, 'integrations', 'fish', 'adapter.mjs');
  fs.writeFileSync(adapter, 'export default 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'core.autocrlf=false', 'add', 'package.json', 'state/session.jsonl', 'config.json', 'integrations/fish/adapter.mjs');
  const tree = git('write-tree');
  fs.writeFileSync(adapter, 'uncommitted change');
  fs.writeFileSync(path.join(source, 'local-only.mjs'), 'local-only');
  const packed = path.join(temp, 'packed');
  const build = spawnSync(process.execPath, [localScript, '--pack', packed, '--ref', tree, '--preview'], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  assert.equal(fs.readFileSync(path.join(packed, 'integrations', 'fish', 'adapter.mjs'), 'utf8'), 'export default 1;\n');
  for (const file of ['state', 'config.json', 'local-only.mjs']) assert.equal(fs.existsSync(path.join(packed, file)), false);
  const packedManifest = JSON.parse(fs.readFileSync(path.join(packed, 'release', 'install-manifest.json'), 'utf8'));
  assert.equal(packedManifest.preview, true);
  assert.equal(packedManifest.source, 'git:' + tree);
  assert.equal(runVerify(packed, '--strict').status, 0);

  console.log('release-manifest verify tests OK');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
