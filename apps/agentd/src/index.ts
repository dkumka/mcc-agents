import fs from 'node:fs';
import { AntigravityAdapter } from './antigravity/index.ts';
import { OpenCodeAdapter } from './opencode/index.ts';
import { ClaudeAdapter } from './claude/index.ts';
import { CodexAdapter } from './codex/index.ts';
import { Hub } from './hub.ts';
import { logger } from './log.ts';
import { startServer } from './server.ts';
import { flushStore, loadStore } from './store.ts';
import { ensureChatRoot } from './chat-dirs.ts';
import { UPLOADS_DIR } from './uploads.ts';

const log = logger('agentd');

loadStore();
fs.mkdirSync(UPLOADS_DIR, { recursive: true, mode: 0o700 });
try {
  ensureChatRoot();
} catch (e) {
  console.error('chat root', e);
}
const hub = new Hub();
const claude = new ClaudeAdapter(hub);
const codex = new CodexAdapter(hub);
hub.register(claude);
hub.register(codex);
// agy acp / opencode acp start on the first request (the chat list refresh)
hub.register(new AntigravityAdapter(hub));
hub.register(new OpenCodeAdapter(hub));
codex.start();

startServer(hub);
hub.startTelegram();

hub.refresh().catch((e) => log.warn('initial refresh', e));
setInterval(() => {
  hub.refresh().catch(() => {});
  hub.tick();
}, 10_000);
setInterval(() => hub.sweep(), 60_000);

function shutdown(sig: string) {
  log.info(`${sig}: shutting down`);
  flushStore();
  hub.shutdown();
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log.error('uncaught', e));
process.on('unhandledRejection', (e) => log.error('unhandled rejection', e));
