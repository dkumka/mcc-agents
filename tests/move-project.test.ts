import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind, ChatSummary, SendPayload, ServerMessage } from '@mcc-agents/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-move-project-test-'));
const dataDir = path.join(root, 'state');
const chatRoot = path.join(root, 'chat');
const projectsRoot = path.join(root, 'dev');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(chatRoot, { recursive: true });
fs.mkdirSync(projectsRoot, { recursive: true });

process.env.AGENTD_DATA = dataDir;
process.env.AGENTD_CHAT_ROOT = chatRoot;
process.env.AGENTD_PROJECT_ROOTS = projectsRoot;
process.env.AGENTD_NOTIFY = '0';
process.env.AGENTD_TELEGRAM = '0';

const { store, loadStore, flushStore } = await import('../apps/agentd/src/store.ts');
const { Hub } = await import('../apps/agentd/src/hub.ts');
const { ImportedAdapter } = await import('../apps/agentd/src/imported/index.ts');
const { UPLOADS_DIR } = await import('../apps/agentd/src/uploads.ts');
const { IMPORT_DIR } = await import('../apps/agentd/src/imported/format.ts');

loadStore();

function mkProject(name: string, withGit = false): string {
  const dir = path.join(projectsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  if (withGit) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    execFileSync('git', ['add', 'README.md'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  }
  return dir;
}

interface MockRecord {
  agent: AgentKind;
  nativeId: string;
  cwd: string;
  sent: SendPayload[];
}

function makeMockAdapter(
  agent: AgentKind,
  initial: ChatSummary[],
  opts: {
    onPrepare?: (cwd: string) => Promise<string> | string;
    onSend?: (chatId: string, msg: SendPayload) => Promise<void> | void;
    loadItems?: Record<string, { text: string; reply: string }>;
  } = {},
) {
  let seq = 0;
  const list = [...initial];
  const created: MockRecord[] = [];
  const adapter = {
    agent,
    async list() {
      return list.map((s) => ({ ...s }));
    },
    async load(chat: { id: string; resetItems: (items: unknown[]) => void }) {
      const sample = opts.loadItems?.[chat.id] ?? {
        text: 'Сделаем приложение для macOS — замену Paste',
        reply: 'Обсудили архитектуру и синхронизацию буфера обмена.',
      };
      chat.resetItems([
        { kind: 'user', id: 'u1', ts: 1000, text: sample.text },
        { kind: 'assistant', id: 'a1', ts: 2000, text: sample.reply },
      ]);
    },
    async prepare(cwd: string) {
      const nativeId = opts.onPrepare ? await opts.onPrepare(cwd) : `${agent}-moved-${++seq}`;
      const rec: MockRecord = { agent, nativeId, cwd, sent: [] };
      created.push(rec);
      list.push({
        id: `${agent}:${nativeId}`,
        agent,
        nativeId,
        cwd,
        title: `CLI auto title ${nativeId}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'idle',
        origin: 'web',
      });
      return nativeId;
    },
    async remove() {},
    async fork() {
      return 'fork-1';
    },
    async send(chat: { id: string; nativeId: string; setStatus: (s: string) => void }, msg: SendPayload) {
      const rec = created.find((r) => r.nativeId === chat.nativeId);
      rec?.sent.push(msg);
      if (opts.onSend) await opts.onSend(chat.id, msg);
      chat.setStatus('idle');
    },
    async interrupt() {},
    async decide() {},
    async applySettings() {},
    async stopTask() {},
    async release() {},
    async capabilities() {
      return { agent, available: true, models: [], permissionModes: [], defaults: {}, commands: [] };
    },
    isLive() {
      return false;
    },
    shutdown() {},
  };
  return { adapter, created, list };
}

function makeClient() {
  const msgs: ServerMessage[] = [];
  return {
    id: 1,
    subs: new Set<string>(),
    visible: null as string | null,
    msgs,
    send(m: ServerMessage) {
      msgs.push(m);
    },
  };
}

after(async () => {
  flushStore();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('move project (handoff with target cwd)', () => {
  it('moves project chats across claude, codex, antigravity, opencode preserving metadata and archiving source', async () => {
    const wrongDir = mkProject('supa-wrong', true);
    const targetDir = mkProject('paste-mac', true);
    fs.writeFileSync(path.join(wrongDir, 'untouched.txt'), 'stays in wrong project');

    const agents: AgentKind[] = ['claude', 'codex', 'antigravity', 'opencode'];
    const hub = new Hub();
    const mocks = {} as Record<AgentKind, ReturnType<typeof makeMockAdapter>>;
    for (const a of agents) {
      const m = makeMockAdapter(a, [
        {
          id: `${a}:orig-1`,
          agent: a,
          nativeId: 'orig-1',
          cwd: wrongDir,
          title: `Paste app (${a})`,
          createdAt: 1000,
          updatedAt: 2000,
          status: 'idle',
          origin: 'web',
        },
      ]);
      mocks[a] = m;
      hub.register(m.adapter as never);
    }
    await hub.refresh();

    const client = makeClient();
    const movedIds: Record<AgentKind, string> = {} as Record<AgentKind, string>;

    for (const a of agents) {
      const srcId = `${a}:orig-1`;
      store.setMeta(srcId, { title: `Замена Paste (${a})`, pinned: true, taskStage: 'in-progress' });
      const reqId = `move-${a}`;
      await hub.handle(client, {
        t: 'handoff',
        reqId,
        chatId: srcId,
        agent: a,
        cwd: targetDir,
        settings: { model: 'test-model' },
        note: 'Дальше работаем только в paste-mac',
      });
      const createdEv = client.msgs.find((m) => m.t === 'created' && m.reqId === reqId);
      assert.ok(createdEv && createdEv.t === 'created', `expected created event for ${a}`);
      const newId = createdEv.chatId;
      movedIds[a] = newId;

      const summaries = hub.summaries();
      const moved = summaries.find((c) => c.id === newId)!;
      const orig = summaries.find((c) => c.id === srcId)!;

      // New chat is in target project with preserved metadata and link
      assert.equal(moved.cwd, targetDir);
      assert.equal(moved.title, `Замена Paste (${a})`);
      assert.equal(moved.pinned, true);
      assert.equal(moved.taskStage, 'in-progress');
      assert.equal(moved.handoffFrom, srcId);
      assert.equal(moved.archived, false);

      // Original chat is archived, unpinned, cleared of active stage, and linked to the moved chat
      assert.equal(orig.cwd, wrongDir);
      assert.equal(orig.archived, true);
      assert.equal(orig.pinned, false);
      assert.equal(orig.taskStage, undefined);
      assert.equal(orig.handoffTo, newId);

      // Prompt and transcript explain old vs new folder and forbid touching old project files without approval
      const rec = mocks[a].created.at(-1)!;
      assert.equal(rec.cwd, targetDir);
      assert.equal(rec.sent.length, 1);
      const sentText = rec.sent[0].text;
      assert.match(sentText, new RegExp(targetDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(sentText, new RegExp(wrongDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(sentText, /НЕ перемещались автоматически/);
      assert.match(sentText, /отдельное решение пользователя/);
      assert.match(sentText, /Дальше работаем только в paste-mac/);

      // Attached transcript file exists and records old & new cwd + original conversation
      const pathMatch = sentText.match(/(\/[^\s`]+история-[^\s`]+\.md)/);
      assert.ok(pathMatch, 'transcript file path attached');
      const md = fs.readFileSync(pathMatch[1], 'utf8');
      assert.match(md, /Прежняя папка \(ошибочный проект\)/);
      assert.match(md, /Новая рабочая папка/);
      assert.match(md, /Сделаем приложение для macOS — замену Paste/);
      assert.match(md, /Целевой проект сейчас/);

      // Source project files are untouched
      assert.equal(fs.readFileSync(path.join(wrongDir, 'untouched.txt'), 'utf8'), 'stays in wrong project');
    }

    // Survives store flush + reload + hub refresh without CLI auto-title overwriting custom title
    flushStore();
    loadStore();
    await hub.refresh();
    for (const a of agents) {
      const moved = hub.summaries().find((c) => c.id === movedIds[a])!;
      assert.equal(moved.cwd, targetDir);
      assert.equal(moved.title, `Замена Paste (${a})`);
      assert.equal(moved.pinned, true);
      assert.equal(moved.taskStage, 'in-progress');
    }

    // Idempotent retry with the same reqId returns existing chat without creating a duplicate
    const beforeCount = mocks.codex.created.length;
    const retryClient = makeClient();
    await hub.handle(retryClient, {
      t: 'handoff',
      reqId: 'move-codex',
      chatId: 'codex:orig-1',
      agent: 'codex',
      cwd: targetDir,
      settings: {},
    });
    assert.equal(mocks.codex.created.length, beforeCount);
    assert.deepEqual(
      retryClient.msgs.find((m) => m.t === 'created'),
      { t: 'created', reqId: 'move-codex', chatId: movedIds.codex },
    );
  });

  it('rejects same folder, chat dir, missing dir, busy chats, background tasks, busyElsewhere, and concurrent requests', async () => {
    const dirA = mkProject('proj-a');
    const dirB = mkProject('proj-b');
    const symlinkA = path.join(projectsRoot, 'proj-a-link');
    fs.symlinkSync(dirA, symlinkA);
    const plainFile = path.join(dirA, 'README.md');

    let releasePrepare!: () => void;
    let inPrepare!: () => void;
    const prepareStarted = new Promise<void>((r) => (inPrepare = r));
    const prepareGate = new Promise<void>((r) => (releasePrepare = r));

    const hub = new Hub();
    const mock = makeMockAdapter(
      'codex',
      [
        {
          id: 'codex:guard-1',
          agent: 'codex',
          nativeId: 'guard-1',
          cwd: dirA,
          title: 'Guard test',
          createdAt: 1,
          updatedAt: 2,
          status: 'idle',
          origin: 'web',
        },
      ],
      {
        onPrepare: async () => {
          inPrepare();
          await prepareGate;
          return 'slow-1';
        },
      },
    );
    hub.register(mock.adapter as never);
    await hub.refresh();

    const client = makeClient();
    const chat = hub.peek('codex:guard-1')!;

    // Same folder (exact, trailing slash, symlink)
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g1', chatId: chat.id, agent: 'codex', cwd: dirA, settings: {} }),
      /уже находится в этом проекте/,
    );
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g2', chatId: chat.id, agent: 'codex', cwd: `${dirA}/`, settings: {} }),
      /уже находится в этом проекте/,
    );
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g3', chatId: chat.id, agent: 'codex', cwd: symlinkA, settings: {} }),
      /уже находится в этом проекте/,
    );

    // Invalid target paths
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g4', chatId: chat.id, agent: 'codex', cwd: path.join(projectsRoot, 'nope'), settings: {} }),
      /папка проекта не найдена/,
    );
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g5', chatId: chat.id, agent: 'codex', cwd: plainFile, settings: {} }),
      /не является папкой/,
    );
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'g6', chatId: chat.id, agent: 'codex', cwd: chatRoot, settings: {} }),
      /папку бесед/,
    );

    // Busy statuses
    for (const status of ['running', 'starting', 'waiting'] as const) {
      chat.setSummary({ status });
      await assert.rejects(
        hub.handle(client, { t: 'handoff', reqId: `busy-${status}`, chatId: chat.id, agent: 'codex', cwd: dirB, settings: {} }),
        /Агент ещё работает/,
      );
    }
    chat.setSummary({ status: 'idle' });

    // Running background task
    chat.upsertTask({ id: 'bg1', description: 'build', type: 'bash', status: 'running', startedAt: Date.now() });
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'bg-running', chatId: chat.id, agent: 'codex', cwd: dirB, settings: {} }),
      /фоновые задачи/,
    );
    chat.upsertTask({ id: 'bg1', status: 'completed', endedAt: Date.now() });

    // Busy elsewhere (e.g. terminal session)
    chat.patch({ busyElsewhere: 'PID 999' });
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'elsewhere', chatId: chat.id, agent: 'codex', cwd: dirB, settings: {} }),
      /в другом процессе/,
    );
    chat.patch({ busyElsewhere: undefined });

    // Concurrent duplicate request while first move is in flight
    const first = hub.handle(client, { t: 'handoff', reqId: 'conc-1', chatId: chat.id, agent: 'codex', cwd: dirB, settings: {} });
    await prepareStarted;
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'conc-2', chatId: chat.id, agent: 'codex', cwd: dirB, settings: {} }),
      /уже выполняется/,
    );
    releasePrepare();
    await first;
    assert.equal(mock.created.length, 1);
  });

  it('handles prepare failure and partial send failure without losing source chat or history', async () => {
    const dirSrc = mkProject('partial-src');
    const dirDst = mkProject('partial-dst');
    store.setProject(dirDst, { archived: true });

    const hub = new Hub();
    let mode: 'fail-prepare' | 'fail-send' = 'fail-prepare';
    const mock = makeMockAdapter(
      'claude',
      [
        {
          id: 'claude:safe-1',
          agent: 'claude',
          nativeId: 'safe-1',
          cwd: dirSrc,
          title: 'Important task',
          createdAt: 1,
          updatedAt: 2,
          status: 'idle',
          origin: 'web',
        },
      ],
      {
        onPrepare: () => {
          if (mode === 'fail-prepare') throw new Error('CLI failed to start');
          return 'partial-new-1';
        },
        onSend: () => {
          if (mode === 'fail-send') throw new Error('API rate limit');
        },
      },
    );
    hub.register(mock.adapter as never);
    await hub.refresh();

    store.setMeta('claude:safe-1', { title: 'Важная задача', pinned: true, taskStage: 'in-progress' });
    const client = makeClient();
    const uploadsBefore = fs.existsSync(UPLOADS_DIR) ? fs.readdirSync(UPLOADS_DIR) : [];

    // 1. prepare fails → transcript cleaned up, target project stays archived, source untouched
    await assert.rejects(
      hub.handle(client, { t: 'handoff', reqId: 'fail-p', chatId: 'claude:safe-1', agent: 'claude', cwd: dirDst, settings: {} }),
      /CLI failed to start/,
    );
    const uploadsAfter = fs.existsSync(UPLOADS_DIR) ? fs.readdirSync(UPLOADS_DIR) : [];
    assert.deepEqual(uploadsAfter, uploadsBefore, 'orphaned transcript file removed');
    assert.equal(store.project(dirDst).archived, true, 'target project archive state restored');
    const origAfterPrepareFail = hub.summaries().find((c) => c.id === 'claude:safe-1')!;
    assert.equal(origAfterPrepareFail.archived, false);
    assert.equal(origAfterPrepareFail.pinned, true);
    assert.equal(origAfterPrepareFail.taskStage, 'in-progress');
    assert.equal(origAfterPrepareFail.handoffTo, undefined);

    // 2. prepare succeeds, send fails → new chat shows warning, source stays active & unarchived
    mode = 'fail-send';
    await hub.handle(client, { t: 'handoff', reqId: 'fail-s', chatId: 'claude:safe-1', agent: 'claude', cwd: dirDst, settings: {} });
    const origAfterSendFail = hub.summaries().find((c) => c.id === 'claude:safe-1')!;
    assert.equal(origAfterSendFail.archived, false, 'source not archived on partial send failure');
    assert.equal(origAfterSendFail.pinned, true, 'source stays pinned on partial send failure');
    assert.equal(origAfterSendFail.taskStage, 'in-progress', 'source keeps stage on partial send failure');
    const partialChat = hub.peek('claude:partial-new-1')!;
    assert.equal(partialChat.summary.status, 'error');
    assert.ok(
      partialChat.state.items.some((it) => it.kind === 'notice' && it.level === 'warn' && /исходный чат оставлен активным/.test(it.text)),
      'new chat warns that source stayed active',
    );
  });

  it('supports both existing imported continuation and moving an imported chat to a project', async () => {
    const dirOld = mkProject('imp-old');
    const dirNew = mkProject('imp-new', true);
    fs.mkdirSync(IMPORT_DIR, { recursive: true });
    const makeImported = (id: string, project: string) =>
      fs.writeFileSync(
        path.join(IMPORT_DIR, `${id}.json`),
        JSON.stringify({
          format: 'mcc-import/v1',
          id,
          title: `Импорт ${id}`,
          mode: 'code',
          project,
          source: { app: 'Cursor', host: 'MacBook', cwd: '/Users/dev/old' },
          items: [
            { kind: 'user', id: 'iu1', text: 'Начали обсуждать Paste' },
            { kind: 'assistant', id: 'ia1', text: 'Зафиксировали требования' },
          ],
        }),
      );
    makeImported('imp-continue', dirOld);
    makeImported('imp-move', dirOld);

    const hub = new Hub();
    const mock = makeMockAdapter('codex', []);
    hub.register(mock.adapter as never);
    hub.register(new ImportedAdapter(hub));
    await hub.refresh();

    const client = makeClient();

    // 1. Existing imported continuation (with user message) still works and leaves imported chat unarchived
    await hub.handle(client, {
      t: 'handoff',
      reqId: 'imp-c1',
      chatId: 'imported:imp-continue',
      agent: 'codex',
      cwd: dirNew,
      settings: {},
      message: { text: 'Продолжаем работу дальше' },
    });
    const contEv = client.msgs.find((m) => m.t === 'created' && m.reqId === 'imp-c1');
    assert.ok(contEv && contEv.t === 'created');
    const contChat = hub.peek(contEv.chatId)!;
    assert.equal(contChat.cwd, dirNew);
    assert.equal(contChat.prefixSize > 0, true, 'imported history prefix attached');
    assert.equal(hub.summaries().find((c) => c.id === 'imported:imp-continue')!.archived, false);

    // 2. Moving imported chat via «Перенести в проект…» (no user message) archives imported chat & carries metadata
    store.setMeta('imported:imp-move', { title: 'Импортированный Paste', pinned: true, taskStage: 'in-progress' });
    await hub.handle(client, {
      t: 'handoff',
      reqId: 'imp-m1',
      chatId: 'imported:imp-move',
      agent: 'codex',
      cwd: dirNew,
      settings: {},
    });
    const moveEv = client.msgs.find((m) => m.t === 'created' && m.reqId === 'imp-m1');
    assert.ok(moveEv && moveEv.t === 'created');
    const movedSummary = hub.summaries().find((c) => c.id === moveEv.chatId)!;
    const origSummary = hub.summaries().find((c) => c.id === 'imported:imp-move')!;
    assert.equal(movedSummary.cwd, dirNew);
    assert.equal(movedSummary.title, 'Импортированный Paste');
    assert.equal(movedSummary.pinned, true);
    assert.equal(movedSummary.taskStage, 'in-progress');
    assert.equal(movedSummary.handoffFrom, 'imported:imp-move');
    assert.equal(hub.peek(moveEv.chatId)!.prefixSize > 0, true, 'imported history prefix attached on move too');
    assert.equal(origSummary.archived, true);
    assert.equal(origSummary.pinned, false);
    assert.equal(origSummary.handoffTo, moveEv.chatId);
  });

  it('keeps conversation-to-project promotion working without archiving the conversation', async () => {
    const talkDir = path.join(chatRoot, '2026-12-18-abc123');
    fs.mkdirSync(talkDir, { recursive: true });
    const targetDir = mkProject('talk-target', true);

    const hub = new Hub();
    const mock = makeMockAdapter('claude', [
      {
        id: 'claude:talk-1',
        agent: 'claude',
        nativeId: 'talk-1',
        cwd: talkDir,
        title: 'Идея для утилиты',
        createdAt: 1,
        updatedAt: 2,
        status: 'idle',
        origin: 'web',
      },
    ]);
    hub.register(mock.adapter as never);
    await hub.refresh();

    const client = makeClient();
    await hub.handle(client, {
      t: 'handoff',
      reqId: 'prom-1',
      chatId: 'claude:talk-1',
      agent: 'claude',
      cwd: targetDir,
      settings: {},
    });
    const ev = client.msgs.find((m) => m.t === 'created' && m.reqId === 'prom-1');
    assert.ok(ev && ev.t === 'created');
    assert.equal(hub.summaries().find((c) => c.id === ev.chatId)!.cwd, targetDir);
    assert.equal(hub.summaries().find((c) => c.id === 'claude:talk-1')!.archived, false);
    assert.equal(hub.summaries().find((c) => c.id === 'claude:talk-1')!.handoffTo, ev.chatId);
    assert.match(mock.created[0].sent[0].text, /Переносим в проект/);
  });
});
