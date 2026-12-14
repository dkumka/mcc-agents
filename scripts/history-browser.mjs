// shot --sock /run/mcc-agents/local.sock / -w 375,1280 --script scripts/history-browser.mjs
// All interactions after navigation use a synthetic chat and a mock transport.
import assert from 'node:assert/strict';

export default async function checkHistory({ page, url }) {
  const chatId = 'claude:test';
  const summary = {
    id: chatId, agent: 'claude', nativeId: 'test', cwd: '/tmp/test', title: 'Проверка истории',
    status: 'running', origin: 'web', createdAt: Date.now(), updatedAt: Date.now(),
  };
  const items = Array.from({ length: 137 }, (_, i) => ({
    id: String(i), kind: i % 80 === 0 ? 'user' : 'assistant',
    text: i % 80 === 0 ? 'Как открыть старые сообщения?' : 'Сообщение ' + i + '. История диалога загружается по мере прокрутки.',
    streaming: i === 136,
  }));
  const requests = [];
  const clients = new Set();
  const caps = { defaults: {}, available: true, agent: 'claude', models: [], commands: [], permissionModes: [] };
  await page.route('**/api/**', (r) => r.fulfill({ json: r.request().url().includes('/caps') ? caps : [] }));
  await page.routeWebSocket('**/ws', (ws) => {
    const send = (msg) => ws.send(JSON.stringify({ chatId, ...msg }));
    send({ t: 'chats', chats: [summary] });
    ws.onMessage((data) => {
      const m = JSON.parse(data);
      if (m.t === 'subscribe') {
        assert(m.paged);
        clients.add(ws);
        const remaining = Number(m.fromId ?? 87);
        const history = { remaining, firstUserId: '0', lastUser: { id: '80' } };
        send({ t: 'snapshot', state: { summary, items: items.slice(remaining), history, settings: {}, approvals: [], tasks: [], todos: [], live: true } });
      }
      if (m.t === 'history') {
        requests.push(m.beforeId);
        const end = Number(m.beforeId);
        const remaining = Math.max(0, end - 50);
        send({ t: 'item', index: 10, item: items[10] });
        send({ t: 'delta', itemId: '136', text: ' Продолжение ответа.'.repeat(14) });
        setTimeout(() => send({ t: 'history', beforeId: m.beforeId, items: items.slice(remaining, end), remaining }), 250);
      }
    });
  });
  await page.goto(new URL('/?chat=' + chatId, url).href);
  const rows = page.locator('[data-message]');
  const scroller = page.locator('.overflow-y-auto:has([data-message])').last();
  const distance = () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await rows.last().waitFor({ timeout: 5000 });
  assert.equal(await rows.count(), 50);
  assert(await distance() < 2);

  // Two mobile wakes before the 500 ms retry used to leave three subscribers.
  for (let i = 0; i < 2; i++) {
    const ws = [...clients].at(-1);
    clients.delete(ws);
    await ws.close();
    await page.waitForTimeout(90);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(720);
  }
  for (const ws of clients) ws.send(JSON.stringify({ t: 'delta', chatId, itemId: '136', text: ' Ответ.' }));
  await page.waitForTimeout(200);
  assert.equal(await rows.last().textContent(), items.at(-1).text + ' Ответ.');
  assert.equal(clients.size, 1);

  for (const [first, count] of [[87, 100], [37, 137]]) {
    const row = page.locator('[data-message="' + first + '"]');
    await scroller.evaluate((el) => { el.scrollTop = 100; });
    const before = (await row.boundingBox()).y;
    await page.waitForFunction((n) => document.querySelectorAll('[data-message]').length === n, count, { timeout: 5000 });
    await page.waitForTimeout(150);
    const shift = (await row.boundingBox()).y - before;
    console.log(count, 'rows, position change', shift);
    assert(Math.abs(shift) <= 1);
  }
  assert.deepEqual(requests, ['87', '37']);
  assert.deepEqual(await rows.evaluateAll((els) => els.map((el) => el.dataset.message)), items.map((i) => i.id));
  assert.equal(await page.getByText('Форк отсюда').count(), 1);
  await page.getByRole('button', { name: 'Вниз', exact: true }).click();
  await page.waitForTimeout(200);
  assert(await distance() < 2);
}
