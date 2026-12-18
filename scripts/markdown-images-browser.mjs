// shot --sock /run/mcc-agents/local.sock / -w 375,402,1280 --script scripts/markdown-images-browser.mjs
// Synthetic chat and API. Broken routing must fail even when the browser accepts a relative <img src>.
import assert from 'node:assert/strict';

export default async function checkImages({ page, url }) {
  const chatId = 'claude:images';
  const cwd = '/home/agent/project';
  const summary = {
    id: chatId, agent: 'claude', nativeId: 'images', cwd, title: 'Превью',
    status: 'idle', origin: 'web', createdAt: Date.now(), updatedAt: Date.now(),
  };
  const items = [{
    id: '1', kind: 'assistant',
    text: '![Один](/home/agent/project/1.png)\n![Два](file:///home/agent/project/два файла.png)',
  }];
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const image = { contentType: 'image/gif', body: pixel };
  await page.route('https://cdn.example/test', (route) => route.fulfill(image));
  await page.route('**/api/**', (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const path = searchParams.get('path');
    if (pathname === '/api/raw') {
      assert(!searchParams.has('thumb'));
      return route.fulfill(path === cwd + '/missing.png' ? { status: 404 } : image);
    }
    if (pathname === '/api/locate') return route.fulfill({ json: { path, status: 'ok', matches: [] } });
    const caps = { defaults: {}, available: true, agent: 'claude', models: [], commands: [], permissionModes: [] };
    return route.fulfill({ json: pathname === '/api/caps' ? caps : [] });
  });
  let send;
  await page.routeWebSocket('**/ws', (ws) => {
    send = (msg) => ws.send(JSON.stringify({ chatId, ...msg }));
    send({ t: 'chats', chats: [summary] });
    ws.onMessage((data) => {
      if (JSON.parse(data).t !== 'subscribe') return;
      send({ t: 'snapshot', state: { summary, items, settings: {}, approvals: [], tasks: [], todos: [], live: true } });
    });
  });
  await page.goto(new URL('/?chat=' + chatId, url).href);
  const images = page.locator('.md img');
  await images.nth(1).waitFor();
  const shot = '/tmp/claude-1000/-home-agent-project/11111111-2222-3333-4444-555555555555/scratchpad/кадр 1.png';
  send({ t: 'item', index: 1, item: {
    id: '2', kind: 'assistant',
    text: '![Три](./3%20a.gif) ![Сайт](https://cdn.example/test) ![Нет](missing.png)\n\n`![Пример](a b.png)`\n\nСнимок `' + shot + '` и ещё раз `' + shot + '`.\n\n```\n' + shot + '\n```',
  } });
  await page.getByText('Изображение недоступно — Нет').waitFor();
  assert.equal(await images.count(), 5);
  await images.evaluateAll((els) => Promise.all(els.map((el) => el.decode())));
  for (const [i, name] of ['1.png', 'два файла.png', '3 a.gif'].entries()) {
    const src = new URL(await images.nth(i).getAttribute('src'), url);
    assert.equal(src.pathname, '/api/raw');
    assert.equal(src.searchParams.get('path'), cwd + '/' + name);
  }
  assert.equal(await images.nth(3).getAttribute('src'), 'https://cdn.example/test');
  const src = new URL(await images.last().getAttribute('src'), url);
  assert.equal(src.pathname, '/api/raw');
  assert.equal(src.searchParams.get('path'), shot);
  assert.equal(await page.locator('.md a').first().getAttribute('href'), src.pathname + src.search);
  await page.getByRole('button', { name: 'Открыть изображение — Один' }).click();
  const viewer = page.getByRole('dialog');
  await viewer.locator('img').waitFor();
  const download = new URL(await viewer.locator('a[download]').getAttribute('href'), url);
  assert.equal(download.searchParams.get('path'), cwd + '/1.png');
  assert.equal(download.searchParams.get('dl'), '1');
}
