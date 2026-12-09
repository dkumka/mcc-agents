#!/usr/bin/env node
// «Удалить навсегда» end to end against a running agentd (run ON THE SERVER, better on a test instance — it starts real
// CLI sessions and deletes them). A conversation («Чат» mode) with an uploaded file; the agent writes a file into the
// conversation folder; with --rewind (claude / codex) the chat is first replaced by a rollback copy (the original becomes
// hidden); then `delete`. Prints the ids, folder and upload — check the CLI's storage for leftovers afterwards.
// Usage: node scripts/delete-test.mjs <socket> <claude|codex|antigravity|opencode> [--rewind]
import http from 'node:http';
import fs from 'node:fs';
import WebSocket from 'ws';

const [sock, agent = 'claude', flag] = process.argv.slice(2);
const rewind = flag === '--rewind';
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1), ...a);
const settings =
  agent === 'claude'
    ? { model: 'haiku', permissionMode: 'bypassPermissions' }
    : agent === 'opencode'
      ? { model: 'opencode-go/glm-5.3-flash', permissionMode: 'build' }
      : agent === 'antigravity'
        ? { model: 'gemini-4-neon', effort: 'low' }
        : { effort: 'low', permissionMode: 'never' };

function upload() {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(`delete-test ${new Date().toISOString()}\n`);
    const req = http.request(
      { socketPath: sock, path: '/api/upload', method: 'POST', headers: { Host: 'localhost', Origin: 'http://localhost', 'X-File-Name': 'delete-test.txt', 'Content-Type': 'text/plain', 'Content-Length': body.length } },
      (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(s)) : reject(new Error(`upload ${res.statusCode} ${s}`))));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const file = await upload();
log('uploaded', file.path);
const ws = new WebSocket(`ws+unix://${sock}:/ws`, { headers: { Host: 'localhost', Origin: 'http://localhost' } });
let chatId;
let cwd;
let phase = 0;
const all = new Set();
const summaries = new Map();

ws.on('open', () => {
  ws.send(
    JSON.stringify({
      t: 'create',
      reqId: 'c1',
      agent,
      cwd: '',
      mode: 'chat',
      settings,
      message: { text: 'Create a file note.txt containing the word hello in the current folder, then reply with one word: done.', files: [file] },
    }),
  );
});

function finish(code) {
  const left = { upload: fs.existsSync(file.path), folder: cwd ? fs.existsSync(cwd) : null };
  log('after delete:', JSON.stringify(left));
  console.log(`RESULT ${JSON.stringify({ ids: [...all], cwd, upload: file.path, left })}`);
  setTimeout(() => process.exit(code), 300);
}

ws.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  switch (m.t) {
    case 'created':
      if (m.reqId === 'c1') {
        chatId = m.chatId;
        all.add(chatId);
        log('created', chatId);
      } else if (m.reqId === 'f1') {
        log('rewind copy', m.chatId, '— original hidden');
        all.add(m.chatId);
        chatId = m.chatId;
        phase = 2;
        setTimeout(() => ws.send(JSON.stringify({ t: 'delete', reqId: 'd1', chatId, confirm: summaries.get(chatId)?.title })), 1500);
      }
      break;
    case 'chat':
      summaries.set(m.chat.id, m.chat);
      if (m.chat.id === chatId) {
        cwd ??= m.chat.cwd;
        if (m.chat.status === 'idle' && phase === 0) {
          phase = 1;
          log('turn done; folder', cwd, fs.readdirSync(cwd).join(' '));
          setTimeout(() => {
            if (rewind) ws.send(JSON.stringify({ t: 'fork', reqId: 'f1', chatId, title: 'delete-test rewind', rewind: true }));
            else {
              phase = 2;
              ws.send(JSON.stringify({ t: 'delete', reqId: 'd1', chatId, confirm: summaries.get(chatId)?.title }));
            }
          }, 1500);
        }
      }
      break;
    case 'item':
      if (m.item.kind === 'assistant' && !m.item.streaming) log('assistant', JSON.stringify(m.item.text.slice(0, 80)));
      if (m.item.kind === 'notice') log('notice', m.item.level, m.item.text);
      break;
    case 'state':
      if (m.patch.approvals?.length) {
        const a = m.patch.approvals[0];
        ws.send(JSON.stringify({ t: 'decide', chatId: m.chatId, decision: { approvalId: a.id, decision: 'allow' } }));
      }
      break;
    case 'chatRemoved':
      log('chatRemoved', m.chatId);
      break;
    case 'deleted':
      log('deleted', m.chatIds.join(', '));
      for (const id of m.chatIds) all.add(id);
      finish(0);
      break;
    case 'error':
      log('ERROR', m.message);
      if (phase === 2) finish(1);
      break;
  }
});
ws.on('error', (e) => {
  console.error('ws error', e.message);
  process.exit(1);
});
setTimeout(() => {
  log('timeout');
  finish(2);
}, 240_000);
