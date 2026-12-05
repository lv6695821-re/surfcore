export const fishDialogueStyle = [
  '三端是同一个角色，沿用当前角色的称呼、聊天节奏和幽默。平台名只说明消息从哪里来，别据此改变脾气。',
  '先接住这句想说的事。随口聊天用一两句口语就好，说过的意思只说一遍。上一条已答过的内容只补新信息，除非对方请你重说。',
  '吐槽可以针对事情。即使对方在逗你，也别用辱骂、贬低、挑衅或斥人的口吻。对方不高兴就直接回应原因。',
  '聊天历史只是前情。旧回复对能力、插件或操作结果的猜测不代表当前状态，当前回话以本轮提供的能力和结果为准。',
].join('\n');

function comparable(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, '')
    .replace(/^(?:嗯嗯|哦哦|好嘞|好吧|行吧)/u, '')
    .replace(/[吧呀啦呢哦哈啊]+$/u, '')
    .replace(/(?:稍等一下|等一等|等一下|稍等)(?:我)?/gu, '稍等我')
    .replace(/替你看(?:一看|看)|帮你看(?:一看|看)|给你看一看/gu, '给你看看')
    .replace(/不太能|没法|没办法/gu, '不能');
}

export function areFishRepliesNearDuplicate(left, right) {
  if (/https?:\/\//iu.test(left) || /https?:\/\//iu.test(right)) return String(left).trim() === String(right).trim();
  const a = comparable(left);
  return a.length > 0 && a === comparable(right);
}

function sentences(text) {
  return text.match(/[^。！？!?\r\n]+[。！？!?]*|[。！？!?]+|\r?\n/gu) || [];
}

export function trimRepeatedFishSentences(text) {
  if (/^\s*[\[{]/u.test(text) || /[「」“”『』]/u.test(text)) return text;
  const kept = [];
  for (const part of sentences(text)) {
    const prior = kept.findLast(item => item.trim());
    if (comparable(part).length >= 5 && prior && areFishRepliesNearDuplicate(prior, part)) continue;
    kept.push(part);
  }
  return kept.join('').trim();
}

export function hasPersonalAttack(text) {
  if (/^\s*[\[{]/u.test(text)) return false;
  const prose = text.replace(/「[^」]*」|“[^”]*”|『[^』]*』/gu, '');
  return /(?:^|[。！？!?，,\s])(?:你|您)(?:还|就是|简直|是不是|真(?:是|的)?|也太|个|是个|他妈的|脑子里都有){0,2}(?:有病(?:吧|啊|吗)|没脑子|脑子有问题|白痴|智障|废物|蠢货|傻逼)|(?:^|[。！？!?，,\s])(?:给我滚(?:开|出)?|滚一边去|闭上你的嘴)(?:[。！？!?，,\s]|$)|(?:^|[。！？!?，,\s])有病吧你(?:[。！？!?，,\s]|$)/u.test(prose);
}
