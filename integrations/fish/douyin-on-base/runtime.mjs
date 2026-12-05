import fs from 'node:fs';
import path from 'node:path';
import { fishPaths } from '../../../src/fish-paths.js';

const { configFile, dataDir } = fishPaths();
export const socialDir = path.join(dataDir, 'douyin', 'social');
export const stopFile = path.join(socialDir, 'stop-requested');

export function readDouyinSettings() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')) ?? {}; }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('无法读取 SurfCore 的抖音设置');
  }
}

const active = mode => mode === 'active' || mode === 'shadow';

export function chatAdmission(settings) {
  const groups = [];
  const friends = [];
  if (settings.enabled === true && settings.managed === true && settings.platforms?.douyin !== false) {
    const owner = settings.owners?.douyin;
    if (active(settings.channels?.['douyin-private']?.mode) && owner?.target && /^\d{5,25}$/u.test(owner.senderId)) {
      friends.push({ name: owner.target, id: owner.senderId, binding: owner });
    }
    if (active(settings.channels?.['douyin-group']?.mode) && Array.isArray(settings.douyinGroups)) {
      for (const row of settings.douyinGroups) {
        if (typeof row?.name === 'string' && row.name && /^\d{10,25}$/u.test(row.id)) {
          groups.push({ name: row.name, id: row.id, webConversationId: row.id });
        }
      }
    }
  }
  return { friends, groups, social: { friendWhitelist: friends.map(row => row.id), groupWhitelist: groups.map(row => row.id) } };
}
