import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readNativePrivateEvidence, readWebChatMessages } from './web-dm.mjs';

const accountId = '1111111111';
const senderId = '2222222222';
const conversationId = '0:1:' + senderId + ':' + accountId;
const name = '测试主人';
const rectangle = { width: 30, height: 20, top: 1, bottom: 21, left: 1, right: 31 };

function fixture({
  self = accountId, thread = conversationId, openThread = conversationId, group = false,
  duplicate = false, editorInRoot = true, bubbleInRoot = true,
} = {}) {
  const element = overrides => ({
    getBoundingClientRect: () => rectangle,
    getAttribute: () => null,
    querySelector: () => null,
    ...overrides,
  });
  const root = element({ contains: other => (other === bubble && bubbleInRoot) || (other === editor && editorInRoot) });
  const bubble = element({ '__reactFiber$fixture': { memoizedProps: { message: { conversationId: openThread } } } });
  const editor = element();
  const account = element({
    href: 'https://www.douyin.com/user/self',
    '__reactFiber$fixture': { memoizedProps: { userInfo: { info: { uid: self } } } },
  });
  const row = element({
    querySelector: selector => selector.includes('conversation-name') ? { textContent: name } : selector.includes('group-avatar') && group ? {} : null,
    '__reactFiber$fixture': { return: { memoizedProps: { virtualItem: { id: thread } } } },
  });
  const header = element({ querySelector: () => ({ textContent: name }), closest: () => root });
  const dialog = {
    querySelectorAll: selector => selector.includes('conversation-item') ? duplicate ? [row, row] : [row]
      : selector.includes('chat-header') ? [header] : selector.includes('msg-item-content') ? [bubble] : [editor],
  };
  return params => JSON.parse(JSON.stringify(vm.runInNewContext('(' + readNativePrivateEvidence + ')(input)', {
    input: { name, expectedPeerId: senderId, checkOpen: true, ...params },
    document: { querySelector: () => dialog, querySelectorAll: () => [account] },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    innerWidth: 800, innerHeight: 600, location: { origin: 'https://www.douyin.com' }, URL,
  })));
}

test('private owner evidence links the authenticated browser account, exact private row and active sheet', () => {
  assert.deepEqual(fixture()({ expectedIndex: 0 }), {
    nativeIdentity: { accountId, conversationId, senderId, identityVerified: true },
    identityReason: '',
  });
});

test('setup can discover the verified peer without granting access based on a nickname alone', () => {
  const input = { expectedPeerId: '', discoverPeer: true };
  assert.equal(fixture()(input).nativeIdentity.senderId, senderId);
  assert.equal(fixture({ duplicate: true })(input).identityReason, 'private-row-not-unique');
  assert.equal(fixture({ self: '3333333333' })(input).identityReason, 'browser-thread-peer-mismatch');
  assert.equal(fixture({ bubbleInRoot: false })(input).identityReason, 'open-conversation-changed');
});

test('a nickname alone, self-account switch and moved row cannot authorize a private identity', () => {
  const cases = [
    [fixture({ thread: '' }), {}, 'browser-thread-unverified'],
    [fixture({ self: '3333333333' }), {}, 'browser-thread-peer-mismatch'],
    [fixture(), { expectedPeerId: '3333333333' }, 'browser-thread-peer-mismatch'],
    [fixture({ duplicate: true }), {}, 'private-row-not-unique'],
    [fixture({ group: true }), {}, 'not-private'],
    [fixture(), { expectedIndex: 1 }, 'private-row-moved'],
  ];
  for (const [live, input, identityReason] of cases) {
    assert.deepEqual(live(input), { nativeIdentity: null, identityReason });
  }
});

test('conflicting active thread, visible bubble outside its sheet and detached editor fail closed', () => {
  const wrongThread = '0:1:3333333333:' + accountId;
  const cases = [
    [fixture({ openThread: wrongThread }), 'open-conversation-changed'],
    [fixture({ bubbleInRoot: false }), 'open-conversation-changed'],
    [fixture({ editorInRoot: false }), 'open-conversation-editor-unverified'],
  ];
  for (const [live, identityReason] of cases) {
    assert.deepEqual(live(), { nativeIdentity: null, identityReason });
  }
});

test('share card without a link uses its own native work evidence', () => {
  const workId = '1234567890123456789';
  const wrongId = '9876543210123456789';
  function read(href, parsed, other) {
    const anchors = href ? [{ getAttribute: () => href, href }] : [];
    const share = { querySelector: () => null, querySelectorAll: () => anchors,
      '__reactFiber$fixture': { memoizedProps: { message: { parsedContent: parsed } },
        return: { memoizedProps: { message: { parsedContent: other } } } } };
    const node = {
      innerText: '作品卡', getBoundingClientRect: () => rectangle, getAttribute: () => null,
      closest: () => null, querySelectorAll: () => anchors,
      querySelector: selector => selector === '.MessageItemShareAwemecontainer' ? share : null,
    };
    const rows = vm.runInNewContext('(' + readWebChatMessages + ')()', {
      URL, location: { href: 'https://www.douyin.com/' }, document: { querySelectorAll: () => [node] },
      getComputedStyle: () => ({ visibility: 'visible' }),
    });
    return rows[0].sharedWork;
  }
  assert.equal(read('', { itemId: workId, content_title: '作品' }).url, 'https://www.douyin.com/video/' + workId);
  assert.equal(read('', { itemId: workId, content_title: '作品' }).title, '作品');
  assert.equal(read('https://www.douyin.com/video/' + workId, { itemId: wrongId }).identityConflict, true);
  assert.equal(read('', { itemId: workId }, { itemId: wrongId }).url, '');
  assert.equal(read('', { itemId: 'not-an-id' }).url, '');
});

test('group mention is addressed only when the native mention includes the browser account', () => {
  function read(ids, accounts) {
    const anchors = accounts.map(uid => ({
      href: 'https://www.douyin.com/user/self',
      '__reactFiber$self': { memoizedProps: { userInfo: { info: { uid } } } },
    }));
    const node = {
      innerText: '@群昵称 大家好', getBoundingClientRect: () => rectangle, getAttribute: () => null,
      closest: () => null, querySelectorAll: () => [],
      querySelector: selector => selector === '.TextMessageTextmentionText' ? {} : null,
      '__reactFiber$message': { memoizedProps: { message: { mentionedUsers: ids } } },
    };
    const [row] = vm.runInNewContext('(' + readWebChatMessages + ')()', {
      URL,
      document: { querySelectorAll: selector => selector.startsWith('a[') ? anchors : [node] },
      getComputedStyle: () => ({ visibility: 'visible' }),
    });
    return row.atMe;
  }
  assert.equal(read([accountId], [accountId]), true);
  assert.equal(read(['3333333333'], [accountId]), false);
  assert.equal(read([accountId], [accountId, '3333333333']), false);
});

test('uploaded image file bubbles count as outgoing images even without an img element', () => {
  const node = {
    innerText: 'fish_914d005a2dc2669ff0168c87.webp\n50.12 KB',
    className: 'message isFromMe',
    getBoundingClientRect: () => rectangle, getAttribute: () => null,
    closest: () => null, querySelectorAll: () => [], querySelector: () => null,
  };
  const rows = vm.runInNewContext('(' + readWebChatMessages + ')()', {
    URL, location: { href: 'https://www.douyin.com/' }, document: { querySelectorAll: () => [node] },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  assert.equal(rows[0].kind, 'image');
  assert.equal(rows[0].fileName, 'fish_914d005a2dc2669ff0168c87.webp');
});
