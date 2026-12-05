import { randomUUID } from 'node:crypto';
import { fishDialogueStyle, hasPersonalAttack, trimRepeatedFishSentences } from './fish-dialogue.js';

export async function generateFishText({ llm, attachments, route, system, prompt, frames, signal }) {
  if (!route?.provider || !route?.model || typeof llm?.stream !== 'function') throw new Error('缺少 DSH 模型路由');
  let payload;
  try { payload = JSON.parse(prompt); } catch {}
  const conversation = ['wechat', 'douyin', 'qq'].includes(payload?.platform)
    && ['private', 'group'].includes(payload.kind) && typeof payload.text === 'string';
  const source = { kind: 'plugin', plugin: 'surfcore', form: 'snapshot', sections: [] };
  const messages = [];
  if (payload?.dialogue === true && payload.kind === 'private' && Array.isArray(payload.recent)) {
    const recent = payload.recent.slice(-14);
    if (recent.at(-1)?.self === false && recent.at(-1)?.text?.trim() === payload.text?.trim()) recent.pop();
    for (const row of recent) {
      if (typeof row?.text !== 'string' || !row.text.trim()) continue;
      const role = row.self === true ? 'assistant' : 'user';
      const saved = { type: 'text', text: row.text.slice(0, 1000) };
      if (messages.at(-1)?.role === role) messages.at(-1).content.push(saved);
      else messages.push({ id: randomUUID(), role, content: [saved], source });
    }
    // OpenAI-compatible providers expect a user turn at the start of dialogue.
    if (messages[0]?.role === 'assistant') messages.shift();
    delete payload.recent;
    delete payload.dialogue;
  }
  let content;
  if (conversation) {
    const { text, ...context } = payload;
    if (context.unified === true) {
      delete context.platform;
      delete context.unified;
    }
    content = [
      { type: 'text', text: '本轮资料（供参考）：' + JSON.stringify(context) },
      ...(text.trim() ? [{ type: 'text', text }] : []),
    ];
  } else {
    content = [{ type: 'text', text: payload ? JSON.stringify(payload) : prompt }];
  }
  if (frames.length) {
    const info = await llm.resolveModelInfo?.(route.provider, route.model, signal);
    if (info?.inputModalities?.includes('image') && typeof attachments?.saveImages === 'function') {
      const images = frames.map(({ mime, data }) => {
        const bytes = Buffer.from(data, 'base64');
        if (!bytes.length || bytes.length > 2_000_000 || bytes.toString('base64') !== data) throw new Error('媒体画面编码无效');
        return { data: bytes, mediaType: mime };
      });
      const refs = await attachments.saveImages(images);
      if (!Array.isArray(refs) || refs.length !== frames.length || refs.some(ref => !ref?.attachmentId)) throw new Error('媒体画面未完整载入');
      for (const attachment of refs) content.push({ type: 'image', attachment });
    } else if (!payload?.media?.some(item => item.text)) {
      throw new Error('当前模型无法查看图片，且平台没有提供内容摘要');
    }
  }
  if (messages.at(-1)?.role === 'user') messages.at(-1).content.push(...content);
  else messages.push({ id: randomUUID(), role: 'user', content, source });
  async function complete(instructions) {
    let text = '';
    let finish;
    const streamed = new Set();
    for await (const chunk of llm.stream({
      provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      system: instructions, messages, maxTokens: 512, signal,
    })) {
      signal.throwIfAborted();
      if (chunk.type === 'text-delta') {
        streamed.add(chunk.index);
        text += chunk.text;
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !streamed.has(chunk.index)) {
        text += chunk.block.text;
      } else if (chunk.type === 'finish') {
        finish = chunk.reason?.kind;
      }
      if (text.length > 4000) throw new Error('草稿超过长度上限');
    }
    if (finish !== 'stop' || !text.trim()) throw new Error('模型没有给出完整草稿');
    return text;
  }
  if (!conversation) return { text: await complete(system) };
  const instructions = [system, fishDialogueStyle].filter(Boolean).join('\n\n');
  let text = await complete(instructions);
  if (hasPersonalAttack(text)) {
    text = await complete(instructions + '\n上一次草稿在人身上发火了。直接回答当前发言，把情绪落在事情上，说一句能接着聊的话。');
    if (hasPersonalAttack(text)) text = payload.kind === 'group' && !payload.addressed ? '[SILENT]' : '我先缓一下，咱慢慢聊。';
  }
  return { text: trimRepeatedFishSentences(text) };
}
