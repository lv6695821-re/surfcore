import test from 'node:test';
import assert from 'node:assert/strict';
import { areFishRepliesNearDuplicate, hasPersonalAttack, trimRepeatedFishSentences } from '../src/fish-dialogue.js';
import { generateFishText } from '../src/fish-model.js';

test('合并重复的话，保留条件、数量和链接中的真实差异', () => {
  assert.equal(areFishRepliesNearDuplicate('稍等一下，我帮你看看。', '等一等，我替你看一看呀！'), true);
  assert.equal(areFishRepliesNearDuplicate('这张可以收藏', '这张不可以收藏'), false);
  assert.equal(areFishRepliesNearDuplicate('存了 1 张图', '存了 2 张图'), false);
  assert.equal(areFishRepliesNearDuplicate('看 https://example.test/a-b', '看 https://example.test/ab'), false);
  assert.equal(trimRepeatedFishSentences('稍等，我帮你看看。等一下，我替你看一看。等到了告诉你。'), '稍等，我帮你看看。等到了告诉你。');
  assert.equal(trimRepeatedFishSentences('台词是「等一下，我替你看一看。等一下，我替你看一看。」'), '台词是「等一下，我替你看一看。等一下，我替你看一看。」');
});

test('拦截直接骂人，保留对事情的吐槽和引用', () => {
  assert.equal(hasPersonalAttack('不是吧，你就是个蠢货。'), true);
  assert.equal(hasPersonalAttack('给我滚开！'), true);
  assert.equal(hasPersonalAttack('有病吧你？'), true);
  assert.equal(hasPersonalAttack('这操作也太迷惑了吧。'), false);
  assert.equal(hasPersonalAttack('词条写了「你就是个蠢货」这句台词。'), false);
  assert.equal(hasPersonalAttack('你是来逗我的吧？'), false);
});

function sample(payload, drafts) {
  const calls = [];
  return {
    calls,
    input: {
      llm: { async *stream(input) {
        calls.push(input);
        yield { type: 'text-delta', index: 0, text: drafts[calls.length - 1] };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } },
      route: { provider: 'p', model: 'm' },
      system: '共用角色：熟朋友之间说话轻松一点',
      prompt: JSON.stringify(payload),
      frames: [],
      signal: new AbortController().signal,
    },
  };
}

test('跨端用同一语气约束，当前发言单独进入最新用户消息', async () => {
  for (const platform of ['wechat', 'douyin', 'qq']) {
    const { input, calls } = sample({
      platform, kind: 'private', dialogue: true, text: '听懂了吗？',
      recent: [{ text: '先说这个', self: false }, { text: '嗯', self: true }, { text: '听懂了吗？', self: false }],
      localMemeNotes: '词条内容', media: [],
    }, ['听懂啦。听懂啦。']);
    await generateFishText(input);
    assert.match(calls[0].system, /三端是同一个角色/);
    assert.deepEqual(calls[0].messages.map(row => row.role), ['user', 'assistant', 'user']);
    const content = calls[0].messages.at(-1).content;
    assert.match(content[0].text, /词条内容/);
    assert.equal(content[1].text, '听懂了吗？');
    assert.doesNotMatch(content[0].text, /听懂了吗/);
  }
});

test('高置信人身攻击只重写一次，仍失败时回自然短句', async () => {
  const payload = { platform: 'douyin', kind: 'private', text: '怎么突然生气了？' };
  const rewrite = sample(payload, ['有病吧你？', '刚才那事让我有点烦，我缓一缓就好。']);
  assert.equal((await generateFishText(rewrite.input)).text, '刚才那事让我有点烦，我缓一缓就好。');
  assert.equal(rewrite.calls.length, 2);
  assert.match(rewrite.calls[1].system, /草稿在人身上发火了/);
  assert.deepEqual(rewrite.calls[1].messages, rewrite.calls[0].messages);
  const fallback = sample(payload, ['有病吧你？', '给我滚开！']);
  assert.equal((await generateFishText(fallback.input)).text, '我先缓一下，咱慢慢聊。');
  assert.equal(fallback.calls.length, 2);
});

test('结构化任务的输出及提示词不受聊天处理影响', async () => {
  const { input, calls } = sample({ request: '猫咪', candidates: [] }, ['{"videoId":"1","comment":"来看"}']);
  assert.equal((await generateFishText(input)).text, '{"videoId":"1","comment":"来看"}');
  assert.equal(calls[0].system, input.system);
});
