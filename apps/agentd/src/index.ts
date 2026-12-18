import fs from 'node:fs';
import { AntigravityAdapter } from './antigravity/index.ts';
import { OpenCodeAdapter } from './opencode/index.ts';
import { ClaudeAdapter } from './claude/index.ts';
import { CodexAdapter } from './codex/index.ts';
import { Hub } from './hub.ts';
import { ImportedAdapter } from './imported/index.ts';
import { logger } from './log.ts';
import { startServer } from './server.ts';
import { flushStore, loadStore } from './store.ts';
import { ensureChatRoot } from './chat-dirs.ts';
import { UPLOADS_DIR } from './uploads.ts';
import { config } from './config.ts';

const log = logger('agentd');

loadStore();
fs.mkdirSync(UPLOADS_DIR, { recursive: true, mode: 0o700 });
try {
  ensureChatRoot();
} catch (e) {
  console.error('chat root', e);
}
const hub = new Hub();
const adapters = { claude: ClaudeAdapter, codex: CodexAdapter, antigravity: AntigravityAdapter, opencode: OpenCodeAdapter };
for (const agent of config.agents) {
  const adapter = new adapters[agent](hub);
  hub.register(adapter);
  if (adapter instanceof CodexAdapter) adapter.start();
}
// imported chats (docs/IMPORT.md): no CLI behind them, always listed
hub.register(new ImportedAdapter(hub));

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
