#!/usr/bin/env node
// Imported chats, end to end (run ON THE SERVER against a test daemon — it starts a real CLI session, spends a little limit):
//   node scripts/import-test.mjs <socket> <data-dir of that daemon> <claude|codex|antigravity|opencode> [chat|code] [--keep]
// Imports a small dialogue with the CLI (apps/agentd/src/imported/cli.ts), checks it is listed and read-only, continues it
// with the agent (handoff + message), checks the agent remembers the imported facts, the imported steps are shown above
// the continuation (with a divider) and the hidden note is not. Then deletes both chats (unless --keep).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const [sock, data, agent = 'claude', mode = 'chat'] = args.filter((a) => !a.startsWith('--'));
if (!sock || !data) {
  console.error('node scripts/import-test.mjs <socket> <data-dir> <agent> [chat|code] [--keep]');
  process.exit(2);
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1), ...a);

// ---- the import: a fact only the imported history knows, and an attachment
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-import-test-'));
const id = `import-test-${mode}-${process.pid}`;
let project;
if (mode === 'code') {
  project = path.join(tmp, 'shop-api');
  fs.mkdirSync(project);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });
  fs.writeFileSync(path.join(project, 'prices.ts'), 'export const VAT = 0.2;\n');
}
fs.writeFileSync(path.join(tmp, 'notes.txt'), 'Кодовое слово проекта: ПЕЛИКАН\n');
const file = path.join(tmp, 'chat.json');
fs.writeFileSync(
  file,
  JSON.stringify({
    format: 'mcc-import/v1',
    id,
    title: `Проверка импорта (${mode})`,
    mode,
    source: { app: 'Cursor', host: 'тестовый Mac', ...(mode === 'code' ? { cwd: '/Users/test/dev/shop-api' } : {}) },
    ...(project ? { project } : {}),
    items: [
      { kind: 'user', text: 'Меня зовут Арсений, моего кота зовут Барсик. Кодовое слово — в файле.', ts: '2026-09-01T10:00:00Z', files: [{ path: 'notes.txt' }] },
      { kind: 'assistant', text: 'Запомнил: вы Арсений, кот — Барсик, кодовое слово ПЕЛИКАН.', ts: '2026-09-01T10:00:10Z' },
      ...(mode === 'code'
        ? [
            { kind: 'tool', category: 'edit', title: 'prices.ts', diffs: [{ path: '/Users/test/dev/shop-api/prices.ts', unified: '@@ -1 +1 @@\n-export const VAT = 0.18;\n+export const VAT = 0.2;' }] },
            { kind: 'tool', category: 'bash', title: 'npm test', output: '12 passed', exitCode: 0 },
            { kind: 'assistant', text: 'НДС поменял на 20% в prices.ts, тесты прошли.' },
          ]
        : []),
    ],
  }),
);
const out = execFileSync(process.execPath, [path.join(repo, 'apps/agentd/src/imported/cli.ts'), file], { env: { ...process.env, AGENTD_DATA: data }, encoding: 'utf8' });
log('import:', out.trim().split('\n')[0]);
const importedId = `imported:${id}`;

// ---- the daemon
const ws = new WebSocket(`ws+unix://${sock}:/ws`, { headers: { Host: 'localhost', Origin: 'http://localhost' } });
const send = (m) => ws.send(JSON.stringify(m));
const waiters = [];
// every message is kept: several frames can arrive in one tick, before the next wait() is set up
const seen = [];
const mark = () => seen.length;
const wait = (pred, what, ms = 180_000, from = seen.length) => {
  const hit = seen.slice(from).find(pred);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), ms);
    waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
  });
};
ws.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  seen.push(m);
  if (m.t === 'error') log('server error:', m.message);
  for (const w of [...waiters]) {
    if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  }
});
await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));

try {
  // listed at once or within the refresh period (10 s)
  const list = await wait((m) => m.t === 'chats', 'chats', 10_000, 0);
  const summary = list.chats.find((c) => c.id === importedId) ?? (await wait((m) => m.t === 'chat' && m.chat.id === importedId, 'listed', 20_000, 0)).chat;
  log('listed:', summary.title, summary.mode, summary.cwd || '(no project)', JSON.stringify(summary.imported));
  assert.equal(summary.agent, 'imported');
  assert.equal(summary.mode, mode);
  if (mode === 'code') assert.equal(summary.cwd, project);

  send({ t: 'subscribe', chatId: importedId, paged: true });
  const snap = await wait((m) => m.t === 'snapshot' && m.chatId === importedId, 'snapshot');
  assert.equal(snap.state.items.length, mode === 'code' ? 5 : 2);
  const att = snap.state.items[0].files?.[0];
  assert(att && fs.existsSync(att.path), 'attachment copied');
  log('history:', snap.state.items.length, 'items; attachment', att.path);

  send({ t: 'send', chatId: importedId, message: { text: 'привет' } });
  const ro = await wait((m) => m.t === 'error', 'read-only error', 10_000);
  assert.match(ro.message, /только для чтения/);
  log('read-only: ok');

  // ---- continue with the agent
  const settings =
    agent === 'claude'
      ? { model: 'haiku', permissionMode: 'default' }
      : agent === 'opencode'
        ? { model: 'opencode-go/glm-5.3-flash', permissionMode: 'build' }
        : agent === 'antigravity'
          ? { model: 'gemini-4-neon', effort: 'low', permissionMode: 'default' }
          : { effort: 'low', permissionMode: 'untrusted' };
  const question =
    mode === 'code'
      ? 'Как зовут моего кота, какое кодовое слово и в какой папке на этом сервере лежит prices.ts? Ответь одной строкой, ничего не меняй.'
      : 'Как зовут моего кота и какое кодовое слово? Ответь одной строкой.';
  const before = mark();
  send({ t: 'handoff', reqId: 'h1', chatId: importedId, agent, settings, message: { text: question } });
  const created = await wait((m) => (m.t === 'created' && m.reqId === 'h1') || (m.t === 'error' && m.reqId === 'h1'), 'created', 180_000, before);
  assert.equal(created.t, 'created', created.message);
  const chatId = created.chatId;
  log('continued in', chatId);

  // the snapshot comes first, then the first message as an item
  const userMsg = wait((m) => m.t === 'item' && m.chatId === chatId && m.item.kind === 'user', 'first message', 30_000, before);
  const first = await wait((m) => m.t === 'snapshot' && m.chatId === chatId, 'continuation snapshot', 30_000, before);
  const items = first.state.items;
  const divider = items.findIndex((it) => it.id === 'imp:end');
  assert(divider > 0, 'divider after the imported steps');
  assert(items.slice(0, divider + 1).every((it) => it.imported), 'imported steps marked');
  const { item: user } = await userMsg;
  assert(!user.imported, 'own first message');
  assert.equal(user.text, question, 'the hidden note is not shown');
  assert(user.files?.some((f) => /история-импорт/.test(f.name)), 'history file attached');
  log('shown:', divider, 'imported steps + divider; first message as typed, with', user.files.map((f) => f.name).join(', '));
  const histFile = user.files.find((f) => /история-импорт/.test(f.name)).path;
  const hist = fs.readFileSync(histFile, 'utf8');
  assert.match(hist, /Барсик/);
  if (mode === 'code') assert(hist.includes(project), 'the project here is in the history file');

  let answer = '';
  await wait((m) => {
    if (m.t === 'item' && m.chatId === chatId && m.item.kind === 'notice') log('notice', m.item.level, m.item.text);
    if (m.t === 'item' && m.chatId === chatId && m.item.kind === 'assistant' && !m.item.streaming && m.item.text) answer = m.item.text;
    if (m.t === 'state' && m.chatId === chatId && m.patch.approvals?.length) {
      const a = m.patch.approvals[0];
      log('approval', a.kind, a.title);
      send({ t: 'decide', chatId, decision: { approvalId: a.id, decision: 'allow' } });
    }
    return m.t === 'chat' && m.chat.id === chatId && m.chat.status === 'idle' && !!answer;
  }, 'answer', 300_000);
  log('answer:', JSON.stringify(answer));
  assert.match(answer, /Барсик/i);
  assert.match(answer, /пеликан/i);
  if (mode === 'code') assert(answer.includes('shop-api'), 'mentions the project folder');

  // (the note stays hidden when the daemon reads the CLI's history again — check with --keep, restart the daemon, open)

  if (!keep) {
    for (const c of [chatId, importedId]) {
      send({ t: 'delete', reqId: `d-${c}`, chatId: c });
      const d = await wait((m) => (m.t === 'deleted' || m.t === 'error') && m.reqId === `d-${c}`, 'delete');
      assert.equal(d.t, 'deleted', d.message);
    }
    assert(!fs.existsSync(att.path), 'imported attachment removed');
    log('deleted both chats');
  }
  log('OK');
  process.exit(0);
} catch (e) {
  console.error('FAIL', e.message);
  process.exit(1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
