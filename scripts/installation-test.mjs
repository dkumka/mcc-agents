// Run with node --test. No CLI processes, user data, or network access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-installation-'));
process.env.AGENTD_DATA = root;
process.env.AGENTD_CHAT_ROOT = path.join(root, 'chat');
process.env.AGENTD_AGENTS = 'codex,opencode';
process.env.AGENTD_DEFAULT_MODE = 'chat';
const { installation } = await import('../apps/agentd/src/config.ts');
const { Hub } = await import('../apps/agentd/src/hub.ts');
const { store, flushStore } = await import('../apps/agentd/src/store.ts');
after(() => {
  flushStore();
  fs.rmSync(root, { recursive: true, force: true });
});

test('server defaults and per-instance selection', () => {
  assert.deepEqual(installation({}), { agents: ['claude', 'codex', 'antigravity', 'opencode'], defaultMode: 'code' });
  assert.deepEqual(installation({ AGENTD_AGENTS: ' Codex, opencode,codex ', AGENTD_DEFAULT_MODE: 'chat' }),
    { agents: ['codex', 'opencode'], defaultMode: 'chat' });
  assert.deepEqual(installation({ AGENTD_AGENTS: 'opencode' }).agents, ['opencode']);
  for (const value of ['', ' ', 'unknown', 'codex,unknown', 'constructor']) {
    assert.throws(() => installation({ AGENTD_AGENTS: value }), /AGENTD_AGENTS/);
  }
  assert.throws(() => installation({ AGENTD_DEFAULT_MODE: 'other' }), /AGENTD_DEFAULT_MODE/);
});

test('unregistered agents cannot start chats or receive settings', async () => {
  const hub = new Hub();
  for (const agent of ['claude', 'constructor']) {
    for (const t of ['create', 'pick']) {
      await assert.rejects(hub.handle({}, { t, agent, mode: 'chat' }), /неизвестный агент/);
    }
  }
});

test('disabled agents stay out of hello and cached limits', () => {
  const hub = new Hub();
  const events = [];
  store.setLimits({ agent: 'claude', windows: [] });
  store.setLimits({ agent: 'codex', windows: [] });
  hub.addClient({ send: (m) => events.push(m) });
  assert.equal(events[0].defaultMode, 'chat');
  assert.deepEqual(events[0].agents, ['codex', 'opencode']);
  assert.deepEqual(events.find((m) => m.t === 'limits').limits.map((l) => l.agent), ['codex']);
});

test('deleting a handoff preserves the folder of a disabled agent, including legacy links', async () => {
  const hub = new Hub();
  const chats = ['2026-12-18-000001', '2026-12-18-000002', '2026-12-18-000003'].map((name) => {
    const cwd = path.join(root, 'chat', name);
    fs.mkdirSync(cwd, { recursive: true });
    return { id: 'codex:' + name, nativeId: name, agent: 'codex', cwd, title: name, status: 'idle' };
  });
  hub.register({ agent: 'codex', list: async () => chats, load: async () => {}, remove: async () => {} });
  store.setMeta('claude:other', { handoffFrom: 'codex:2026-12-18-000002' });
  store.setMeta('antigravity:other', { chatDir: chats[2].cwd });
  await hub.refresh();
  for (const c of chats) await hub.handle({ send() {} }, { t: 'delete', chatId: c.id, confirm: c.title });
  assert.deepEqual(chats.map((c) => fs.existsSync(c.cwd)), [false, true, true]);
});
