import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { config } from '../apps/agentd/src/config.ts';
import { check } from '../apps/agentd/src/fsapi.ts';
import { locate } from '../apps/agentd/src/locate.ts';

test('Claude scratchpad: only individual session screenshots are available to raw and locate', (t) => {
  const root = '/tmp/claude-' + process.getuid!();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(root, '-mcc-test-'));
  const original = config.claudeProjects;
  t.after(() => {
    config.claudeProjects = original;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  config.claudeProjects = path.join(tmp, 'projects');
  const session = randomUUID();
  const dir = path.join(tmp, session, 'scratchpad');
  const file = path.join(dir, 'Снимок 1.png');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  assert.throws(() => check(file, 'raw'), { status: 403 });
  const project = path.join(config.claudeProjects, path.basename(tmp));
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, session + '.jsonl'), '');
  assert.equal(locate(file).status, 'ok');
  assert.equal(check(file, 'raw'), file);
  assert.throws(() => check(file), { status: 403 });
  fs.symlinkSync(file, path.join(dir, 'alias.png'));
  for (const name of ['.env.png', 'fake.png', 'debug.log', 'script.svg', '../outside.png']) fs.writeFileSync(path.join(dir, name), 'not an image file');
  fs.symlinkSync('../outside.png', path.join(dir, 'escape.png'));
  fs.linkSync(path.join(dir, 'debug.log'), path.join(dir, 'hardlink.png'));
  for (const name of ['.', '.env.png', 'fake.png', 'debug.log', 'script.svg', '../outside.png', 'alias.png', 'escape.png', 'hardlink.png']) {
    const forbidden = path.join(dir, name);
    assert.throws(() => check(forbidden, 'raw'), { status: 403 }, name);
    assert.equal(locate(forbidden).status, 'forbidden', name);
  }
});
