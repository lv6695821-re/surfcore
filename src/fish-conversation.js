import { createHash } from 'node:crypto';
import { OWNER_PLATFORMS, ownerHistoryRows } from '../integrations/fish/owner-history.mjs';

const DAY = 24 * 60 * 60 * 1000;
const platforms = Object.keys(OWNER_PLATFORMS);
const bindingFields = ['accountId', 'conversationId', 'senderId'];
const keyOf = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const stable = value => typeof value === 'string' && value && !value.startsWith('name:');

export function unifiedReplyMode(cfg, channel, { owner, conversationKind } = {}) {
  const setting = cfg.unified?.[channel];
  if (cfg.enabled !== true || !['shadow', 'active'].includes(setting?.mode)) return 'legacy';
  const allowed = setting.scope === 'all' || (conversationKind === 'private' && (owner || setting.scope === 'private'));
  return allowed ? setting.mode : 'legacy';
}

export function fishMessageKey(message) {
  return keyOf([message.platform, message.accountId, message.conversationKind, message.conversationId, message.messageId]);
}

export function createFishConversation({ state, change, history, bindingFor, currentBinding, secretText, now }) {
  const imports = new Map();

  function ownerScope(cfg) {
    const bindings = platforms.map(platform => bindingFor(cfg, platform));
    if (!bindings.every(binding => bindingFields.every(field => stable(binding?.[field])))) return null;
    return keyOf(platforms.map((platform, index) => [platform, ...bindingFields.map(field => bindings[index][field])]));
  }

  function safeRow(row) {
    if (secretText(row.text)) return null;
    return ownerHistoryRows([row], 1)[0] ?? null;
  }

  function record(dir, scope, message, text, fromMe = false, id = fishMessageKey(message)) {
    const sanitized = safeRow({ text, fromMe });
    if (!scope || !sanitized) return null;
    const entryId = keyOf([id, fromMe]);
    const existing = state(dir).timeline?.[scope]?.find(entry => entry.id === entryId);
    if (existing) return existing;
    const entry = { id: entryId, source: id, platform: message.platform, ...sanitized, at: now(), seq: (state(dir).sequence ?? 0) + 1 };
    change(dir, next => {
      next.sequence = entry.seq;
      next.timeline[scope] = [...(next.timeline[scope] ?? []), entry].slice(-240);
    });
    return entry;
  }

  function latest(dir, scope, source) {
    if (!scope) return true;
    const inbound = state(dir).timeline?.[scope]?.findLast(item => !item.fromMe && item.seq > 0);
    return !inbound || inbound.source === source;
  }

  function previous(dir, scope, source) {
    const timeline = scope ? state(dir).timeline?.[scope] ?? [] : [];
    const own = timeline.find(item => item.source === source && !item.fromMe);
    const rows = timeline.filter(item => item.seq === 0 || (own ? item.seq < own.seq : item.source !== source));
    return rows.slice(-14);
  }

  async function importHistory(dir, cfg) {
    const scope = ownerScope(cfg);
    if (!scope || !history) return { state: 'awaiting-bindings' };
    if (state(dir).initialOwnerScope && state(dir).initialOwnerScope !== scope) {
      const report = { state: 'binding-changed' };
      if (!state(dir).importStatus?.[scope]) change(dir, next => { next.importStatus[scope] = report; });
      return report;
    }
    const key = dir + ':' + scope;
    if (imports.has(key)) return imports.get(key);
    const completed = state(dir).importStatus?.[scope];
    if (completed && Object.values(completed.platforms).every(result => result.state !== 'unavailable')) return completed;
    const cutoff = completed?.cutoff ?? now();
    const task = (async () => {
      const imported = await Promise.all(platforms.map(async platform => {
        if (completed?.platforms[platform]?.state === 'checked') return { platform, result: completed.platforms[platform], entries: [] };
        const binding = bindingFor(cfg, platform);
        let timer;
        try {
          const rows = await Promise.race([
            history(platform, binding, { limit: 40 }),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 12_000); timer.unref(); }),
          ]);
          if (!Array.isArray(rows)) return { platform, result: { state: 'unavailable', added: 0 }, entries: [] };
          const unique = new Map();
          for (const row of rows) {
            if (!Number.isFinite(row.at) || row.at < cutoff - DAY || row.at > cutoff || !stable(row.sourceId)) continue;
            const content = safeRow(row);
            if (!content) continue;
            const source = fishMessageKey({ ...binding, platform, conversationKind: 'private', messageId: row.sourceId });
            const id = keyOf([source, content.fromMe]);
            unique.set(id, { ...content, id, source, platform, seq: 0 });
          }
          const entries = [...unique.values()].sort((a, b) => a.at - b.at).slice(-20);
          return { platform, result: { state: 'checked', added: entries.length, skipped: rows.length - entries.length }, entries };
        } catch { return { platform, result: { state: 'unavailable', added: 0 }, entries: [] }; }
        finally { clearTimeout(timer); }
      }));
      if (!currentBinding(dir, scope)) return { state: 'binding-changed' };
      const active = state(dir).timeline[scope] ?? [];
      const activeIds = new Set(active.map(item => item.id));
      const report = { state: imported.some(item => item.result.state === 'unavailable') ? 'partial' : 'complete', cutoff,
        platforms: Object.fromEntries(imported.map(({ platform, result, entries }) => {
          const duplicates = entries.filter(item => activeIds.has(item.id)).length;
          return [platform, duplicates ? { ...result, added: result.added - duplicates, skipped: result.skipped + duplicates } : result];
        })) };
      change(dir, next => {
        const entries = new Map([...imported.flatMap(item => item.entries), ...active].map(item => [item.id, item]));
        next.timeline[scope] = [...entries.values()].sort((a, b) => a.seq - b.seq || a.at - b.at).slice(-240);
        next.importStatus[scope] = report;
      });
      return report;
    })();
    imports.set(key, task);
    try { return await task; }
    finally { imports.delete(key); }
  }

  return { ownerScope, record, latest, previous, importHistory };
}
