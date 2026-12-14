// Synthetic transcript, no CLI or real session files. Run with Node's test runner.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Chat } from '../apps/agentd/src/chat.ts';

function transcript(n) {
  const events = [];
  const chat = new Chat({ id: 'claude:test', agent: 'claude', nativeId: 'test' }, {
    toSubscribers: (_, event) => events.push(event),
  });
  chat.resetItems(Array.from({ length: n }, (_, i) => ({
    kind: i % 80 === 0 ? 'user' : 'assistant', id: String(i), text: 'Сообщение ' + i, ts: i,
  })));
  return { chat, events };
}

test('newest page, stable cursor during live appends, reconnect and full history', () => {
  const { chat } = transcript(157);
  const tail = chat.snapshot(true);
  assert.equal(tail.items.length, 50);
  assert.deepEqual(tail.history, { remaining: 107, firstUserId: '0', lastUser: { id: '80', ts: 80 } });
  chat.upsert({ id: '157', kind: 'assistant', text: 'Новый ответ' });
  const middle = chat.historyBefore(tail.items[0].id);
  assert.equal(middle.remaining, 57);
  const restored = chat.snapshot(true, middle.items[0].id);
  assert.equal(restored.items.length, 101);
  const previous = chat.historyBefore(restored.items[0].id);
  const beginning = chat.historyBefore(previous.items[0].id);
  assert.equal(beginning.remaining, 0);
  assert.deepEqual([...beginning.items, ...previous.items, ...restored.items], chat.snapshot().items);
  assert.equal(chat.historyBefore('missing'), null);
  assert.equal(transcript(50).chat.snapshot(true).history, undefined);
  assert.deepEqual(transcript(0).chat.snapshot(true).items, []);
});

test('nested tool cards stay together, older updates keep their index and deltas precede the page', () => {
  const { chat, events } = transcript(110);
  chat.update('60', { parentId: '55' });
  chat.update('55', { parentId: '53' });
  assert.equal(chat.snapshot(true).history.remaining, 53);
  chat.update('45', { text: 'Привет' });
  assert.equal(events.at(-1).index, 45);
  chat.delta('45', '!');
  const page = chat.historyBefore('53');
  assert.equal(events.at(-1).t, 'delta');
  assert.equal(page.items.find((it) => it.id === '45').text, 'Привет!');
});

test('subscribers can page independently and legacy clients still get a full snapshot', async () => {
  const { Hub } = await import('../apps/agentd/src/hub.ts');
  const hub = new Hub();
  const { chat } = transcript(157);
  const chatId = chat.id;
  hub.register({
    agent: 'claude',
    list: async () => [chat.summary],
    load: async (c) => c.resetItems(chat.state.items),
    isLive: () => false,
  });
  await hub.refresh();
  const events = [];
  const client = { subs: new Set(), send: (m) => events.push(m) };
  const other = { subs: new Set(), send: (m) => assert.equal(m.state.items.length, 157) };
  await hub.handle(client, { t: 'subscribe', chatId, paged: true });
  await hub.handle(other, { t: 'subscribe', chatId });
  assert.equal(events[0].state.items.length, 50);
  await hub.handle(client, { t: 'history', chatId, beforeId: '107' });
  assert.equal(events[1].remaining, 57);
  await hub.handle(client, { t: 'history', chatId, beforeId: 'stale' });
  assert.equal(events[2].t, 'snapshot');
  await hub.handle(client, { t: 'unsubscribe', chatId });
  await hub.handle(client, { t: 'history', chatId, beforeId: '57' });
  assert.equal(events.length, 3);
});
