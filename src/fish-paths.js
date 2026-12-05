import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const integrations = fileURLToPath(new URL('../integrations/fish/', import.meta.url));
const existing = (file, fallback) => fs.existsSync(file) ? file : fallback;

export function fishPaths(dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  const configFile = process.env.SURFCORE_FISH_CONFIG || path.join(dshHome, 'surfcore', 'fish-replies.json');
  const dataDir = path.join(dshHome, 'surfcore', 'fish');
  let config;
  try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const bundled = config?.managed === true;
  const legacy = process.platform === 'win32' && !bundled
    && path.resolve(dshHome) === path.resolve(os.homedir(), '.dsh') && fs.existsSync(configFile);
  const local = (candidate, fallback) => legacy ? existing(candidate, fallback) : fallback;
  const python = path.join(dshHome, 'wechat-bridge-venv', 'Scripts', 'python.exe');
  return {
    configFile, dataDir,
    stickerRoot: process.env.STICKER_ROOT || local('D:/dsh-data/stickers', path.join(dataDir, 'stickers')),
    voiceOutbox: local('D:/dsh-data/fish/voice-outbox', path.join(dataDir, 'voice-outbox')),
    wechatPython: process.env.SURFCORE_WECHAT_PYTHON || local('D:/wechat-bridge/venv/Scripts/python.exe', python),
    douyinAgent: local('D:/dsh-plugins/dsh-douyin-agent', path.join(integrations, 'douyin-agent')),
    douyinSocial: local(path.join(dshHome, 'plugins', 'dsh-douyin-on-base', 'social'), path.join(integrations, 'douyin-on-base', 'social')),
  };
}
