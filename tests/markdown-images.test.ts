import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { imagePath, linkUrl, rawUrl } from '../apps/web/src/lib/files.ts';

const cwd = '/home/agent/project';

test('Markdown images use the original file on the agent, with one URL decoding pass', () => {
  for (const [src, expected] of [
    ['/home/agent/project/general.png', 'general.png'],
    ['file:///home/agent/project/Лента%201.JPG', 'Лента 1.JPG'],
    ['file://localhost/home/agent/project/x.gif', 'x.gif'],
    ['./папка/../снимок экрана.jpeg', 'снимок экрана.jpeg'],
    ['../project/%D0%B0%23%3F%26+%2520.webp?v=2#x', 'а#?&+%20.webp'],
  ]) {
    const resolved = imagePath(linkUrl(src), cwd);
    assert.equal(resolved, cwd + '/' + expected);
    const url = new URL(rawUrl(resolved), 'https://remote.example');
    assert.equal(url.pathname, '/api/raw');
    assert.deepEqual([...url.searchParams], [['path', resolved]]);
  }
});

test('external images, unsafe schemes and non-images never become local file reads', () => {
  for (const src of ['https://cdn.example/a.png', '//host/a.png', 'file://host/a.png', 'javascript:a.png',
    'data:image/png,a.png', 'x%00.png', 'x%FF.png', '/etc/passwd', 'a.txt?x=.png']) {
    assert.equal(imagePath(linkUrl(src), cwd), null, src);
  }
  assert.equal(imagePath('a.png', null), null);
});

test('raw API rejects traversal, protected directories and symlinks outside the allowed tree', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-images-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'allowed');
  process.env.AGENTD_PROJECT_ROOTS = root;
  const { check } = await import('../apps/agentd/src/fsapi.ts');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  for (const file of ['allowed.png', '.git/hidden.png', '../outside.png']) fs.writeFileSync(path.join(root, file), '');
  fs.symlinkSync('../outside.png', path.join(root, 'link.png'));
  assert.equal(check(imagePath('allowed.png', root)), path.join(root, 'allowed.png'));
  for (const src of ['%2e%2e/outside.png', '.git/hidden.png', 'link.png']) {
    assert.throws(() => check(imagePath(src, root)), { status: 403 });
  }
});
