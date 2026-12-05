import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createFishClient(channel, options = {}) {
  const configFile = options.configFile ?? process.env.SURFCORE_FISH_CONFIG
    ?? path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'surfcore', 'fish-replies.json');
  const fetchImpl = options.fetchImpl ?? fetch;
  let lastError = '';
  let lastSuccessAt = null;
  function config() {
    try {
      return JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')) ?? {};
    } catch (error) {
      if (error?.code !== 'ENOENT') lastError = 'SurfCore 回复配置读取失败';
      return {};
    }
  }
  function mode() {
    const value = config().channels?.[channel]?.mode;
    return value === 'active' || value === 'shadow' ? value : 'legacy';
  }
  async function call(action, input, { mode: requestedMode = mode(), signal } = {}) {
    try {
      const cfg = config();
      const token = cfg.channels?.[channel]?.token;
      const port = Number(cfg.port ?? 3100);
      if (typeof token !== 'string' || token.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('SurfCore 回复接口缺少本机凭据或端口');
      }
      const timeout = AbortSignal.timeout(action === 'draft' ? 50_000 : 6_000);
      const response = await fetchImpl('http://127.0.0.1:' + port + '/api/fish/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ ...input, channel, mode: requestedMode }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      // Older local SurfCore versions predate dispatch claims.
      if (action === 'can-dispatch' && response.status === 404) {
        lastError = '';
        return { ok: true, allowed: true };
      }
      const result = await response.json();
      if (!response.ok || result.ok !== true) throw new Error(result.error || 'SurfCore 回复请求失败');
      lastError = '';
      lastSuccessAt = new Date().toISOString();
      return result;
    } catch (error) {
      lastError = error?.name === 'TimeoutError' ? 'SurfCore 回复请求超时' : String(error?.message ?? error);
      throw new Error(lastError);
    }
  }
  return {
    mode,
    status() { return { mode: mode(), lastError, lastSuccessAt }; },
    draft: (input, options) => call('draft', input, options),
    selectShare: (input, candidates, options) => call('select-share', { ...input, candidates }, options),
    canDispatch(input, options) {
      const { accountId, conversationId, conversationKind, messageId, senderId, identityVerified } = input;
      return call('can-dispatch', { accountId, conversationId, conversationKind, messageId, senderId, identityVerified, claim: true }, options);
    },
    receipt(input, outputText, options) {
      const { accountId, conversationId, conversationKind, messageId, senderId, identityVerified } = input;
      return call('receipt', { accountId, conversationId, conversationKind, messageId, senderId, identityVerified, outputText }, options);
    },
  };
}
